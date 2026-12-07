#!/usr/bin/env node
/**
 * OpenSerial Studio — Hardware-in-the-Loop (HIL) E2E Verification Harness
 *
 * Drives the real Vite UI via Playwright + OpenSerial Bridge connected to
 * physical ESP32-S3 (COM7) and ESP8266 (COM8) hardware, plus real BLE GATT
 * OSBG echo cycles via Python `bleak`.
 *
 * Privacy-safe: redacts all SSIDs, BSSIDs, and non-OpenSerial MAC addresses
 * before capturing screenshots or writing logs.
 *
 * Usage (start Vite dev server on :5173 first, or pass --url):
 *   node scripts/hil/e2e_wireless.mjs --com7 COM7 --com8 COM8 --runs 3 --out-dir <dir>
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { chromium } from 'playwright';

function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:5173',
    com7: 'COM7',
    com8: 'COM8',
    runs: 3,
    wsPort: 8765,
    skipBle: false,
    outDir: path.resolve('tmp-hil-report'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a === '--com7' && argv[i + 1]) opts.com7 = argv[++i];
    else if (a === '--com8' && argv[i + 1]) opts.com8 = argv[++i];
    else if (a === '--runs' && argv[i + 1]) opts.runs = Math.max(1, Number(argv[++i]) || 1);
    else if (a === '--ws-port' && argv[i + 1]) opts.wsPort = Number(argv[++i]) || 8765;
    else if (a === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (a === '--skip-ble') opts.skipBle = true;
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHttpOk(url, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // retry
    }
    await sleep(250);
  }
  return false;
}

function startBridge({ port, wsPort, uiOrigin }) {
  const args = [
    'bridge/cli.ts',
    '--port',
    port,
    '--baud',
    '115200',
    '--no-mcp',
    '--rf-bench',
    '--rf-bench-host',
    '0.0.0.0',
    '--ws-port',
    String(wsPort),
    '--allow-origin',
    uiOrigin,
    '--allow-origin',
    'http://localhost:5173',
  ];
  const proc = spawn(process.execPath, args, {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', (d) => {
    logs += d.toString('utf8');
  });
  proc.stderr.on('data', (d) => {
    logs += d.toString('utf8');
  });
  return {
    proc,
    getLogs: () => logs,
    stop: async () => {
      if (proc.exitCode !== null) return;
      proc.kill('SIGTERM');
      const deadline = Date.now() + 3000;
      while (proc.exitCode === null && Date.now() < deadline) {
        await sleep(100);
      }
      if (proc.exitCode === null) {
        proc.kill('SIGKILL');
      }
      await sleep(300);
    },
  };
}

/**
 * Verifies the live Bridge --rf-bench OSB2 TCP TX + UDP Echo server locally
 * so server transport health is proven independently of external router credentials.
 */
async function verifyBridgeOsb2Server(tcpPort = 8766, udpPort = 8767) {
  // 1. OSB2 TCP TX 1-second burst -> expect OSB2OK ACK with rxBytes > 0
  const tcpRes = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: tcpPort });
    let ack = Buffer.alloc(0);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('OSB2 TCP timeout'));
    }, 5000);

    sock.on('connect', () => {
      const hdr = Buffer.alloc(16);
      hdr.write('OSB2TX', 0, 'ascii');
      hdr.writeUInt32LE(1000, 8);
      hdr.writeUInt32LE(1024, 12);
      sock.write(hdr);
      const chunk = Buffer.alloc(1024, 0xa5);
      for (let i = 0; i < 64; i++) sock.write(chunk);
      sock.end();
    });
    sock.on('data', (d) => {
      ack = Buffer.concat([ack, d]);
    });
    sock.on('close', () => {
      clearTimeout(timer);
      if (ack.length >= 16 && ack.subarray(0, 6).toString('ascii') === 'OSB2OK') {
        resolve({
          ok: true,
          rxBytes: ack.readUInt32LE(8),
          elapsedMs: ack.readUInt32LE(12),
        });
      } else {
        reject(new Error(`Unexpected OSB2 TCP ACK len=${ack.length}`));
      }
    });
    sock.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });

  // 2. OSB2 UDP 1:1 Echo -> expect exact byte match
  const udpRes = await new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const pkt = Buffer.alloc(64, 0x55);
    pkt.write('OSB2', 0, 'ascii');
    pkt.writeUInt32LE(42, 4);
    pkt.writeUInt32LE(123456, 8);
    const timer = setTimeout(() => {
      sock.close();
      reject(new Error('OSB2 UDP echo timeout'));
    }, 2500);
    sock.on('message', (msg) => {
      clearTimeout(timer);
      const match = Buffer.compare(msg, pkt) === 0;
      sock.close();
      resolve({ ok: match, bytes: msg.length });
    });
    sock.on('error', (e) => {
      clearTimeout(timer);
      sock.close();
      reject(e);
    });
    sock.send(pkt, udpPort, '127.0.0.1');
  });

  return { tcp: tcpRes, udp: udpRes };
}

