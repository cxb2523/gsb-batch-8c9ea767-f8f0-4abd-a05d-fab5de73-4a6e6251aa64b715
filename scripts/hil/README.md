# Hardware-in-the-Loop (HIL) Verification Suite

Opt-in hardware verification scripts for OpenSerial Studio releases. These scripts are intentionally excluded from `npm test` / CI because they talk to physical ESP32-S3 / ESP8266 boards over local serial COM ports and BLE.

All scripts automatically redact real Wi-Fi SSIDs, BSSIDs, and non-OpenSerial BLE MAC addresses before writing logs or screenshots.

## Tools

1. **`probe_serial.py`** (Python `pyserial` + `bleak`):
   ```powershell
   uv run --python 3.12 --with pyserial --with bleak python scripts/hil/probe_serial.py --mode repro-com7 --port COM7
   uv run --python 3.12 --with pyserial --with bleak python scripts/hil/probe_serial.py --mode repro-com8 --port COM8
   ```

2. **`e2e_wireless.mjs`** (Playwright + OpenSerial Bridge + `bleak`):
   Start Vite dev server first (`npm run dev -- --port 5173 --strictPort`), then run:
   ```powershell
   node scripts/hil/e2e_wireless.mjs --com7 COM7 --com8 COM8 --runs 3 --out-dir tmp-hil-report
   ```
   Verifies:
   - **S1:** ESP32-S3 (`COM7`) post-RF Bench & post-BLE GATT (`OSBG` Echo RTT) 2.4 GHz Wi-Fi spectrum recovery (`>= 1` AP, `Scanning...` pill clears).
   - **S2:** Bridge `--rf-bench` OSB2 TCP TX + UDP Echo server and pure-ASCII firmware error reporting.
   - **S3:** ESP8266 (`COM8`) live initial waiting/scanning spinner (no frozen `"Awaiting RF Stream"`), Wi-Fi AP load, and Wi-Fi-only capability gating.
   - **S4:** ESP8266 (`COM8`) native OSB2 Wi-Fi Bench reply (no silent `IDLE`, no false ESP32-S3 BLE banner).
   - **S5:** Loopback host (`127.0.0.1`) warning banner.
   - **S6:** Immediate `0 lines/s · 0.0 kB/s` throughput reset on Disconnect.
