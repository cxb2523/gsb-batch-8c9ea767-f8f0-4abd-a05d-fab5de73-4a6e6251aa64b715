import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  generateEsp32AllInOneCode,
  generateEsp32WirelessRfCode,
  generateEsp8266AllInOneCode,
} from '../src/lib/codegen/index.ts';
import { isLoopbackRfBenchHost } from '../src/lib/rfBench.ts';
import {
  type StudioDeviceState,
  BINARY_PIXEL_AUTO_PROBE_MIN_PACKETS,
  BINARY_PIXEL_AUTO_PROBE_RETRY_MS,
  getWirelessUiCapabilities,
  parseStudioAnnouncement,
  resolvePreferredRfViewMode,
  resolveWirelessEmptyState,
  resolveWirelessScanStatusBadge,
  shouldAutoProbeStudioFromBinaryPixels,
  shouldAutoWakeBleAdvertising,
} from '../src/lib/studioSync.ts';
import { runUsbSerialReadLoop } from '../src/lib/usbReadLoop.ts';

function extractFirmwareStringLiterals(code: string, fnRegex: RegExp): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = fnRegex.exec(code)) !== null) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

describe('v3.8.4 Wireless RF Stability, Guided Wi-Fi iperf-mini & ESP8266 Bench Fixes', () => {
  it('B1: ESP32 firmware cleanly stops Wi-Fi scans, cools down after BLE stop, filters instant 0-AP scans, and emits BLE scan-done status', () => {
    const allInOne = generateEsp32AllInOneCode();
    const standalone = generateEsp32WirelessRfCode();

    for (const code of [allInOne, standalone]) {
      // cancelActiveWifiScan must stop the IDF driver before deleting results
      assert.ok(
        code.includes('esp_wifi_scan_stop()'),
        'ESP32 RF firmware must call esp_wifi_scan_stop() in cancelActiveWifiScan/retry path',
      );
      // Deferred Wi-Fi scan state machine (avoid 0ms race after stopBleScanNow)
      assert.ok(code.includes('wifiScanPending'), 'Must defer Wi-Fi scan after stopping BLE');
      assert.ok(code.includes('wifiScanNotBeforeMs'), 'Must enforce cooldown timestamp before deferred Wi-Fi scan');
      assert.ok(code.includes('wifiScanRetryCount'), 'Must retry contended/failed Wi-Fi scans');
      assert.ok(code.includes('wifiScanStartedAtMs'), 'Must measure scan duration to reject <300ms contended 0-AP scans');
      // Thread-safe BLE scan completion status flag emitted from loop()
      assert.ok(code.includes('rfStatusDirty'), 'BLE onComplete/onBleScanDone must set rfStatusDirty for loop() emission');
      // Duplicate filtering & enlarged BLE queue to prevent 103-dropped bursts
      assert.ok(
        code.includes('setFilterDuplicates(true)'),
        'BLE scan should enable duplicate filtering to prevent UART flood & queue drops',
      );
      assert.ok(
        code.includes('BLE_ADV_QUEUE_DEPTH = 64'),
        'BLE_ADV_QUEUE_DEPTH should be >= 64',
      );
    }
  });

  it('B2-ASCII: All RF Bench firmware error strings are strictly printable ASCII (zero UTF-8 Mojibake via writeJsonEscaped)', () => {
    const sketches = [
      { name: 'ESP32 All-in-One', code: generateEsp32AllInOneCode() },
      { name: 'ESP32 Wireless RF', code: generateEsp32WirelessRfCode() },
      { name: 'ESP8266 All-in-One', code: generateEsp8266AllInOneCode() },
    ];

    for (const { name, code } of sketches) {
      const finishErrs = extractFirmwareStringLiterals(
        code,
        /finishWifiBench\([^,]+,\s*"error",\s*"([^"]+)"/g,
      );
      const statusErrs = extractFirmwareStringLiterals(
        code,
        /emitWifiBenchStatus\("error",\s*"([^"]+)"/g,
      );
      const allErrs = [...finishErrs, ...statusErrs];
      assert.ok(allErrs.length >= 3, `${name} must contain Wi-Fi bench error status calls`);
      for (const msg of allErrs) {
        for (let i = 0; i < msg.length; i++) {
          const ch = msg.charCodeAt(i);
          assert.ok(
            ch >= 0x20 && ch <= 0x7e,
            `${name} error message contains non-ASCII char 0x${ch.toString(16)} in "${msg}"`,
          );
        }
      }
    }
  });

  it('B2-ESP8266: ESP8266 All-in-One firmware includes memory-bounded OSB2 Wi-Fi iperf-mini client', () => {
    const esp8266 = generateEsp8266AllInOneCode();
    assert.ok(esp8266.includes('#include <WiFiUdp.h>'));
    assert.ok(esp8266.includes('rf_bench_wifi'));
    assert.ok(esp8266.includes('rf_bench_stop'));
    assert.ok(esp8266.includes('rf_bench_status'));
    assert.ok(esp8266.includes('rf_bench_sample'));
    assert.ok(esp8266.includes('rf_bench_summary'));
    assert.ok(esp8266.includes('OSB2'));
    assert.ok(esp8266.includes('yield()'), 'ESP8266 bench loops must call yield() to feed WDT');
    // Keep DRAM footprint compact on ESP8266
    assert.ok(esp8266.includes('wbIoBuf[1472]'), 'ESP8266 must use <=1472B static IO buffer');
    assert.ok(!esp8266.includes('wbIoBuf[4096]'), 'ESP8266 must not allocate 4KB static IO buffer');
  });

  it('B2-Capabilities: ESP8266 enables Wi-Fi RF Bench without BLE while non-RF boards stay disabled', () => {
    const esp8266: StudioDeviceState = {
      proto: 1,
      board: 'ESP8266',
      caps: ['telemetry', 'rf_wifi', 'shield', 'framebuffer'],
      mode: 'wireless',
      version: '3.8.4',
      detectedAt: 1,
    };
    const caps8266 = getWirelessUiCapabilities(esp8266);
    assert.equal(caps8266.hasWifi, true);
    assert.equal(caps8266.hasBle, false);
    assert.equal(caps8266.supportsCoex, false);
    assert.equal(caps8266.supportsRfBench, true);
    assert.equal(resolvePreferredRfViewMode('bench', esp8266), 'bench');
    assert.equal(resolvePreferredRfViewMode('ble', esp8266), 'wifi');
    assert.equal(resolvePreferredRfViewMode('coex', esp8266), 'wifi');

    const avr: StudioDeviceState = {
      proto: 1,
      board: 'Arduino AVR',
      caps: ['telemetry', 'shield', 'framebuffer'],
      mode: 'telemetry',
      version: '3.8.4',
      detectedAt: 1,
    };
    assert.equal(getWirelessUiCapabilities(avr).supportsRfBench, false);
  });

  it('B2-HostGuard: isLoopbackRfBenchHost detects loopback/non-routable hosts accurately', () => {
    assert.equal(isLoopbackRfBenchHost('127.0.0.1'), true);
    assert.equal(isLoopbackRfBenchHost('127.0.1.1'), true);
    assert.equal(isLoopbackRfBenchHost('localhost'), true);
    assert.equal(isLoopbackRfBenchHost('LOCALHOST.'), true);
    assert.equal(isLoopbackRfBenchHost('::1'), true);
    assert.equal(isLoopbackRfBenchHost('0.0.0.0'), true);
    assert.equal(isLoopbackRfBenchHost('192.168.1.50'), false);
    assert.equal(isLoopbackRfBenchHost('10.0.0.12'), false);
    assert.equal(isLoopbackRfBenchHost('172.16.0.4'), false);
    assert.equal(isLoopbackRfBenchHost('lab-host.local'), false);
    assert.equal(isLoopbackRfBenchHost(''), false);
  });

  it('B3: resolveWirelessEmptyState shows initial scanning indicator during initial port handshake even when studioDevice is null', () => {
    assert.equal(
      resolveWirelessEmptyState({
        isConnected: true,
        isActive: true,
        scanning: false,
        studioDevice: null,
        studioModeOverride: 'auto',
        radioBrownoutTripped: false,
        awaitingInitialHandshake: true,
      }),
      'scanning_initial',
    );

    // Once grace period expires on a silent non-RF device -> falls back to awaiting_stream
    assert.equal(
      resolveWirelessEmptyState({
        isConnected: true,
        isActive: true,
        scanning: false,
        studioDevice: null,
        studioModeOverride: 'auto',
        radioBrownoutTripped: false,
        awaitingInitialHandshake: false,
      }),
      'awaiting_stream',
    );
  });

  it('B4: shouldAutoWakeBleAdvertising NEVER wakes BLE on Wi-Fi-only RF streams when studioDevice is null', () => {
    // ESP8266 before os_studio arrives: rf_status says mode="wifi", 0 BLE devices observed
    assert.equal(
      shouldAutoWakeBleAdvertising({
        isConnected: true,
        hasBle: true,
        hasConfirmedRfFirmware: true,
        bleConnectionState: 'disconnected',
        radioBrownoutTripped: false,
        studioDevice: null,
        studioModeOverride: 'auto',
        rfMode: 'wifi',
        hasObservedBle: false,
      }),
      false,
    );

    // Standalone ESP32 RF sketch in coex mode -> allowed
    assert.equal(
      shouldAutoWakeBleAdvertising({
        isConnected: true,
        hasBle: true,
        hasConfirmedRfFirmware: true,
        bleConnectionState: 'disconnected',
        radioBrownoutTripped: false,
        studioDevice: null,
        studioModeOverride: 'auto',
        rfMode: 'coex',
        hasObservedBle: false,
      }),
      true,
    );
  });

  it('B1/B2/B4/B6 source seams: WirelessTab, RfBenchPanel, App, and StatusBar enforce recovery, guided setup, and disconnect reset', () => {
    const wirelessSrc = fs.readFileSync(
      path.resolve('src/features/wireless/WirelessTab.tsx'),
      'utf8',
    );
    const benchSrc = fs.readFileSync(
      path.resolve('src/features/wireless/RfBenchPanel.tsx'),
      'utf8',
    );
    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    const statusBarSrc = fs.readFileSync(
      path.resolve('src/components/shell/StatusBar.tsx'),
      'utf8',
    );

    // B1: Returning to coex with 0 Wi-Fi APs triggers explicit Wi-Fi scan
    assert.ok(
      wirelessSrc.includes("(mode === 'wifi' || mode === 'coex') && wifiAps.length === 0"),
      'WirelessTab.handleViewMode must trigger Wi-Fi scan when returning to coex with 0 APs',
    );
    // B2: Guided Wi-Fi Bench with loopback guard, inline USB provisioning & ACK timeout
    assert.ok(benchSrc.includes('isLoopbackRfBenchHost'));
    assert.ok(benchSrc.includes('buildWifiSetCommand'));
    assert.ok(benchSrc.includes('data-testid="rf-bench-loopback-warning"'));
    assert.ok(benchSrc.includes('data-testid="rf-bench-ack-error"'));
    // B4: RfBenchPanel passes rfMode + hasObservedBle and avoids hardcoding ESP32-S3 banner blindly
    assert.ok(benchSrc.includes('rfMode'));
    assert.ok(benchSrc.includes('hasObservedBle'));
    // B6: StatusBar zeroes rates immediately when disconnected and App resets rateMeter on disconnect
    assert.ok(statusBarSrc.includes("status !== 'connected'"));
    assert.ok(
      appSrc.includes("} else if (status === 'disconnected') {") &&
        appSrc.slice(appSrc.indexOf("} else if (status === 'disconnected') {")).includes('rateMeter.reset()'),
      'App.tsx must reset rateMeter when status becomes disconnected',
    );
    // B5-CLS: View Switcher must appear BEFORE the scan status pills so toolbar buttons never jump horizontally
    const switcherIdx = wirelessSrc.indexOf('data-testid="wireless-view-switcher"');
    const scanningPillIdx = wirelessSrc.indexOf('data-testid="wireless-scanning-pill"');
    const livePillIdx = wirelessSrc.indexOf('data-testid="wireless-live-pill"');
    assert.ok(switcherIdx > 0 && scanningPillIdx > switcherIdx && livePillIdx > switcherIdx);
  });

  it('B5-Stability: resolveWirelessScanStatusBadge stays steady Live · #N across Auto-Scan cycles (no flicker/CLS)', () => {
    // Before first sweep completes -> show Scanning...
    const initial = resolveWirelessScanStatusBadge({
      isConnected: true,
      viewMode: 'wifi',
      autoScan: true,
      scanning: true,
      isFrozen: false,
      completedScans: 0,
      hasAnyData: false,
    });
    assert.equal(initial.kind, 'scanning');
    assert.equal(initial.label, 'Scanning...');

    // During continuous Auto-Scan, toggling scanning true <-> false MUST keep kind === 'live'
    const autoSweeping = resolveWirelessScanStatusBadge({
      isConnected: true,
      viewMode: 'wifi',
      autoScan: true,
      scanning: true,
      isFrozen: false,
      completedScans: 5,
      hasAnyData: true,
    });
    const autoGap = resolveWirelessScanStatusBadge({
      isConnected: true,
      viewMode: 'wifi',
      autoScan: true,
      scanning: false,
      isFrozen: false,
      completedScans: 5,
      hasAnyData: true,
    });
    assert.equal(autoSweeping.kind, 'live');
    assert.equal(autoGap.kind, 'live');
    assert.equal(autoSweeping.label, 'Live · #5');
    assert.equal(autoGap.label, 'Live · #5');
    assert.equal(autoSweeping.activeSweep, true);
    assert.equal(autoGap.activeSweep, false);

    // Manual one-shot scan when Auto is OFF -> Scanning... then Idle · #N
    const manualScan = resolveWirelessScanStatusBadge({
      isConnected: true,
      viewMode: 'wifi',
      autoScan: false,
      scanning: true,
      isFrozen: false,
      completedScans: 5,
      hasAnyData: true,
    });
    assert.equal(manualScan.kind, 'scanning');
    const manualDone = resolveWirelessScanStatusBadge({
      isConnected: true,
      viewMode: 'wifi',
      autoScan: false,
      scanning: false,
      isFrozen: false,
      completedScans: 6,
      hasAnyData: true,
    });
    assert.equal(manualDone.kind, 'idle');
    assert.equal(manualDone.label, 'Idle · #6');

    // Hidden in RF Bench or when disconnected
    assert.equal(
      resolveWirelessScanStatusBadge({
        isConnected: true,
        viewMode: 'bench',
        autoScan: true,
        scanning: true,
        isFrozen: false,
        completedScans: 6,
        hasAnyData: true,
      }).kind,
      'hidden',
    );
    assert.equal(
      resolveWirelessScanStatusBadge({
        isConnected: false,
        viewMode: 'wifi',
        autoScan: true,
        scanning: true,
        isFrozen: false,
        completedScans: 6,
        hasAnyData: true,
      }).kind,
      'hidden',
    );
  });

  it('Framebuffer reconnect recovery: auto-probes studio_hello, retries once after 600ms, and preserves pre-sync os_studio replies through usbReadLoop', async () => {
    // Below threshold -> do NOT transmit unsolicited bytes
    assert.equal(
      shouldAutoProbeStudioFromBinaryPixels({
        status: 'connected',
        hasStudioDevice: false,
        studioModeOverride: 'auto',
        probeAttempts: 0,
        lastProbeAtMs: 0,
        nowMs: 1000,
        confirmedBinaryPixels: BINARY_PIXEL_AUTO_PROBE_MIN_PACKETS - 1,
      }),
      false,
    );
    // At threshold with no studioDevice -> probe #1
    assert.equal(
      shouldAutoProbeStudioFromBinaryPixels({
        status: 'connected',
        hasStudioDevice: false,
        studioModeOverride: 'auto',
        probeAttempts: 0,
        lastProbeAtMs: 0,
        nowMs: 1000,
        confirmedBinaryPixels: BINARY_PIXEL_AUTO_PROBE_MIN_PACKETS,
      }),
      true,
    );
    // Within 600ms cooldown -> do NOT re-probe yet
    assert.equal(
      shouldAutoProbeStudioFromBinaryPixels({
        status: 'connected',
        hasStudioDevice: false,
        studioModeOverride: 'auto',
        probeAttempts: 1,
        lastProbeAtMs: 1000,
        nowMs: 1000 + BINARY_PIXEL_AUTO_PROBE_RETRY_MS - 1,
        confirmedBinaryPixels: 40,
      }),
      false,
    );
    // After 600ms if still no studioDevice -> probe #2 allowed
    assert.equal(
      shouldAutoProbeStudioFromBinaryPixels({
        status: 'connected',
        hasStudioDevice: false,
        studioModeOverride: 'auto',
        probeAttempts: 1,
        lastProbeAtMs: 1000,
        nowMs: 1000 + BINARY_PIXEL_AUTO_PROBE_RETRY_MS,
        confirmedBinaryPixels: 40,
      }),
      true,
    );
    // After 2 attempts, or synced, or Auto-Sync off -> never probe again
    assert.equal(
      shouldAutoProbeStudioFromBinaryPixels({
        status: 'connected',
        hasStudioDevice: false,
        studioModeOverride: 'auto',
        probeAttempts: 2,
        lastProbeAtMs: 1600,
        nowMs: 5000,
        confirmedBinaryPixels: 200,
      }),
      false,
    );
    assert.equal(
      shouldAutoProbeStudioFromBinaryPixels({
        status: 'connected',
        hasStudioDevice: true,
        studioModeOverride: 'auto',
        probeAttempts: 0,
        lastProbeAtMs: 0,
        nowMs: 1000,
        confirmedBinaryPixels: 100,
      }),
      false,
    );
    assert.equal(
      shouldAutoProbeStudioFromBinaryPixels({
        status: 'connected',
        hasStudioDevice: false,
        studioModeOverride: 'off',
        probeAttempts: 0,
        lastProbeAtMs: 0,
        nowMs: 1000,
        confirmedBinaryPixels: 100,
      }),
      false,
    );

    // Real usbReadLoop seam: connect mid-stream during STUDIO_MODE_FRAMEBUFFER!
    // Chunk 1 starts with 5 orphan tail bytes of a torn 8-byte pixel packet, followed by valid
    // [0xAA, 0x55, ...] pixel packets, followed by the MCU's {"os_studio":...}\n reply!
    const tornTail = new Uint8Array([0x12, 0x34, 0xff, 0x00, 0x01]);
    const validPixel = new Uint8Array([0xaa, 0x55, 10, 20, 255, 128, 64, 0]);
    const announceBytes = new TextEncoder().encode(
      '{"os_studio":{"proto":1,"board":"ESP8266","caps":["telemetry","rf_wifi","shield","framebuffer"],"mode":"framebuffer"}}\n',
    );
    const combined = new Uint8Array(tornTail.length + validPixel.length + announceBytes.length);
    combined.set(tornTail, 0);
    combined.set(validPixel, tornTail.length);
    combined.set(announceBytes, tornTail.length + validPixel.length);

    const emittedFrames: string[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(combined);
        controller.close();
      },
    });
    await runUsbSerialReadLoop({
      port: { readable: stream },
      shouldContinue: () => true,
      stopReading: () => {},
      onReaderChanged: () => {},
      onData: (frame) => emittedFrames.push(frame),
    });

    assert.equal(emittedFrames.length, 1, 'usbReadLoop must NOT drop pre-sync os_studio reply behind torn binary tail bytes');
    const parsed = parseStudioAnnouncement(emittedFrames[0]);
    assert.ok(parsed);
    assert.equal(parsed.board, 'ESP8266');
    assert.equal(parsed.mode, 'framebuffer');

    // Long prose quoting JSON must still be rejected
    const longProse =
      'DEBUG LOG: user printed a very long debug sentence that happens to contain {"os_studio":{"proto":1,"board":"Fake","caps":["telemetry"],"mode":"telemetry"}}';
    assert.equal(parseStudioAnnouncement(longProse), null);
  });
});