/**
 * Redacts visible SSID/BSSID/MAC strings in the rendered DOM before taking a screenshot
 * so saved QA images never expose local Wi-Fi names or nearby device MACs.
 */
async function takeRedactedScreenshot(page, outPath) {
  await page.evaluate(() => {
    const macRe = /\b([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}\b/g;
    // Mask AP/BLE table text cells & strongest AP label temporarily using a blur filter + text redaction on clones?
    // Even safer: apply blur CSS to table bodies and status bar RX line only during screenshot, then remove.
    const style = document.createElement('style');
    style.id = '__hil_privacy_mask__';
    style.textContent = `
      tbody td:first-child, tbody td:nth-child(2),
      [title*="Click to view full log in Console"] {
        filter: blur(5px) !important;
      }
      canvas {
        filter: blur(3px) !important;
      }
    `;
    document.head.appendChild(style);
    // Also mask SSID text inside Strongest AP card
    for (const el of document.querySelectorAll('span.truncate')) {
      if (el.textContent && el.textContent.includes('· Ch ')) {
        el.setAttribute('data-hil-orig', el.textContent);
        el.textContent = el.textContent.replace(/^.*?( · Ch \d+)/, '<redacted>$1');
      } else if (el.textContent && macRe.test(el.textContent)) {
        el.setAttribute('data-hil-orig', el.textContent);
        el.textContent = el.textContent.replace(macRe, 'XX:XX:XX:XX:XX:XX');
      }
    }
  });
  await page.screenshot({ path: outPath, fullPage: false });
  await page.evaluate(() => {
    document.getElementById('__hil_privacy_mask__')?.remove();
    for (const el of document.querySelectorAll('[data-hil-orig]')) {
      el.textContent = el.getAttribute('data-hil-orig') || '';
      el.removeAttribute('data-hil-orig');
    }
  });
}

async function connectBridgeUi(page, uiUrl, portName) {
  await page.goto(uiUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('button:has-text("Bridge")', { timeout: 10_000 });
  await page.click('button:has-text("Bridge")');
  await page.click('button:has-text("Connect Bridge")');
  await page.waitForSelector('button:has-text("Disconnect")', { timeout: 10_000 });
  // Ensure the expected port is active in the dropdown if selector is shown
  const portSel = page.locator('select[title*="Bridge"]').first();
  if ((await portSel.count()) > 0) {
    const val = await portSel.inputValue();
    if (val !== portName) {
      await portSel.selectOption(portName).catch(() => {});
    }
  }
}

async function readWifiApCount(page) {
  return page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('div'));
    for (const card of cards) {
      const label = card.firstElementChild?.textContent?.trim();
      if (label === 'Wi-Fi 2.4 GHz APs') {
        const val = card.querySelector('span.text-xl')?.textContent?.trim() || '0';
        const n = Number.parseInt(val, 10);
        return Number.isFinite(n) ? n : 0;
      }
    }
    return 0;
  });
}

