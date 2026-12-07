#!/usr/bin/env python3
"""OpenSerial Studio HIL Serial & BLE Repro/Verification Probe.

Privacy-safe: redacts all real Wi-Fi SSIDs, BSSIDs, and non-OpenSerial BLE
addresses/names from output so logs never expose local network or device PII.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from typing import Any

import serial

NUS_SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e"
NUS_RX_CHAR_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"
NUS_TX_CHAR_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"


def redact_event(raw: str) -> tuple[str, dict[str, Any] | None]:
    """Parse a JSON serial line and redact sensitive RF fields."""
    text = raw.strip()
    if not text:
        return "", None
    if not text.startswith("{"):
        return f"[RAW] {text[:120]}", None
    try:
        obj = json.loads(text)
    except json.JSONDecodeError:
        return f"[BAD_JSON len={len(text)}] {text[:80]}", None

    if not isinstance(obj, dict):
        return f"[JSON] {type(obj).__name__}", None

    rf = obj.get("rf")
    if rf == "wifi_ap":
        redacted = {
            "rf": "wifi_ap",
            "ch": obj.get("ch"),
            "rssi": obj.get("rssi"),
            "enc": obj.get("enc"),
            "ssid": "<redacted>",
            "bssid": "<redacted>",
        }
        return json.dumps(redacted), obj

    if rf == "ble_adv":
        name = str(obj.get("name", ""))
        safe_name = name if name.startswith("OpenSerial") else ("<redacted>" if name else "")
        redacted = {
            "rf": "ble_adv",
            "rssi": obj.get("rssi"),
            "addr": "<redacted>",
            "name": safe_name,
        }
        return json.dumps(redacted), obj

    if rf == "rf_status":
        out = dict(obj)
        if out.get("saved_ssid"):
            ssid = str(out["saved_ssid"])
            out["saved_ssid"] = ssid if ssid.startswith("OpenSerial") else "<redacted>"
        return json.dumps(out), obj

    if "os_studio" in obj or rf in (
        "wifi_scan_start",
        "wifi_scan_end",
        "ble_dropped",
        "rf_bench_status",
        "rf_bench_sample",
        "rf_bench_summary",
        "ble_gatt_status",
    ):
        return json.dumps(obj, ensure_ascii=False), obj

    # Telemetry or other JSON: summarize keys only
    return f"[JSON keys={list(obj.keys())[:6]}]", obj


class SerialProbe:
    def __init__(self, port: str, baud: int = 115200, pulse_reset: bool = False) -> None:
        self.port = port
        self.baud = baud
        self.ser = serial.Serial()
        self.ser.port = port
        self.ser.baudrate = baud
        self.ser.timeout = 0.05
        self.ser.dtr = False
        self.ser.rts = False
        self.ser.open()
        # Keep DTR/RTS low (no auto-bootloader trap)
        self.ser.dtr = False
        self.ser.rts = False
        if pulse_reset:
            # Classic RTS-only run reset (same as RTS-before-DTR release)
            self.ser.rts = True
            time.sleep(0.08)
            self.ser.rts = False
        self.t0 = time.monotonic()

    def close(self) -> None:
        try:
            self.ser.close()
        except Exception:
            pass

    def send_cmd(self, payload: dict[str, Any]) -> None:
        line = json.dumps(payload, separators=(",", ":")) + "\n"
        self.ser.write(line.encode("utf-8"))
        self.ser.flush()
        elapsed = time.monotonic() - self.t0
        # Redact wifi_set pass if ever used
        shown = dict(payload)
        if "pass" in shown:
            shown["pass"] = "<redacted>"
        print(f"  [{elapsed:6.2f}s] >>> TX {json.dumps(shown)}", flush=True)

    def collect(self, duration_s: float, label: str) -> dict[str, Any]:
        end_t = time.monotonic() + duration_s
        buf = bytearray()
        stats: dict[str, Any] = {
            "label": label,
            "duration_s": duration_s,
            "os_studio": [],
            "rf_status": [],
            "wifi_scan_starts": 0,
            "wifi_scan_ends": [],
            "wifi_ap_count": 0,
            "ble_adv_count": 0,
            "ble_dropped_events": [],
            "bench_events": [],
            "telemetry_count": 0,
            "raw_lines": [],
            "first_rf_ms": None,
            "first_wifi_ap_ms": None,
        }
        start_collect = time.monotonic()
        while time.monotonic() < end_t:
            chunk = self.ser.read(4096)
            if chunk:
                buf.extend(chunk)
                while b"\n" in buf:
                    raw_bytes, _, rest = buf.partition(b"\n")
                    buf = bytearray(rest)
                    raw_str = raw_bytes.decode("utf-8", errors="replace").strip()
                    if not raw_str:
                        continue
                    now_s = time.monotonic() - self.t0
                    rel_ms = int((time.monotonic() - start_collect) * 1000)
                    shown, obj = redact_event(raw_str)
                    if obj is None:
                        if len(stats["raw_lines"]) < 12:
                            stats["raw_lines"].append(shown)
                            print(f"  [{now_s:6.2f}s] {shown}", flush=True)
                        continue

                    if "os_studio" in obj:
                        stats["os_studio"].append(obj["os_studio"])
                        print(f"  [{now_s:6.2f}s] <<< OS_STUDIO {json.dumps(obj['os_studio'])}", flush=True)
                        continue

                    rf = obj.get("rf")
                    if rf:
                        if stats["first_rf_ms"] is None:
                            stats["first_rf_ms"] = rel_ms
                        if rf == "wifi_ap":
                            stats["wifi_ap_count"] += 1
                            if stats["first_wifi_ap_ms"] is None:
                                stats["first_wifi_ap_ms"] = rel_ms
                        elif rf == "ble_adv":
                            stats["ble_adv_count"] += 1
                        elif rf == "wifi_scan_start":
                            stats["wifi_scan_starts"] += 1
                            print(f"  [{now_s:6.2f}s] <<< {shown}", flush=True)
                        elif rf == "wifi_scan_end":
                            stats["wifi_scan_ends"].append(obj)
                            print(f"  [{now_s:6.2f}s] <<< {shown}", flush=True)
                        elif rf == "rf_status":
                            stats["rf_status"].append(obj)
                            print(f"  [{now_s:6.2f}s] <<< {shown}", flush=True)
                        elif rf == "ble_dropped":
                            stats["ble_dropped_events"].append(obj)
                            print(f"  [{now_s:6.2f}s] <<< {shown}", flush=True)
                        elif rf in ("rf_bench_status", "rf_bench_sample", "rf_bench_summary", "ble_gatt_status"):
                            stats["bench_events"].append({"raw": raw_str, "parsed": obj})
                            print(f"  [{now_s:6.2f}s] <<< {shown}", flush=True)
                            if rf == "rf_bench_status" and obj.get("error"):
                                print(f"      raw_error_repr={raw_str!r}", flush=True)
                        else:
                            print(f"  [{now_s:6.2f}s] <<< {shown}", flush=True)
                    else:
                        stats["telemetry_count"] += 1
            else:
                time.sleep(0.01)

        print(
            f"  [SUMMARY {label}] os_studio={len(stats['os_studio'])} "
            f"wifi_starts={stats['wifi_scan_starts']} wifi_ends={[e.get('count') for e in stats['wifi_scan_ends']]} "
            f"wifi_aps={stats['wifi_ap_count']} ble_adv={stats['ble_adv_count']} "
            f"ble_dropped={len(stats['ble_dropped_events'])} bench={len(stats['bench_events'])} "
            f"telem={stats['telemetry_count']} first_rf_ms={stats['first_rf_ms']} first_ap_ms={stats['first_wifi_ap_ms']}",
            flush=True,
        )
        return stats


async def run_ble_nus_cycle(name_prefix: str = "OpenSerial", echo_count: int = 20) -> dict[str, Any]:
    """Connect to the ESP32-S3 BLE NUS GATT server, send real OSBQ + OSBG echo pings, and disconnect."""
    import struct
    from bleak import BleakClient, BleakScanner

    print(f"  [BLE] Scanning for '{name_prefix}*' (timeout 6s)...", flush=True)
    devices = await BleakScanner.discover(timeout=6.0)
    target = None
    for d in devices:
        if d.name and d.name.startswith(name_prefix):
            target = d
            break

    if target is None:
        print("  [BLE] Target OpenSerial BLE peripheral NOT found.", flush=True)
        return {"found": False, "echo_ok": 0}

    print(f"  [BLE] Found target name={target.name!r} (address redacted). Connecting...", flush=True)
    mtu_info: dict[str, int] = {}
    echo_events: dict[int, asyncio.Event] = {}

    def on_notify(_sender: Any, data: bytearray) -> None:
        b = bytes(data)
        if len(b) >= 8 and b[:4] == b"OSBM":
            mtu, max_p = struct.unpack_from("<HH", b, 4)
            mtu_info["mtu"] = mtu
            mtu_info["max_payload"] = max_p
        elif len(b) >= 12 and b[:4] == b"OSBG":
            (seq,) = struct.unpack_from("<I", b, 4)
            ev = echo_events.get(seq)
            if ev is not None:
                ev.set()

    echo_ok = 0
    rtts_ms: list[float] = []
    async with BleakClient(target, timeout=10.0) as client:
        print(f"  [BLE] Connected={client.is_connected}", flush=True)
        await client.start_notify(NUS_TX_CHAR_UUID, on_notify)
        # Query negotiated ATT MTU via OSBQ
        await client.write_gatt_char(NUS_RX_CHAR_UUID, b"OSBQ", response=False)
        await asyncio.sleep(0.15)
        for i in range(echo_count):
            ev = asyncio.Event()
            echo_events[i] = ev
            ts_us = int(time.perf_counter() * 1_000_000) & 0xFFFFFFFF
            payload = b"OSBG" + struct.pack("<II", i, ts_us) + (b"\x55" * 8)
            t_start = time.perf_counter()
            await client.write_gatt_char(NUS_RX_CHAR_UUID, payload, response=False)
            try:
                await asyncio.wait_for(ev.wait(), timeout=1.0)
                rtts_ms.append((time.perf_counter() - t_start) * 1000.0)
                echo_ok += 1
            except asyncio.TimeoutError:
                pass
            await asyncio.sleep(0.02)
        await client.stop_notify(NUS_TX_CHAR_UUID)
    print(
        f"  [BLE] Disconnected cleanly. mtu={mtu_info} echo_ok={echo_ok}/{echo_count} "
        f"avg_rtt_ms={round(sum(rtts_ms)/len(rtts_ms), 1) if rtts_ms else None}",
        flush=True,
    )
    return {"found": True, "name": target.name, "mtu": mtu_info, "echo_ok": echo_ok, "echo_total": echo_count}


def repro_com7(port: str, run_ble: bool) -> int:
    print(f"=== REPRO COM7 ({port}) ===", flush=True)
    probe = SerialProbe(port, 115200)
    try:
        probe.collect(2.5, "1_initial_idle")
        probe.send_cmd({"cmd": "studio_hello"})
        probe.collect(1.5, "2_after_hello")

        probe.send_cmd({"cmd": "tab_mode", "tab": "wireless"})
        probe.send_cmd({"cmd": "rf_mode", "mode": "coex"})
        probe.collect(8.0, "3_initial_split_coex")

        # Trigger Wi-Fi Bench error (no SSID configured)
        probe.send_cmd({
            "cmd": "rf_bench_wifi",
            "proto": "tcp_tx",
            "host": "127.0.0.1",
            "port": 8766,
            "duration_ms": 5000,
            "chunk": 1024,
        })
        probe.collect(2.5, "4_after_wifi_bench_err")

        # Switch to BLE GATT mode (mirrors RfBenchPanel BLE GATT sub-tab)
        probe.send_cmd({"cmd": "rf_mode", "mode": "ble"})
        probe.collect(2.0, "5_in_ble_mode")

        if run_ble:
            asyncio.run(run_ble_nus_cycle("OpenSerial", echo_count=8))
            probe.collect(2.0, "6_after_ble_gatt_disconnect")

        # Return to Split Coex (mirrors WirelessTab handleViewMode('coex'))
        probe.send_cmd({"cmd": "rf_mode", "mode": "coex"})
        s_coex = probe.collect(9.0, "7_back_to_coex")

        # Switch to Wi-Fi 2.4 GHz + explicit rf_scan_wifi
        probe.send_cmd({"cmd": "rf_mode", "mode": "wifi"})
        s_wifi = probe.collect(7.0, "8_back_to_wifi")

        probe.send_cmd({"cmd": "rf_scan_wifi"})
        s_manual = probe.collect(7.0, "9_manual_rf_scan_wifi")

        # Return board to telemetry mode cleanly
        probe.send_cmd({"cmd": "tab_mode", "tab": "telemetry"})
        print(
            f"=== COM7 RESULT: coex_aps={s_coex['wifi_ap_count']} "
            f"wifi_aps={s_wifi['wifi_ap_count']} manual_aps={s_manual['wifi_ap_count']} ===",
            flush=True,
        )
        return 0
    finally:
        probe.close()


def repro_com8(port: str, pulse_reset: bool) -> int:
    print(f"=== REPRO COM8 ({port}, pulse_reset={pulse_reset}) ===", flush=True)
    probe = SerialProbe(port, 115200, pulse_reset=pulse_reset)
    try:
        probe.collect(4.0, "1_open_passive")
        probe.send_cmd({"cmd": "studio_hello"})
        probe.collect(2.5, "2_after_hello")

        probe.send_cmd({"cmd": "tab_mode", "tab": "wireless"})
        probe.collect(9.0, "3_tab_wireless")

        probe.send_cmd({
            "cmd": "rf_bench_wifi",
            "proto": "tcp_tx",
            "host": "127.0.0.1",
            "port": 8766,
            "duration_ms": 5000,
            "chunk": 1024,
        })
        probe.collect(3.5, "4_wifi_bench_cmd")

        probe.send_cmd({"cmd": "tab_mode", "tab": "telemetry"})
        probe.collect(2.5, "5_back_to_telemetry")
        return 0
    finally:
        probe.close()


def dummy_wifi_bench_test(port: str) -> int:
    """Tests wifi_set (dummy SSID) -> rf_bench_wifi (connecting -> ASCII timeout) -> wifi_clear."""
    print(f"=== DUMMY WIFI BENCH ({port}) ===", flush=True)
    probe = SerialProbe(port, 115200)
    try:
        probe.send_cmd({"cmd": "tab_mode", "tab": "wireless"})
        probe.collect(0.8, "1_wireless_ready")

        # Save dummy SSID/pass to NVS (ESP32) or EEPROM (ESP8266)
        probe.send_cmd({"cmd": "wifi_set", "ssid": "OpenSerial-DummyTest", "pass": "dummy123456"})
        s_set = probe.collect(1.5, "2_after_wifi_set")
        saved_ok = any(
            st.get("wifi_saved") is True and st.get("ssid") == "OpenSerial-DummyTest"
            for st in s_set["rf_status"]
        )

        # Trigger rf_bench_wifi -> expect connecting, then clean ASCII STA timeout within ~11s
        probe.send_cmd({
            "cmd": "rf_bench_wifi",
            "proto": "tcp_tx",
            "host": "192.168.1.250",
            "port": 8766,
            "duration_ms": 5000,
            "chunk_bytes": 1024,
        })
        s_bench = probe.collect(12.0, "3_after_bench_start")
        states = [e["parsed"].get("state") for e in s_bench["bench_events"]]
        errs = [e["parsed"].get("err", "") for e in s_bench["bench_events"] if e["parsed"].get("err")]
        ascii_only = all(all(0x20 <= ord(c) <= 0x7E for c in err) for err in errs)

        # Clean up dummy credentials so NVS/EEPROM stays spotless
        probe.send_cmd({"cmd": "wifi_clear"})
        s_clr = probe.collect(1.5, "4_after_wifi_clear")
        cleared_ok = any(st.get("wifi_saved") is False for st in s_clr["rf_status"])

        probe.send_cmd({"cmd": "tab_mode", "tab": "telemetry"})
        passed = saved_ok and ("connecting" in states) and ("error" in states) and ascii_only and cleared_ok
        print(
            f"=== DUMMY WIFI RESULT ({port}): pass={passed} saved_ok={saved_ok} "
            f"states={states} errs={errs} ascii_only={ascii_only} cleared_ok={cleared_ok} ===",
            flush=True,
        )
        return 0 if passed else 1
    finally:
        probe.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="OpenSerial Studio HIL Serial & BLE Probe")
    parser.add_argument(
        "--mode",
        choices=["repro-com7", "repro-com8", "ble-only", "dummy-wifi-bench"],
        required=True,
    )
    parser.add_argument("--port", default="COM7")
    parser.add_argument("--no-ble", action="store_true", help="Skip bleak BLE GATT connect cycle")
    parser.add_argument("--pulse-reset", action="store_true", help="Pulse RTS once on open")
    args = parser.parse_args()

    if args.mode == "repro-com7":
        return repro_com7(args.port, run_ble=not args.no_ble)
    if args.mode == "repro-com8":
        return repro_com8(args.port, pulse_reset=args.pulse_reset)
    if args.mode == "dummy-wifi-bench":
        return dummy_wifi_bench_test(args.port)
    if args.mode == "ble-only":
        res = asyncio.run(run_ble_nus_cycle("OpenSerial", echo_count=8))
        print(json.dumps(res), flush=True)
        return 0 if res.get("found") else 1
    return 1


if __name__ == "__main__":
    sys.exit(main())