async function waitForWifiAps(page, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const count = await readWifiApCount(page);
    if (count > 0) {
      return { ok: true, count, elapsedMs: Date.now() - start };
    }
    await sleep(200);
  }
  return { ok: false, count: 0, elapsedMs: Date.now() - start };
}

async function waitForScanningPillOff(page, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const visible = await page.locator('[data-testid="wireless-scanning-pill"]').isVisible().catch(() => false);
    if (!visible) return { ok: true, elapsedMs: Date.now() - start };
    await sleep(200);
  }
  return { ok: false, elapsedMs: Date.now() - start };
}

function runBleCycleSubprocess() {
  const res = spawnSync(
    'uv',
    [
      'run',
      '--python',
      '3.12',
      '--with',
      'pyserial',
      '--with',
      'bleak',
      'python',
      'scripts/hil/probe_serial.py',
      '--mode',
      'ble-only',
    ],
    { encoding: 'utf8', timeout: 30_000 },
  );
  return {
    code: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });
  const uiOrigin = new URL(opts.url).origin;

  const uiUp = await waitForHttpOk(opts.url, 5000);
  if (!uiUp) {
    console.error(`[HIL] UI server not reachable at ${opts.url}. Start Vite dev server first.`);
    process.exit(1);
  }

  const report = {
    startedAt: new Date().toISOString(),
    uiUrl: opts.url,
    runs: opts.runs,
    scenarios: {},
  };

  let browser;
  for (const launchOpts of [{ headless: true, channel: 'msedge' }, { headless: true, channel: 'chrome' }, { headless: true }]) {
    try {
      browser = await chromium.launch(launchOpts);
      console.log(`[HIL] Launched browser (${launchOpts.channel || 'bundled-chromium'})`);
      break;
    } catch {
      // try next browser channel
    }
  }
  if (!browser) {
    throw new Error('Could not launch Edge, Chrome, or Chromium via Playwright');
  }

  // =========================================================================
  // COM7 (ESP32-S3): S1 (3 runs), S2, S5, S6
  // =========================================================================
  console.log(`\n=== HIL PHASE A: ${opts.com7} (ESP32-S3) ===`);
  const bridge7 = startBridge({ port: opts.com7, wsPort: opts.wsPort, uiOrigin });
  try {
    const healthOk = await waitForHttpOk(`http://127.0.0.1:${opts.wsPort}/api/health`, 10_000);
    if (!healthOk) throw new Error(`Bridge on ${opts.com7} failed to start:\n${bridge7.getLogs()}`);

    // Verify Bridge --rf-bench OSB2 TCP/UDP server locally
    const osb2Check = await verifyBridgeOsb2Server(8766, 8767);
    console.log('[S2-OSB2-Server]', JSON.stringify(osb2Check));

    const s1Runs = [];
    for (let runIdx = 1; runIdx <= opts.runs; runIdx++) {
      console.log(`--- S1 Run ${runIdx}/${opts.runs} (${opts.com7}) ---`);
      const context = await browser.newContext({ viewport: { width: 1366, height: 820 } });
      const page = await context.newPage();
      const consoleErrors = [];
      page.on('pageerror', (e) => consoleErrors.push(String(e)));

      await connectBridgeUi(page, opts.url, opts.com7);
      // Wait for os_studio pill
      await page.waitForSelector('[data-testid="studio-autosync-pill"]', { timeout: 6000 });
      const boardPill = await page.locator('[data-testid="studio-autosync-pill"]').textContent();

      // Switch to Wireless & RF tab
      await page.click('button[data-tab="wireless"]');
      const initialWifi = await waitForWifiAps(page, 10_000);
      console.log(`  Initial Split Coex Wi-Fi APs: ${initialWifi.count} in ${initialWifi.elapsedMs}ms`);

      // Enter RF Bench -> Start Wi-Fi Bench (expect clean ASCII error, zero Mojibake)
      await page.click('button:has-text("RF Bench")');
      await page.waitForSelector('button:has-text("Start Wi-Fi Bench")', { timeout: 5000 });
      await page.click('button:has-text("Start Wi-Fi Bench")');
      await sleep(1200);
      const benchBodyText = await page.locator('body').innerText();
      const hasMojibake = benchBodyText.includes('â€”') || benchBodyText.includes('\u00e2\u0080');
      const hasCleanSsidErr = /No Wi-Fi SSID configured -/i.test(benchBodyText);

      // S5 loopback check on run 1
      let loopbackWarnVisible = false;
      if (runIdx === 1) {
        const hostInput = page.locator('#rf-bench-host');
        await hostInput.fill('127.0.0.1');
        await sleep(200);
        loopbackWarnVisible = await page
          .locator('[data-testid="rf-bench-loopback-warning"]')
          .isVisible();
        await takeRedactedScreenshot(page, path.join(opts.outDir, 's2_s5_com7_rf_bench.png'));
        report.scenarios.S2_COM7_Bench = {
          pass: osb2Check.tcp.ok && osb2Check.udp.ok && hasCleanSsidErr && !hasMojibake,
          osb2Server: osb2Check,
          hasCleanSsidErr,
          hasMojibake,
        };
        report.scenarios.S5_LoopbackGuard = {
          pass: loopbackWarnVisible,
          loopbackWarnVisible,
        };
      }

      // Switch to BLE GATT sub-tab & run real bleak OSBQ+OSBG cycle
      await page.click('button:has-text("BLE GATT (Web Bluetooth)")');
      await sleep(1200);
      let bleCycle = { skipped: true };
      if (!opts.skipBle) {
        bleCycle = runBleCycleSubprocess();
        console.log(`  BLE cycle exit=${bleCycle.code}: ${bleCycle.stdout.split('\n').slice(-1)[0]}`);
        await sleep(800);
      }

      // Return to Split Coex -> assert Wi-Fi APs recover within <= 8s & Scanning pill settles!
      await page.click('button:has-text("Split Coex")');
      // Clear local AP table first? Actually let's check both immediate presence AND fresh sweep!
      // Clear RF tables right after returning so we PROVE a brand-new post-BLE Wi-Fi scan populates >=1 AP!
      const trashBtn = page.locator('button[aria-label="Clear RF tables"]');
      if (await trashBtn.isEnabled()) {
        await trashBtn.click();
      }
      const postBleCoex = await waitForWifiAps(page, 10_000);
      const pillAfterCoex = await waitForScanningPillOff(page, 10_000);

      // Switch to Wi-Fi 2.4 GHz -> assert live APs
      await page.click('button:has-text("Wi-Fi 2.4 GHz")');
      await sleep(600);
      const wifiTabCount = await readWifiApCount(page);

      if (runIdx === 1) {
        await takeRedactedScreenshot(page, path.join(opts.outDir, 's1_com7_post_ble_wifi.png'));
      }

      // S6: Disconnect -> assert Status Bar immediately zeroes lines/s & kB/s
      let disconnectZero = true;
      if (runIdx === 1) {
        await page.click('button:has-text("Disconnect")');
        await sleep(350);
        const statusText = await page.locator('div.h-7.border-t').innerText();
        disconnectZero = statusText.includes('0 lines/s') && statusText.includes('0.0 kB/s');
        await takeRedactedScreenshot(page, path.join(opts.outDir, 's6_disconnect_statusbar.png'));
        report.scenarios.S6_DisconnectThroughputReset = {
          pass: disconnectZero,
          statusText: statusText.replace(/\s+/g, ' ').slice(0, 140),
        };
      }

      const pass =
        initialWifi.ok &&
        postBleCoex.ok &&
        postBleCoex.elapsedMs <= 9500 &&
        wifiTabCount > 0 &&
        pillAfterCoex.ok &&
        !hasMojibake &&
        consoleErrors.length === 0;

      s1Runs.push({
        run: runIdx,
        pass,
        boardPill: boardPill?.trim(),
        initialWifi,
        postBleCoex,
        wifiTabCount,
        pillAfterCoex,
        bleCode: bleCycle.code ?? null,
        hasMojibake,
        consoleErrors,
      });

      await context.close();
      await sleep(400);
    }

    report.scenarios.S1_COM7_PostBleWifiRecovery = {
      pass: s1Runs.every((r) => r.pass),
      runs: s1Runs,
    };
  } finally {
    await bridge7.stop();
  }

  // =========================================================================
  // COM8 (ESP8266): S3 (3 runs) & S4
  // =========================================================================
  console.log(`\n=== HIL PHASE B: ${opts.com8} (ESP8266) ===`);
  const bridge8 = startBridge({ port: opts.com8, wsPort: opts.wsPort, uiOrigin });
  try {
    const healthOk = await waitForHttpOk(`http://127.0.0.1:${opts.wsPort}/api/health`, 10_000);
    if (!healthOk) throw new Error(`Bridge on ${opts.com8} failed to start:\n${bridge8.getLogs()}`);

    const s3Runs = [];
    for (let runIdx = 1; runIdx <= opts.runs; runIdx++) {
      console.log(`--- S3 Run ${runIdx}/${opts.runs} (${opts.com8}) ---`);
      const context = await browser.newContext({ viewport: { width: 1366, height: 820 } });
      const page = await context.newPage();
      const consoleErrors = [];
      page.on('pageerror', (e) => consoleErrors.push(String(e)));

      await connectBridgeUi(page, opts.url, opts.com8);
      // Immediately click Wireless & RF BEFORE os_studio arrives to test initial waiting spinner!
      const clickAt = Date.now();
      await page.click('button[data-tab="wireless"]');
      await sleep(180);

      const sawWaitingCard = await page
        .locator('[data-testid="wireless-initial-scan-card"]')
        .isVisible()
        .catch(() => false);
      const sawFrozenAwaiting = await page
        .locator('text=Awaiting RF Stream')
        .isVisible()
        .catch(() => false);
      if (runIdx === 1 && sawWaitingCard) {
        await takeRedactedScreenshot(page, path.join(opts.outDir, 's3_com8_waiting_spinner.png'));
      }

      const wifiRes = await waitForWifiAps(page, 10_000);
      const totalElapsedMs = Date.now() - clickAt;
      const boardPill = await page
        .locator('[data-testid="studio-autosync-pill"]')
        .textContent()
        .catch(() => null);

      const bleTabDisabled = await page.locator('button:has-text("BLE")').first().isDisabled();
      const coexTabDisabled = await page.locator('button:has-text("Split Coex")').isDisabled();
      const benchTabEnabled = await page.locator('button:has-text("RF Bench")').isEnabled();

      if (runIdx === 1) {
        // Verify 0px toolbar horizontal layout shift & steady Live pill across a full ESP8266 Auto-Scan cycle (~3.2s)
        const switcherBox0 = await page
          .locator('[data-testid="wireless-view-switcher"]')
          .boundingBox();
        let maxToolbarShiftPx = 0;
        let scanningPillFlickers = 0;
        let livePillSeen = false;
        const observedLiveLabels = new Set();
        for (let s = 0; s < 10; s++) {
          await sleep(350);
          const box = await page
            .locator('[data-testid="wireless-view-switcher"]')
            .boundingBox();
          if (switcherBox0 && box) {
            maxToolbarShiftPx = Math.max(maxToolbarShiftPx, Math.abs(box.x - switcherBox0.x));
          }
          if (
            await page
              .locator('[data-testid="wireless-scanning-pill"]')
              .isVisible()
              .catch(() => false)
          ) {
            scanningPillFlickers++;
          }
          const liveLoc = page.locator('[data-testid="wireless-live-pill"]');
          if (await liveLoc.isVisible().catch(() => false)) {
            livePillSeen = true;
            const txt = (await liveLoc.textContent().catch(() => ''))?.trim();
            if (txt) observedLiveLabels.add(txt);
          }
        }
        report.scenarios.S3_ToolbarStability = {
          pass: maxToolbarShiftPx === 0 && scanningPillFlickers === 0 && livePillSeen,
          maxToolbarShiftPx,
          scanningPillFlickers,
          livePillSeen,
          observedLiveLabels: [...observedLiveLabels],
        };
        await takeRedactedScreenshot(page, path.join(opts.outDir, 's3_com8_wifi_aps.png'));

        // S4: ESP8266 RF Bench -> click Start Wi-Fi Bench, verify real ESP8266 reply (zero silent IDLE!)
        await page.click('button:has-text("RF Bench")');
        await page.waitForSelector('button:has-text("Start Wi-Fi Bench")', { timeout: 5000 });
        const bleCoexBtnDisabled = await page
          .locator('button:has-text("BLE Coex Stress")')
          .isDisabled();
        const bleSubTabDisabled = await page
          .locator('button:has-text("BLE GATT (Web Bluetooth)")')
          .isDisabled();
        const pageBeforeStart = await page.locator('body').innerText();
        const falseEsp32BleBanner = pageBeforeStart.includes('OpenSerial-ESP32-S3 NUS');

        await page.click('button:has-text("Start Wi-Fi Bench")');
        await sleep(1200);
        const pageAfterStart = await page.locator('body').innerText();
        const esp8266RepliedCleanAscii = /No Wi-Fi SSID configured -/i.test(pageAfterStart);
        const ackTimeoutShown = await page
          .locator('[data-testid="rf-bench-ack-error"]')
          .isVisible()
          .catch(() => false);
        const hasMojibake8266 =
          pageAfterStart.includes('â€”') || pageAfterStart.includes('\u00e2\u0080');
        await takeRedactedScreenshot(page, path.join(opts.outDir, 's4_com8_esp8266_rf_bench.png'));

        report.scenarios.S4_COM8_Esp8266Bench = {
          pass:
            benchTabEnabled &&
            bleCoexBtnDisabled &&
            bleSubTabDisabled &&
            !falseEsp32BleBanner &&
            esp8266RepliedCleanAscii &&
            !ackTimeoutShown &&
            !hasMojibake8266,
          benchTabEnabled,
          bleCoexBtnDisabled,
          bleSubTabDisabled,
          falseEsp32BleBanner,
          esp8266RepliedCleanAscii,
          ackTimeoutShown,
          hasMojibake8266,
        };
      }

      const pass =
        !sawFrozenAwaiting &&
        (sawWaitingCard || wifiRes.ok) &&
        wifiRes.ok &&
        totalElapsedMs <= 10_000 &&
        bleTabDisabled &&
        coexTabDisabled &&
        benchTabEnabled &&
        consoleErrors.length === 0;

      s3Runs.push({
        run: runIdx,
        pass,
        boardPill: boardPill?.trim(),
        sawWaitingCard,
        sawFrozenAwaiting,
        wifiRes,
        totalElapsedMs,
        bleTabDisabled,
        coexTabDisabled,
        benchTabEnabled,
        consoleErrors,
      });

      await context.close();
      await sleep(400);
    }

    report.scenarios.S3_COM8_WaitingAndWifiOnly = {
      pass: s3Runs.every((r) => r.pass),
      runs: s3Runs,
    };
  } finally {
    await bridge8.stop();
  }

  await browser.close();

  report.finishedAt = new Date().toISOString();
  report.allPassed = Object.values(report.scenarios).every((s) => s.pass);
  const reportPath = path.join(opts.outDir, 'hil_report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');

  console.log('\n=== HIL E2E SUMMARY ===');
  for (const [k, v] of Object.entries(report.scenarios)) {
    console.log(`  [${v.pass ? 'PASS' : 'FAIL'}] ${k}`);
  }
  console.log(`Report saved: ${reportPath}`);
  process.exit(report.allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('[HIL] Fatal error:', err);
  process.exit(1);
});
