import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_RF_AUTO_INTERVAL_MS,
  buildRfAutoCommand,
  createInitialRfDataState,
  applyRfBatch,
  isRfJsonEnvelope,
  parseRfEvent,
  type RfEvent,
} from '../src/lib/rf.ts';
import {
  getWirelessUiCapabilities,
  hasStudioBoardChanged,
  parseStudioAnnouncement,
  resolvePreferredRfViewMode,
  resolveSessionResetAction,
  resolveWirelessEmptyState,
  shouldAutoWakeBleAdvertising,
  stepSessionResetTracker,
  type SessionResetTrackerState,
  type StudioDeviceState,
} from '../src/lib/studioSync.ts';
import {
  createInitialSilentRxWatchdogState,
  parseControlLinesMode,
  pulseHardwareResetSignals,
  releaseBootControlSignals,
  resolveEffectiveControlLinesBehavior,
  transitionSilentRxWatchdog,
  VALID_CONTROL_LINES_MODES,
  type SerialControlLinesMode,
  type SerialControlSignals,
} from '../src/lib/serialSignals.ts';
import {
  pulseUartHardReset,
  type EsptoolTransportAdapter,
} from '../src/lib/espFlasher.ts';
import {
  RESOLUTION_PRESETS,
  StatefulBinaryDemuxer,
  type PixelData,
} from '../src/lib/framebuffer.ts';
import { framebufferStore } from '../src/store/framebufferStore.ts';
import {
  extractWidgetsFromBatch,
  parseSerialPayloadDetailed,
  syncSerialFrameStream,
} from '../src/lib/parser.ts';
import { isRecoverableSerialReadError } from '../src/lib/serialErrors.ts';
import { runUsbSerialReadLoop } from '../src/lib/usbReadLoop.ts';
import {
  BaudProbeEvaluator,
  describeUsbDevice,
  resolveAutoScanCandidates,
} from '../src/lib/autoSerial.ts';
import { useRfStore } from '../src/store/rfStore.ts';
import { parseVirtualShieldEvent } from '../src/lib/virtualShield.ts';
import {
  generateArduinoAvrAllInOneCode,
  generateEsp32AllInOneCode,
  generateEsp8266AllInOneCode,
  generateMicroPythonAllInOneCode,
  generateStm32AllInOneCode,
} from '../src/lib/codegen/index.ts';

const execFileAsync = promisify(execFile);

function resolveExecutable(cmd: string, envOverrideVar?: string, extraCandidates: string[] = []): string {
  if (envOverrideVar) {
    const override = process.env[envOverrideVar];
    if (override && fs.existsSync(override)) {
      return override;
    }
  }
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd.endsWith(ext) ? cmd : `${cmd}${ext}`);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  for (const candidate of extraCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return cmd;
}

const GXX_BIN = resolveExecutable('g++', 'OPENSERIAL_GXX', [
  'C:\\msys64\\ucrt64\\bin\\g++.exe',
  'C:\\msys64\\mingw64\\bin\\g++.exe',
  'C:\\ProgramData\\chocolatey\\bin\\g++.exe',
]);
const GCC_BIN = resolveExecutable('gcc', 'OPENSERIAL_GCC', [
  'C:\\msys64\\ucrt64\\bin\\gcc.exe',
  'C:\\msys64\\mingw64\\bin\\gcc.exe',
  'C:\\ProgramData\\chocolatey\\bin\\gcc.exe',
]);
const UV_BIN = resolveExecutable('uv', 'OPENSERIAL_UV', [
  path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'uv.exe' : 'uv'),
  path.join(os.homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'uv.exe' : 'uv'),
]);

interface SimProbeResult {
  _sim_probe: true;
  wifi_begun_cold?: number;
  ble_begun_cold?: number;
  wifi_begun_rf?: number;
  ble_begun_rf?: number;
  low_inrush_mhz_seen?: number;
  sleep_begin_cold?: number;
  wake_calls?: number;
  wifi_max_tx_pwr_dbm?: number;
  scan_starts?: number;
  min_inter_scan_gap_ms?: number;
}

interface ParsedSimOutput {
  announcements: ReturnType<typeof parseStudioAnnouncement>[];
  rfEvents: RfEvent[];
  rfRawLines: string[];
  telemetryFrames: NonNullable<ReturnType<typeof parseSerialPayloadDetailed>>[];
  shieldEvents: NonNullable<ReturnType<typeof parseVirtualShieldEvent>>[];
  pixels: PixelData[];
  probe: SimProbeResult | null;
  badJsonLines: string[];
}

function parseRawFirmwareStream(rawBytes: Uint8Array): ParsedSimOutput {
  const demuxer = new StatefulBinaryDemuxer();
  const { pixels, cleanTextBytes } = demuxer.push(rawBytes);
  const text = new TextDecoder('utf-8').decode(cleanTextBytes);
  const lines = text.split(/\r?\n/);

  const announcements: ReturnType<typeof parseStudioAnnouncement>[] = [];
  const rfEvents: RfEvent[] = [];
  const rfRawLines: string[] = [];
  const telemetryFrames: NonNullable<ReturnType<typeof parseSerialPayloadDetailed>>[] = [];
  const shieldEvents: NonNullable<ReturnType<typeof parseVirtualShieldEvent>>[] = [];
  const badJsonLines: string[] = [];
  let probe: SimProbeResult | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('{')) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (obj._sim_probe === true) {
          probe = obj as unknown as SimProbeResult;
          continue;
        }
      } catch {
        badJsonLines.push(line);
        continue;
      }
    }

    const ann = parseStudioAnnouncement(line);
    if (ann) {
      announcements.push(ann);
      continue;
    }

    if (isRfJsonEnvelope(line)) {
      rfRawLines.push(line);
      const rfEv = parseRfEvent(line);
      if (rfEv) rfEvents.push(rfEv);
      continue;
    }

    const vsEv = parseVirtualShieldEvent(line);
    if (vsEv) {
      shieldEvents.push(vsEv);
      continue;
    }

    const tele = parseSerialPayloadDetailed(line);
    if (tele) {
      telemetryFrames.push(tele);
    }
  }

  return {
    announcements,
    rfEvents,
    rfRawLines,
    telemetryFrames,
    shieldEvents,
    pixels,
    probe,
    badJsonLines,
  };
}

function writeFilHeaders(incDir: string): void {
  fs.mkdirSync(path.join(incDir, 'soc'), { recursive: true });
  fs.mkdirSync(path.join(incDir, 'freertos'), { recursive: true });
  fs.mkdirSync(path.join(incDir, 'lwip'), { recursive: true });

  const files: Record<string, string> = {
    'sdkconfig.h': `
#pragma once
#if !defined(CONFIG_IDF_TARGET_ESP32S2)
#define CONFIG_BT_ENABLED 1
#endif
`,
    'soc/soc_caps.h': `
#pragma once
#ifndef SOC_WIFI_SUPPORTED
#if defined(CONFIG_IDF_TARGET_ESP32H2)
#define SOC_WIFI_SUPPORTED 0
#else
#define SOC_WIFI_SUPPORTED 1
#endif
#endif
#ifndef SOC_BLE_SUPPORTED
#if defined(CONFIG_IDF_TARGET_ESP32S2)
#define SOC_BLE_SUPPORTED 0
#else
#define SOC_BLE_SUPPORTED 1
#endif
#endif
#ifndef SOC_TEMP_SENSOR_SUPPORTED
#if defined(CONFIG_IDF_TARGET_ESP32)
#define SOC_TEMP_SENSOR_SUPPORTED 0
#else
#define SOC_TEMP_SENSOR_SUPPORTED 1
#endif
#endif
`,
    'esp_arduino_version.h': `
#pragma once
#define ESP_ARDUINO_VERSION_MAJOR 3
`,
    'Arduino.h': `
#pragma once
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#ifdef _WIN32
#include <io.h>
#include <fcntl.h>
#endif

static uint32_t g_simNowMs = 0;
static uint32_t g_simCpuMhz = 240;
static int g_simLowInrushSeen = 0;
[[maybe_unused]] static int g_simWifiBegun = 0;
[[maybe_unused]] static int g_simWifiScanStarts = 0;
[[maybe_unused]] static uint32_t g_simScanStartLog[32] = {0};
[[maybe_unused]] static uint32_t g_simScanEndLog[32] = {0};
[[maybe_unused]] static size_t g_simScanLogLen = 0;
static char g_simRxQueue[4096];
static size_t g_simRxHead = 0;
static size_t g_simRxTail = 0;

#ifndef A0
#define A0 0
#endif
static inline int analogRead(int) { return 512; }
static inline char* dtostrf(double val, signed char, unsigned char prec, char* s) {
  snprintf(s, 32, "%.*f", (int)prec, val);
  return s;
}

static inline unsigned long millis() { return (unsigned long)g_simNowMs; }
static inline unsigned long micros() { return (unsigned long)(g_simNowMs * 1000UL); }
static inline void delay(unsigned long ms) { g_simNowMs += (uint32_t)ms; }
static inline void yield() {}
static inline uint32_t getCpuFrequencyMhz() { return g_simCpuMhz; }
static inline bool setCpuFrequencyMhz(uint32_t mhz) {
  g_simCpuMhz = mhz;
  if (mhz <= 80U) g_simLowInrushSeen++;
  return true;
}
#if defined(SOC_TEMP_SENSOR_SUPPORTED) && SOC_TEMP_SENSOR_SUPPORTED && !defined(CONFIG_IDF_TARGET_ESP32)
static inline float temperatureRead() {
  return 38.5f + 0.05f * sinf((float)g_simNowMs * 0.001f);
}
#endif

static inline void simPushRx(const char* s) {
  if (!s) return;
  while (*s) {
    size_t next = (g_simRxTail + 1U) % sizeof(g_simRxQueue);
    if (next == g_simRxHead) break;
    g_simRxQueue[g_simRxTail] = *s++;
    g_simRxTail = next;
  }
}

// Delayed-free poisoning String class: any dangling const char* UAF sees GARBAGE_UAF_POISON.
class String {
public:
  String() : buf_(allocZero(1)) {}
  String(const char* s) {
    if (!s) { buf_ = allocZero(1); len_ = 0; return; }
    len_ = strlen(s);
    buf_ = new char[len_ + 32U];
    memcpy(buf_, s, len_ + 1U);
  }
  String(const String& o) : len_(o.len_) {
    buf_ = new char[len_ + 32U];
    memcpy(buf_, o.buf_, len_ + 1U);
  }
  String(String&& o) noexcept : buf_(o.buf_), len_(o.len_) {
    o.buf_ = allocZero(1);
    o.len_ = 0;
  }
  String& operator=(const String& o) {
    if (this == &o) return *this;
    poisonOwn();
    len_ = o.len_;
    buf_ = new char[len_ + 32U];
    memcpy(buf_, o.buf_, len_ + 1U);
    return *this;
  }
  ~String() { poisonOwn(); }
  const char* c_str() const { return buf_; }
  size_t length() const { return len_; }
  int toInt() const { return atoi(buf_); }
private:
  char* buf_ = nullptr;
  size_t len_ = 0;
  static char* allocZero(size_t n) {
    char* p = new char[n + 32U];
    p[0] = '\\0';
    return p;
  }
  void poisonOwn() {
    if (buf_) {
      static const char POISON[] = "<<<<UAF_POISON>>>>";
      memcpy(buf_, POISON, sizeof(POISON));
      buf_ = nullptr; // Intentionally retain poisoned slot during short test process
    }
  }
};

struct SimSerial {
  void begin(unsigned long) {
#ifdef _WIN32
    _setmode(_fileno(stdout), _O_BINARY);
#endif
  }
  void end() {}
  void setRxBufferSize(size_t) {}
  void setTxBufferSize(size_t) {}
  void flush() { fflush(stdout); }
  int available() {
    if (g_simRxTail >= g_simRxHead) return (int)(g_simRxTail - g_simRxHead);
    return (int)(sizeof(g_simRxQueue) - g_simRxHead + g_simRxTail);
  }
  int read() {
    if (g_simRxHead == g_simRxTail) return -1;
    uint8_t c = (uint8_t)g_simRxQueue[g_simRxHead];
    g_simRxHead = (g_simRxHead + 1U) % sizeof(g_simRxQueue);
    return (int)c;
  }
  size_t write(uint8_t b) {
    fwrite(&b, 1, 1, stdout);
    return 1;
  }
  size_t write(const uint8_t* p, size_t n) {
    if (!p || n == 0) return 0;
    return fwrite(p, 1, n, stdout);
  }
  size_t write(const char* p, size_t n) {
    if (!p || n == 0) return 0;
    return fwrite(p, 1, n, stdout);
  }
  size_t print(const char* s) { return s ? write(s, strlen(s)) : 0; }
  size_t println(const char* s) { size_t n = print(s); n += write('\\n'); return n; }
  explicit operator bool() const { return true; }
};

struct SimEspChip {
  uint32_t getFreeHeap() const { return 196608U; }
};

[[maybe_unused]] static SimSerial Serial;
[[maybe_unused]] static SimEspChip ESP;
`,
    'Preferences.h': `
#pragma once
#include <stddef.h>
#include <string.h>

class Preferences {
public:
  bool begin(const char*, bool = false) { return true; }
  void end() {}
  void clear() { ssid_[0] = '\\0'; pass_[0] = '\\0'; }
  size_t getString(const char* k, char* out, size_t maxLen) {
    if (!k || !out || maxLen == 0) return 0;
    const char* src = strcmp(k, "ssid") == 0 ? ssid_ : (strcmp(k, "pass") == 0 ? pass_ : "");
    size_t len = strlen(src);
    if (len >= maxLen) len = maxLen - 1U;
    memcpy(out, src, len);
    out[len] = '\\0';
    return len;
  }
  size_t putString(const char* k, const char* v) {
    if (!k || !v) return 0;
    char* dst = strcmp(k, "ssid") == 0 ? ssid_ : (strcmp(k, "pass") == 0 ? pass_ : nullptr);
    if (!dst) return 0;
    size_t len = strlen(v);
    if (len >= 64U) len = 63U;
    memcpy(dst, v, len);
    dst[len] = '\\0';
    return len;
  }
private:
  char ssid_[64] = {0};
  char pass_[64] = {0};
};
`,
    'EEPROM.h': `
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>
struct SimEeprom {
  uint8_t mem[512] = {0};
  void begin(size_t) {}
  uint8_t read(int i) { return (i >= 0 && i < 512) ? mem[i] : 0; }
  void write(int i, uint8_t v) { if (i >= 0 && i < 512) mem[i] = v; }
  template <typename T>
  T& get(int addr, T& t) {
    if (addr >= 0 && (size_t)addr + sizeof(T) <= sizeof(mem)) memcpy(&t, mem + addr, sizeof(T));
    return t;
  }
  template <typename T>
  const T& put(int addr, const T& t) {
    if (addr >= 0 && (size_t)addr + sizeof(T) <= sizeof(mem)) memcpy(mem + addr, &t, sizeof(T));
    return t;
  }
  bool commit() { return true; }
  void end() {}
};
[[maybe_unused]] static SimEeprom EEPROM;
`,
    'WiFi.h': `
#pragma once
#include "Arduino.h"

enum { WIFI_OFF = 0, WIFI_STA = 1 };
enum { WL_DISCONNECTED = 0, WL_CONNECTED = 3 };
enum { WIFI_SCAN_RUNNING = -1, WIFI_SCAN_FAILED = -2 };
enum wifi_power_t { WIFI_POWER_11dBm = 44 };
enum wifi_auth_mode_t {
  WIFI_AUTH_OPEN = 0,
  WIFI_AUTH_WEP = 1,
  WIFI_AUTH_WPA_PSK = 2,
  WIFI_AUTH_WPA2_PSK = 3,
  WIFI_AUTH_WPA_WPA2_PSK = 4,
  WIFI_AUTH_WPA3_PSK = 6,
  WIFI_AUTH_WPA2_WPA3_PSK = 7
};
enum wifi_second_chan_t {
  WIFI_SECOND_CHAN_NONE = 0,
  WIFI_SECOND_CHAN_ABOVE = 1,
  WIFI_SECOND_CHAN_BELOW = 2
};

struct wifi_ap_record_t {
  uint8_t bssid[6];
  uint8_t ssid[33];
  uint8_t primary;
  wifi_second_chan_t second;
  int8_t rssi;
  wifi_auth_mode_t authmode;
};

struct IPAddress {
  uint8_t oct[4] = {192, 168, 1, 42};
  uint8_t operator[](int i) const { return (i >= 0 && i < 4) ? oct[i] : 0; }
};

static uint32_t g_simActiveScanDoneMs = 0;
static bool g_simActiveScan = false;

static wifi_ap_record_t g_simAps[3] = {
  { {0x10, 0x20, 0x30, 0x40, 0x50, 0x01}, "OpenSerial_S3_Lab", 6, WIFI_SECOND_CHAN_NONE, -44, WIFI_AUTH_WPA2_PSK },
  { {0x10, 0x20, 0x30, 0x40, 0x50, 0x02}, "", 1, WIFI_SECOND_CHAN_ABOVE, -68, WIFI_AUTH_OPEN },
  { {0x10, 0x20, 0x30, 0x40, 0x50, 0x03}, "Lab\\"Quote\\\\AP", 11, WIFI_SECOND_CHAN_NONE, -76, WIFI_AUTH_WPA2_WPA3_PSK }
};

class SimWiFiClass {
public:
  void mode(int m) { if (m == WIFI_STA) g_simWifiBegun++; }
  void setTxPower(wifi_power_t) {}
  void setAutoReconnect(bool) {}
  void disconnect(bool = false, bool = false) {}
  void begin(const char*, const char* = nullptr) { g_simWifiBegun++; }
  int status() const { return WL_DISCONNECTED; }
  int RSSI() const { return -55; }
  IPAddress localIP() const { return IPAddress(); }
  int16_t scanNetworks(bool = true, bool = true, bool = false, uint32_t = 95) {
    g_simWifiBegun++;
    g_simWifiScanStarts++;
    g_simActiveScan = true;
    g_simActiveScanDoneMs = g_simNowMs + 280U;
    if (g_simScanLogLen < 32U) {
      g_simScanStartLog[g_simScanLogLen] = g_simNowMs;
      g_simScanEndLog[g_simScanLogLen] = 0;
      g_simScanLogLen++;
    }
    return WIFI_SCAN_RUNNING;
  }
  int16_t scanComplete() {
    if (!g_simActiveScan) return WIFI_SCAN_FAILED;
    if ((int32_t)(g_simNowMs - g_simActiveScanDoneMs) < 0) return WIFI_SCAN_RUNNING;
    if (g_simScanLogLen > 0U && g_simScanEndLog[g_simScanLogLen - 1U] == 0U) {
      g_simScanEndLog[g_simScanLogLen - 1U] = g_simNowMs;
    }
    return 3;
  }
  void scanDelete() { g_simActiveScan = false; }
  const void* getScanInfoByIndex(int i) const {
    return (i >= 0 && i < 3) ? &g_simAps[i] : nullptr;
  }
};

static SimWiFiClass WiFi;
`,
    'ESP8266WiFi.h': `
#pragma once
#include "Arduino.h"

enum { WIFI_OFF = 0, WIFI_STA = 1 };
enum { WL_DISCONNECTED = 0, WL_CONNECTED = 3 };
enum { WIFI_SCAN_RUNNING = -1, WIFI_SCAN_FAILED = -2 };
enum { ENC_TYPE_WEP = 5, ENC_TYPE_TKIP = 2, ENC_TYPE_NONE = 7, ENC_TYPE_CCMP = 4, ENC_TYPE_AUTO = 8 };

static int g_sim8266SleepBegin = 0;
static int g_sim8266WakeCalls = 0;
static float g_sim8266MaxPower = 0.0f;
static int g_sim8266ScanStarts = 0;
static bool g_sim8266Scanning = false;
static uint32_t g_sim8266ScanDoneMs = 0;

struct Sim8266Ap {
  const char* ssid;
  uint8_t bssid[6];
  int32_t ch;
  int32_t rssi;
  uint8_t auth;
};

static const Sim8266Ap g_sim8266Aps[3] = {
  { "OpenSerial_Lab_AP", {0x22, 0x33, 0x44, 0x55, 0x66, 0x01}, 6, -42, ENC_TYPE_CCMP },
  { "", {0x22, 0x33, 0x44, 0x55, 0x66, 0x02}, 1, -69, ENC_TYPE_NONE },
  { "Guest\\"Net", {0x22, 0x33, 0x44, 0x55, 0x66, 0x03}, 11, -74, ENC_TYPE_AUTO }
};

struct IPAddress {
  uint8_t octets[4] = { 0, 0, 0, 0 };
  uint8_t operator[](int i) const { return octets[i & 3]; }
};

class SimESP8266WiFi {
public:
  void persistent(bool) {}
  void setAutoConnect(bool) {}
  void forceSleepBegin() { g_sim8266SleepBegin++; }
  void forceSleepWake() { g_sim8266WakeCalls++; }
  void mode(int m) { if (m == WIFI_STA) g_sim8266WakeCalls++; }
  void setOutputPower(float dbm) { if (dbm > g_sim8266MaxPower) g_sim8266MaxPower = dbm; }
  void disconnect(bool = false) {}
  void begin(const char*, const char* = nullptr) {}
  int status() const { return WL_DISCONNECTED; }
  int RSSI() const { return -50; }
  IPAddress localIP() const { return IPAddress(); }
  int8_t scanNetworks(bool = true, bool = true) {
    g_sim8266ScanStarts++;
    g_sim8266Scanning = true;
    g_sim8266ScanDoneMs = g_simNowMs + 350U;
    return WIFI_SCAN_RUNNING;
  }
  int scanComplete() {
    if (!g_sim8266Scanning) return WIFI_SCAN_FAILED;
    if ((int32_t)(g_simNowMs - g_sim8266ScanDoneMs) < 0) return WIFI_SCAN_RUNNING;
    return 3;
  }
  void scanDelete() { g_sim8266Scanning = false; }
  // Intentionally return temporary String by value to trigger UAF detector if caller keeps c_str()
  String SSID(int i) const {
    return String((i >= 0 && i < 3) ? g_sim8266Aps[i].ssid : "");
  }
  int32_t channel(int i) const { return (i >= 0 && i < 3) ? g_sim8266Aps[i].ch : 1; }
  const uint8_t* BSSID(int i) const { return (i >= 0 && i < 3) ? g_sim8266Aps[i].bssid : g_sim8266Aps[0].bssid; }
  int32_t RSSI(int i) const { return (i >= 0 && i < 3) ? g_sim8266Aps[i].rssi : -90; }
  uint8_t encryptionType(int i) const { return (i >= 0 && i < 3) ? g_sim8266Aps[i].auth : (uint8_t)ENC_TYPE_NONE; }
};

static SimESP8266WiFi WiFi;
`,
    'esp_wifi.h': `#pragma once\nstatic inline int esp_wifi_scan_stop() { return 0; }\n`,
    'WiFiUdp.h': `
#pragma once
#include <stddef.h>
#include <stdint.h>
struct WiFiClient {
  void setConnectionTimeout(uint32_t) {}
  void setNoDelay(bool) {}
  void setTimeout(uint32_t) {}
  bool connect(const char*, uint16_t) { return false; }
  bool connected() const { return false; }
  int available() const { return 0; }
  int read() { return -1; }
  int read(uint8_t*, size_t) { return -1; }
  size_t write(const uint8_t*, size_t) { return 0; }
  int fd() const { return -1; }
  void stop() {}
};
struct WiFiUDP {
  bool begin(uint16_t) { return true; }
  bool beginPacket(const char*, uint16_t) { return false; }
  size_t write(const uint8_t*, size_t) { return 0; }
  int endPacket() { return 0; }
  int parsePacket() { return 0; }
  int read(uint8_t*, size_t) { return 0; }
  void stop() {}
};
`,
    'lwip/sockets.h': `#pragma once\n#ifndef SHUT_WR\n#define SHUT_WR 1\n#endif\nstatic inline int shutdown(int, int) { return 0; }\n`,
    'freertos/FreeRTOS.h': `
#pragma once
#include <stdint.h>
#define pdTRUE 1
#define pdFALSE 0
typedef long BaseType_t;
typedef void* QueueHandle_t;
`,
    'freertos/queue.h': `
#pragma once
#include "FreeRTOS.h"
#include <stdlib.h>
#include <string.h>

struct SimQueue {
  size_t cap;
  size_t itemSize;
  size_t count;
  size_t head;
  size_t tail;
  uint8_t* data;
};

static inline QueueHandle_t xQueueCreate(size_t len, size_t itemSize) {
  SimQueue* q = (SimQueue*)malloc(sizeof(SimQueue));
  q->cap = len > 0 ? len : 1;
  q->itemSize = itemSize > 0 ? itemSize : 1;
  q->count = 0;
  q->head = 0;
  q->tail = 0;
  q->data = (uint8_t*)calloc(q->cap, q->itemSize);
  return q;
}
static inline void xQueueReset(QueueHandle_t h) {
  if (!h) return;
  SimQueue* q = (SimQueue*)h;
  q->count = 0; q->head = 0; q->tail = 0;
}
static inline BaseType_t xQueueSend(QueueHandle_t h, const void* item, uint32_t) {
  if (!h || !item) return pdFALSE;
  SimQueue* q = (SimQueue*)h;
  if (q->count >= q->cap) return pdFALSE;
  memcpy(q->data + (q->tail * q->itemSize), item, q->itemSize);
  q->tail = (q->tail + 1U) % q->cap;
  q->count++;
  return pdTRUE;
}
static inline BaseType_t xQueueReceive(QueueHandle_t h, void* out, uint32_t) {
  if (!h || !out) return pdFALSE;
  SimQueue* q = (SimQueue*)h;
  if (q->count == 0) return pdFALSE;
  memcpy(out, q->data + (q->head * q->itemSize), q->itemSize);
  q->head = (q->head + 1U) % q->cap;
  q->count--;
  return pdTRUE;
}
`,
    'BLE2902.h': `#pragma once\nclass BLEDescriptor {}; class BLE2902 : public BLEDescriptor {};\n`,
    'BLEUtils.h': `#pragma once\n`,
    'BLEAdvertisedDevice.h': `
#pragma once
#include "Arduino.h"

enum { BLE_ADDR_TYPE_PUBLIC = 0, BLE_ADDR_TYPE_RANDOM = 1 };

struct BLEAddress {
  String s;
  String toString() const { return s; }
};
struct BLEUUID {
  String s;
  BLEUUID() = default;
  BLEUUID(const char* u) : s(u) {}
  String toString() const { return s; }
};
struct BLEAdvertisedDevice {
  BLEAddress addr;
  int addrType = BLE_ADDR_TYPE_PUBLIC;
  String name;
  int rssi = -60;
  bool hasTx = false;
  int txPwr = 0;
  bool hasSvc = false;
  BLEUUID svcUuid;
  bool hasMfg = false;
  String mfgData;

  BLEAddress getAddress() const { return addr; }
  int getAddressType() const { return addrType; }
  bool haveName() const { return name.length() > 0; }
  String getName() const { return name; }
  int getRSSI() const { return rssi; }
  bool haveTXPower() const { return hasTx; }
  int getTXPower() const { return txPwr; }
  bool haveServiceUUID() const { return hasSvc; }
  BLEUUID getServiceUUID() const { return svcUuid; }
  bool haveManufacturerData() const { return hasMfg; }
  String getManufacturerData() const { return mfgData; }
  const uint8_t* getManufacturerData(size_t* outLen) const {
    if (outLen) *outLen = mfgData.length();
    return reinterpret_cast<const uint8_t*>(mfgData.c_str());
  }
};
class BLEAdvertisedDeviceCallbacks {
public:
  virtual ~BLEAdvertisedDeviceCallbacks() = default;
  virtual void onResult(BLEAdvertisedDevice) = 0;
};
`,
    'BLEScan.h': `
#pragma once
#include "BLEAdvertisedDevice.h"

static int g_simBleBegun = 0;
static bool g_simBleScanning = false;
static uint32_t g_simBleEndMs = 0;
static bool g_simBleDispatched = false;
static BLEAdvertisedDeviceCallbacks* g_simBleCb = nullptr;
static void (*g_simBleDoneCb)(struct BLEScanResults) = nullptr;

struct BLEScanResults {};

class BLEScan {
public:
  void setActiveScan(bool) {}
  void setAdvertisedDeviceCallbacks(BLEAdvertisedDeviceCallbacks* cb, bool = false) { g_simBleCb = cb; }
  void setInterval(uint16_t) {}
  void setWindow(uint16_t) {}
  bool start(uint32_t durSec, void (*doneCb)(BLEScanResults), bool = false) {
    g_simBleBegun++;
    g_simBleScanning = true;
    g_simBleDispatched = false;
    g_simBleDoneCb = doneCb;
    g_simBleEndMs = g_simNowMs + durSec * 1000U;
    if (g_simScanLogLen < 32U) {
      g_simScanStartLog[g_simScanLogLen] = g_simNowMs;
      g_simScanEndLog[g_simScanLogLen] = 0;
      g_simScanLogLen++;
    }
    return true;
  }
  void stop() {
    if (g_simBleScanning && g_simScanLogLen > 0U && g_simScanEndLog[g_simScanLogLen - 1U] == 0U) {
      g_simScanEndLog[g_simScanLogLen - 1U] = g_simNowMs;
    }
    g_simBleScanning = false;
  }
  void clearResults() {}
};

static inline void simStepBle() {
  if (!g_simBleScanning) return;
  if (!g_simBleDispatched && g_simBleCb) {
    g_simBleDispatched = true;
    BLEAdvertisedDevice d1;
    d1.addr = BLEAddress{String("AA:BB:CC:DD:EE:01")};
    d1.addrType = BLE_ADDR_TYPE_RANDOM;
    d1.name = String("OS_BLE_Beacon");
    d1.rssi = -52;
    d1.hasTx = true;
    d1.txPwr = 4;
    d1.hasSvc = true;
    d1.svcUuid = BLEUUID("FE9F");
    d1.hasMfg = true;
    d1.mfgData = String("\\x4C\\x00");
    g_simBleCb->onResult(d1);
  }
  if ((int32_t)(g_simNowMs - g_simBleEndMs) >= 0) {
    g_simBleScanning = false;
    if (g_simScanLogLen > 0U && g_simScanEndLog[g_simScanLogLen - 1U] == 0U) {
      g_simScanEndLog[g_simScanLogLen - 1U] = g_simNowMs;
    }
    if (g_simBleDoneCb) g_simBleDoneCb(BLEScanResults{});
  }
}
`,
    'BLEServer.h': `
#pragma once
#include "Arduino.h"
#include "BLE2902.h"

struct esp_ble_gatts_cb_param_t { struct { uint16_t mtu; } mtu; };

class BLEServer;
class BLECharacteristic;
class BLEServerCallbacks {
public:
  virtual ~BLEServerCallbacks() = default;
  virtual void onConnect(BLEServer*) {}
  virtual void onDisconnect(BLEServer*) {}
};
class BLECharacteristicCallbacks {
public:
  virtual ~BLECharacteristicCallbacks() = default;
  virtual void onWrite(BLECharacteristic*) {}
};
class BLECharacteristic {
public:
  static constexpr uint32_t PROPERTY_NOTIFY = 1;
  static constexpr uint32_t PROPERTY_WRITE = 2;
  static constexpr uint32_t PROPERTY_WRITE_NR = 4;
  void setCallbacks(BLECharacteristicCallbacks*) {}
  void addDescriptor(BLEDescriptor*) {}
  void setValue(uint8_t*, size_t) {}
  void notify() {}
  const uint8_t* getData() const { return nullptr; }
  size_t getLength() const { return 0; }
};
class BLEService {
public:
  BLECharacteristic* createCharacteristic(const char*, uint32_t) { return &ch_; }
  void start() {}
private:
  BLECharacteristic ch_;
};
class BLEServer {
public:
  void setCallbacks(BLEServerCallbacks*) {}
  BLEService* createService(const char*) { return &svc_; }
  uint16_t getConnId() const { return 1; }
  uint16_t getPeerMTU(uint16_t) const { return 23; }
private:
  BLEService svc_;
};
class BLEAdvertising {
public:
  void addServiceUUID(const char*) {}
  void setScanResponse(bool) {}
  void setMinPreferred(uint16_t) {}
  void setMaxPreferred(uint16_t) {}
  void start() {}
};
`,
    'BLEDevice.h': `
#pragma once
#include "BLEScan.h"
#include "BLEServer.h"

enum { ESP_PWR_LVL_P3 = 5 };

class BLEDevice {
public:
  static void init(const char*) { g_simBleBegun++; }
  static void setMTU(uint16_t) {}
  static void setPower(int) {}
  static BLEScan* getScan() { static BLEScan s; return &s; }
  static BLEServer* createServer() { static BLEServer srv; return &srv; }
  static BLEAdvertising* getAdvertising() { static BLEAdvertising adv; return &adv; }
  static void startAdvertising() {}
};
`,
    'main.h': `
#pragma once
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#ifdef _WIN32
#include <io.h>
#include <fcntl.h>
#endif

typedef struct { int dummy; } DMA_HandleTypeDef;
typedef struct {
  uintptr_t Instance;
  DMA_HandleTypeDef* hdmarx;
} UART_HandleTypeDef;

#define USART2 ((uintptr_t)2U)
#define DMA_IT_HT 1U

extern uint32_t g_stm32Tick;
extern UART_HandleTypeDef huart2;
extern uint8_t* g_simStm32RxPtr;

static inline uint32_t HAL_GetTick(void) { return g_stm32Tick; }
static inline void HAL_UART_Transmit(UART_HandleTypeDef*, const uint8_t* p, uint16_t len, uint32_t) {
  if (p && len > 0) fwrite(p, 1, len, stdout);
}
static inline void HAL_UARTEx_ReceiveToIdle_DMA(UART_HandleTypeDef*, uint8_t* p, uint16_t) {
  g_simStm32RxPtr = p;
}
static inline void __HAL_DMA_DISABLE_IT(DMA_HandleTypeDef*, uint32_t) {}
static inline void __disable_irq(void) {}
static inline void __enable_irq(void) {}

void OpenSerial_AllInOne_Init(void);
void OpenSerial_AllInOne_Task(void);
void HAL_UARTEx_RxEventCallback(UART_HandleTypeDef* huart, uint16_t Size);
`,
  };

  for (const [rel, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(incDir, rel), body.trimStart(), 'utf8');
  }
}

const ESP32_SIM_MAIN = `
#include "sketch.ino"

int main() {
  setup();
  int wifiCold = g_simWifiBegun;
#if OS_HAS_BLE
  int bleCold = g_simBleBegun;
#else
  int bleCold = 0;
#endif

  // Phase 1: 0 -> 20,000 ms Telemetry sweep (captures 0..5 rad full crest & trough of 30..80 C)
  for (int i = 0; i < 1000; i++) {
    g_simNowMs += 20U;
    loop();
  }

  // Phase 2: Enter Wireless & RF mode -> verify lazy Wi-Fi/BLE init + cooldown + clamped rf_mode
  simPushRx("{\\"cmd\\":\\"tab_mode\\",\\"tab\\":\\"wireless\\"}\\n");
#if defined(CONFIG_IDF_TARGET_ESP32S2)
  simPushRx("{\\"cmd\\":\\"rf_mode\\",\\"mode\\":\\"ble\\"}\\n");
#elif defined(CONFIG_IDF_TARGET_ESP32H2)
  simPushRx("{\\"cmd\\":\\"rf_mode\\",\\"mode\\":\\"wifi\\"}\\n");
#else
  simPushRx("{\\"cmd\\":\\"rf_auto\\",\\"enabled\\":true,\\"interval_ms\\":1000}\\n");
#endif
  for (int i = 0; i < 220; i++) {
    g_simNowMs += 25U;
#if OS_HAS_BLE
    simStepBle();
#endif
    loop();
  }

  uint32_t minGap = 999999U;
  for (size_t i = 1; i < g_simScanLogLen; i++) {
    uint32_t prevEnd = g_simScanEndLog[i - 1U];
    if (prevEnd > 0U && g_simScanStartLog[i] >= prevEnd) {
      uint32_t gap = g_simScanStartLog[i] - prevEnd;
      if (gap < minGap) minGap = gap;
    }
  }
  if (minGap == 999999U) minGap = 0U;

  // Phase 3: Virtual Shield mode + button & sensor feedback
  simPushRx("{\\"cmd\\":\\"tab_mode\\",\\"tab\\":\\"shield\\"}\\n");
  simPushRx("{\\"vs_in\\":{\\"btn\\":0,\\"state\\":1}}\\n");
  simPushRx("{\\"vs_in\\":{\\"temp\\":37.2,\\"hum\\":48}}\\n");
  for (int i = 0; i < 10; i++) {
    g_simNowMs += 20U;
    loop();
  }

  // Phase 4: Framebuffer binary pixel mode (80x60)
  simPushRx("{\\"cmd\\":\\"tab_mode\\",\\"tab\\":\\"framebuffer\\"}\\n");
  for (int i = 0; i < 8; i++) {
    g_simNowMs += 25U;
    loop();
  }

#if OS_HAS_BLE
  int bleAfterRf = g_simBleBegun;
#else
  int bleAfterRf = 0;
#endif
  printf(
    "\\n{\\"_sim_probe\\":true,\\"wifi_begun_cold\\":%d,\\"ble_begun_cold\\":%d,\\"wifi_begun_rf\\":%d,\\"ble_begun_rf\\":%d,\\"low_inrush_mhz_seen\\":%d,\\"scan_starts\\":%zu,\\"min_inter_scan_gap_ms\\":%u}\\n",
    wifiCold, bleCold, g_simWifiBegun, bleAfterRf, g_simLowInrushSeen, g_simScanLogLen, (unsigned)minGap
  );
  fflush(stdout);
  return 0;
}
`;

const ESP8266_SIM_MAIN = `
#include "sketch.ino"

int main() {
  setup();
  int sleepCold = g_sim8266SleepBegin;
  int wakeCold = g_sim8266WakeCalls;

  for (int i = 0; i < 1000; i++) {
    g_simNowMs += 20U;
    loop();
  }

  simPushRx("{\\"cmd\\":\\"tab_mode\\",\\"tab\\":\\"wireless\\"}\\n");
  simPushRx("{\\"cmd\\":\\"rf_auto\\",\\"enabled\\":true,\\"interval_ms\\":1000}\\n");
  for (int i = 0; i < 180; i++) {
    g_simNowMs += 25U;
    loop();
  }

  simPushRx("{\\"cmd\\":\\"tab_mode\\",\\"tab\\":\\"shield\\"}\\n");
  simPushRx("{\\"vs_in\\":{\\"btn\\":1,\\"state\\":1}}\\n");
  for (int i = 0; i < 10; i++) {
    g_simNowMs += 20U;
    loop();
  }

  simPushRx("{\\"cmd\\":\\"tab_mode\\",\\"tab\\":\\"framebuffer\\"}\\n");
  for (int i = 0; i < 8; i++) {
    g_simNowMs += 25U;
    loop();
  }

  printf(
    "\\n{\\"_sim_probe\\":true,\\"sleep_begin_cold\\":%d,\\"wifi_begun_cold\\":%d,\\"wake_calls\\":%d,\\"wifi_max_tx_pwr_dbm\\":%.1f,\\"scan_starts\\":%d}\\n",
    sleepCold, wakeCold, g_sim8266WakeCalls, (double)g_sim8266MaxPower, g_sim8266ScanStarts
  );
  fflush(stdout);
  return 0;
}
`;

const AVR_SIM_MAIN = `
#include "sketch.ino"

int main() {
  setup();
  for (int i = 0; i < 25; i++) {
    g_simNowMs += 40U;
    loop();
  }
  simPushRx("{\\"cmd\\":\\"tab_mode\\",\\"tab\\":\\"shield\\"}\\n");
  simPushRx("{\\"vs_in\\":{\\"btn\\":0,\\"state\\":1}}\\n");
  for (int i = 0; i < 6; i++) {
    g_simNowMs += 30U;
    loop();
  }
  simPushRx("{\\"cmd\\":\\"tab_mode\\",\\"tab\\":\\"framebuffer\\"}\\n");
  for (int i = 0; i < 6; i++) {
    g_simNowMs += 20U;
    loop();
  }
  printf("\\n{\\"_sim_probe\\":true}\\n");
  fflush(stdout);
  return 0;
}
`;

const STM32_SIM_MAIN = `
#include "main.h"
#include <string.h>

DMA_HandleTypeDef g_dma = {0};
UART_HandleTypeDef huart2 = { USART2, &g_dma };
uint32_t g_stm32Tick = 0;
uint8_t* g_simStm32RxPtr = NULL;

static void injectDmaLine(const char* s) {
  uint16_t len = (uint16_t)strlen(s);
  if (g_simStm32RxPtr) memcpy(g_simStm32RxPtr, s, len);
  HAL_UARTEx_RxEventCallback(&huart2, len);
  OpenSerial_AllInOne_Task();
}

int main(void) {
#ifdef _WIN32
  _setmode(_fileno(stdout), _O_BINARY);
#endif
  OpenSerial_AllInOne_Init();

  // Set Signal amplitude = 2.2 V @ 5 Hz -> trough hits 1.65 - 2.2 = -0.550 V cleanly inside (-1.0, 0.0)
  injectDmaLine("{\\"freq_hz\\":5.0,\\"amp\\":2.2}\\n");
  for (int i = 0; i < 30; i++) {
    g_stm32Tick += 20U;
    OpenSerial_AllInOne_Task();
  }

  injectDmaLine("{\\"cmd\\":\\"tab_mode\\",\\"tab\\":\\"shield\\"}\\n");
  injectDmaLine("{\\"vs_in\\":{\\"temp\\":-0.4}}\\n");
  for (int i = 0; i < 5; i++) {
    g_stm32Tick += 25U;
    OpenSerial_AllInOne_Task();
  }

  injectDmaLine("{\\"cmd\\":\\"tab_mode\\",\\"tab\\":\\"framebuffer\\"}\\n");
  for (int i = 0; i < 5; i++) {
    g_stm32Tick += 25U;
    OpenSerial_AllInOne_Task();
  }

  printf("\\n{\\"_sim_probe\\":true}\\n");
  fflush(stdout);
  return 0;
}
`;

function buildMicroPythonRunnerScript(fwFileName: string, enableWifi: boolean): string {
  return `
import json, os, sys, types

if sys.platform == "win32":
    import msvcrt
    msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)

sim_ticks = 0
cold_wifi_active_events = 0
rf_wifi_active_events = 0
wifi_enabled_phase = False

class SimExit(BaseException):
    pass

rx_schedule = {}
def schedule_rx(step_idx, line):
    rx_schedule.setdefault(step_idx, []).append(line)

schedule_rx(20, json.dumps({"cmd": "rf_status"}) + "\\n")
schedule_rx(22, json.dumps({"cmd": "tab_mode", "tab": "wireless"}) + "\\n")
schedule_rx(24, json.dumps({"cmd": "rf_auto", "enabled": True, "interval_ms": 1000}) + "\\n")
schedule_rx(35, json.dumps({"cmd": "tab_mode", "tab": "shield"}) + "\\n")
schedule_rx(36, json.dumps({"vs_in": {"btn": 0, "state": 1}}) + "\\n")
schedule_rx(42, json.dumps({"cmd": "tab_mode", "tab": "framebuffer"}) + "\\n")

pending_lines = []
class FakeStdin:
    def readline(self):
        return pending_lines.pop(0) if pending_lines else ""

class FakePollObj:
    def register(self, *_args): pass
    def poll(self, _timeout=0):
        return [(sys.stdin, 1)] if pending_lines else []

fake_select = types.ModuleType("select")
fake_select.POLLIN = 1
fake_select.poll = lambda: FakePollObj()

loop_iters = 0
def fake_ticks_ms():
    global loop_iters
    return loop_iters * 25

def fake_ticks_us():
    return fake_ticks_ms() * 1000

def fake_ticks_diff(a, b):
    return a - b

def fake_sleep_ms(_ms):
    global loop_iters, wifi_enabled_phase
    loop_iters += 1
    if loop_iters >= 22:
        wifi_enabled_phase = True
    for line in rx_schedule.get(loop_iters, []):
        pending_lines.append(line)
    if loop_iters > 55:
        raise SimExit()

fake_time = types.ModuleType("time")
fake_time.ticks_ms = fake_ticks_ms
fake_time.ticks_us = fake_ticks_us
fake_time.ticks_diff = fake_ticks_diff
fake_time.sleep_ms = fake_sleep_ms

fake_network = types.ModuleType("network")
if ${enableWifi ? 'True' : 'False'}:
    class FakeWlan:
        def __init__(self, _if):
            self._is_active = False
        def active(self, v=None):
            global cold_wifi_active_events, rf_wifi_active_events
            if v is not None:
                self._is_active = bool(v)
                if self._is_active:
                    if wifi_enabled_phase:
                        rf_wifi_active_events += 1
                    else:
                        cold_wifi_active_events += 1
            return self._is_active
        def scan(self):
            return [
                (b"OpenSerial_MP_AP", b"\\xaa\\xbb\\xcc\\xdd\\xee\\x01", 6, -42, 3, False),
                (b"", b"\\xaa\\xbb\\xcc\\xdd\\xee\\x02", 1, -70, 0, True),
            ]
        def config(self, *_args):
            return ""
        def status(self, *_args):
            return -58
        def isconnected(self):
            return False
    fake_network.STA_IF = 0
    fake_network.WLAN = lambda if_id: FakeWlan(if_id)

sys.modules["select"] = fake_select
sys.modules["time"] = fake_time
sys.modules["network"] = fake_network
sys.stdin = FakeStdin()

try:
    with open(${JSON.stringify(fwFileName)}, "r", encoding="utf-8") as fh:
        exec(compile(fh.read(), ${JSON.stringify(fwFileName)}, "exec"), {"__name__": "__main__"})
except SimExit:
    pass

sys.stdout.write("\\n" + json.dumps({
    "_sim_probe": True,
    "wifi_begun_cold": cold_wifi_active_events,
    "wifi_begun_rf": rf_wifi_active_events,
}) + "\\n")
sys.stdout.flush()
`;
}

describe('v3.8.3 Domain Units: RF Cadence Sweet Spot, Capability UI & 80x60 Framebuffer Preset', () => {
  it('sets 1500ms default and 1000ms floor in buildRfAutoCommand', () => {
    assert.equal(DEFAULT_RF_AUTO_INTERVAL_MS, 1500);
    assert.deepEqual(buildRfAutoCommand(true), { cmd: 'rf_auto', enabled: true, interval_ms: 1500 });
    assert.deepEqual(buildRfAutoCommand(true, 100), { cmd: 'rf_auto', enabled: true, interval_ms: 1000 });
    assert.deepEqual(buildRfAutoCommand(false, 999_999), { cmd: 'rf_auto', enabled: false, interval_ms: 60_000 });
  });

  it('derives accurate Wireless UI capabilities and coerces unsupported RF view modes', () => {
    const esp8266: StudioDeviceState = {
      proto: 1,
      board: 'ESP8266',
      caps: ['telemetry', 'rf_wifi', 'shield', 'framebuffer'],
      mode: 'wireless',
      version: '3.8.3',
      detectedAt: 1,
    };
    const caps8266 = getWirelessUiCapabilities(esp8266);
    assert.deepEqual(
      {
        hasWifi: caps8266.hasWifi,
        hasBle: caps8266.hasBle,
        supportsCoex: caps8266.supportsCoex,
        supportsRfBench: caps8266.supportsRfBench,
        target: caps8266.recommendedFirmwarePlatform,
      },
      {
        hasWifi: true,
        hasBle: false,
        supportsCoex: false,
        supportsRfBench: true,
        target: 'esp8266_all',
      },
    );
    assert.equal(resolvePreferredRfViewMode('coex', esp8266), 'wifi');
    assert.equal(resolvePreferredRfViewMode('ble', esp8266), 'wifi');
    assert.equal(resolvePreferredRfViewMode('bench', esp8266), 'bench');

    const esp32s2: StudioDeviceState = { ...esp8266, board: 'ESP32-S2', caps: ['telemetry', 'rf_wifi', 'shield'] };
    const capsS2 = getWirelessUiCapabilities(esp32s2);
    assert.equal(capsS2.hasBle, false);
    assert.equal(capsS2.recommendedFirmwarePlatform, 'esp32_all');
    assert.equal(resolvePreferredRfViewMode('ble', esp32s2), 'wifi');

    const esp32h2: StudioDeviceState = { ...esp8266, board: 'ESP32-H2', caps: ['telemetry', 'rf_ble', 'shield'] };
    const capsH2 = getWirelessUiCapabilities(esp32h2);
    assert.equal(capsH2.hasWifi, false);
    assert.equal(capsH2.hasBle, true);
    assert.equal(capsH2.recommendedFirmwarePlatform, 'esp32_all');
    assert.equal(resolvePreferredRfViewMode('wifi', esp32h2), 'ble');
    assert.equal(resolvePreferredRfViewMode('coex', esp32h2), 'ble');

    const esp32s3: StudioDeviceState = { ...esp8266, board: 'ESP32-S3', caps: ['telemetry', 'rf_wifi', 'rf_ble', 'shield'] };
    const capsS3 = getWirelessUiCapabilities(esp32s3);
    assert.equal(capsS3.supportsCoex, true);
    assert.equal(resolvePreferredRfViewMode('coex', esp32s3), 'coex');

    const disconnectedCaps = getWirelessUiCapabilities(null);
    assert.equal(disconnectedCaps.supportsCoex, true);
    assert.equal(disconnectedCaps.recommendedFirmwarePlatform, 'esp32_rf');
  });

  it('auto-selects 80x60 framebuffer preset without clobbering manual user selection', () => {
    framebufferStore.resetStudioResolutionAuto();
    try {
      framebufferStore.setResolution(RESOLUTION_PRESETS[0], false);
      framebufferStore.ingestPixels([{ x: 10, y: 5, r: 255, g: 0, b: 0, coreId: 0 }]);

      assert.equal(framebufferStore.applyStudioResolutionPreset(RESOLUTION_PRESETS[1]), true); // 80x60
      assert.equal(framebufferStore.state.resolution.width, 80);
      assert.equal(framebufferStore.state.resolution.height, 60);
      const rekeyed = framebufferStore.state.pixelsMap.get(5 * 80 + 10);
      assert.ok(rekeyed && rekeyed.r === 255);

      framebufferStore.setResolution(RESOLUTION_PRESETS[2]); // manual 320x240
      assert.equal(framebufferStore.applyStudioResolutionPreset(RESOLUTION_PRESETS[1]), false);
      assert.equal(framebufferStore.state.resolution.width, 320);

      framebufferStore.resetStudioResolutionAuto();
      assert.equal(framebufferStore.applyStudioResolutionPreset(RESOLUTION_PRESETS[1]), true);
      assert.equal(framebufferStore.state.resolution.width, 80);
    } finally {
      framebufferStore.resetStudioResolutionAuto();
      framebufferStore.setResolution(RESOLUTION_PRESETS[0], false);
    }
  });

  it('infers Celsius unit cleanly for Temp_C telemetry widgets', () => {
    const frame = parseSerialPayloadDetailed(
      '{"t_us":1000,"Signal_V":1.25,"Heap_KB":120.5,"Temp_C":38.5,"RSSI_dBm":-45}',
      1000,
    );
    assert.ok(frame);
    const widgets = extractWidgetsFromBatch([frame], new Map());
    assert.equal(widgets.get('Temp_C')?.unit, '°C');
  });

  it('never generates fake 55+25*sin Temp_C waveforms in ESP32 or ESP8266 firmware', () => {
    const esp32Code = generateEsp32AllInOneCode();
    const esp8266Code = generateEsp8266AllInOneCode();
    assert.equal(esp32Code.includes('55.0f + 25.0f * sinf'), false, 'ESP32 must not fake Temp_C');
    assert.equal(esp8266Code.includes('55.0f + 25.0f * sinf'), false, 'ESP8266 must not fake Temp_C');
    assert.equal(esp8266Code.includes('Temp_C'), false, 'ESP8266 must omit Temp_C completely');
  });

  it('classifies Web Serial Framing/Parity/Overrun/Break errors as recoverable and recovers RX stream automatically', async () => {
    assert.equal(isRecoverableSerialReadError(new Error('Framing error')), true);
    assert.equal(
      isRecoverableSerialReadError(Object.assign(new Error('Framing error'), { name: 'FramingError' })),
      true,
    );
    assert.equal(isRecoverableSerialReadError(Object.assign(new Error('Buffer overrun'), { name: 'BufferOverrunError' })), true);
    assert.equal(isRecoverableSerialReadError(new Error('Break received')), true);
    assert.equal(isRecoverableSerialReadError(new Error('Parity error')), true);
    assert.equal(
      isRecoverableSerialReadError(Object.assign(new Error('The device has been lost.'), { name: 'NetworkError' })),
      false,
    );
    assert.equal(isRecoverableSerialReadError(Object.assign(new Error('Aborted'), { name: 'AbortError' })), false);

    // Simulate ESP8266 boot 74880-baud Framing error -> fresh ReadableStream -> CH343 spliced partial line -> clean JSON
    const enc = new TextEncoder();
    let keepReading = true;
    let streamIndex = 0;
    const deliveredFrames: string[] = [];
    const surfacedErrors: Array<string | null> = [];
    let deviceLostCalled = false;

    const createReadable = (idx: number): ReadableStream<Uint8Array> => {
      let step = 0;
      const stream = {
        locked: false,
        getReader() {
          stream.locked = true;
          return {
            async read() {
              step++;
              if (idx === 0 && step === 1) {
                throw Object.assign(new Error('Framing error'), { name: 'FramingError' });
              }
              if (idx === 1 && step === 1) {
                // First chunk after recovery starts with a torn CH343 fragment T_SSI_DBM followed by real telemetry
                return {
                  value: enc.encode('48,"T_SSI_DBM":0}\n{"t_us":200,"Signal_V":1.65}\n'),
                  done: false,
                };
              }
              keepReading = false;
              return { value: undefined, done: true };
            },
            releaseLock() {
              streamIndex += 1;
            },
            async cancel() {
              keepReading = false;
            },
          } as unknown as ReadableStreamDefaultReader<Uint8Array>;
        },
      };
      return stream as unknown as ReadableStream<Uint8Array>;
    };

    const fakePort = {
      get readable() {
        return createReadable(streamIndex);
      },
    };

    await runUsbSerialReadLoop({
      port: fakePort,
      shouldContinue: () => keepReading,
      stopReading: () => {
        keepReading = false;
      },
      onReaderChanged: () => {},
      onData: (frame) => deliveredFrames.push(frame),
      onRecoverableRetryDelay: async () => {},
      onTransientError: (msg) => surfacedErrors.push(msg),
      onFatalError: (msg) => surfacedErrors.push(msg),
      onDeviceLost: () => {
        deviceLostCalled = true;
      },
    });

    assert.equal(deviceLostCalled, false);
    assert.deepEqual(deliveredFrames, ['{"t_us":200,"Signal_V":1.65}']);
    assert.equal(surfacedErrors.filter(Boolean).length, 0);
  });

  it('drops connect/recovery partial fragments before first newline to prevent phantom T_SSI_DBM widgets', () => {
    const first = syncSerialFrameStream('48,"T_SSI_DBM":0}', true);
    assert.equal(first.synchronized, false);
    assert.deepEqual(first.frames, []);

    const second = syncSerialFrameStream(
      `${first.remainder}\n{"t_us":100,"Signal_V":2.1,"Heap_KB":126.7}\n{"t_us":120`,
      true,
    );
    assert.equal(second.synchronized, true);
    assert.deepEqual(second.frames, ['{"t_us":100,"Signal_V":2.1,"Heap_KB":126.7}']);
    assert.equal(second.remainder, '{"t_us":120');

    const widgets = extractWidgetsFromBatch(
      second.frames.map((line) => parseSerialPayloadDetailed(line, 1000)!).filter(Boolean),
      new Map(),
    );
    assert.equal(widgets.has('T_SSI_DBM'), false);
    assert.equal(widgets.has('Signal_V'), true);
  });

  it('triggers automatic live runtime reset when switching COM ports, bridge ports, or MCU boards', () => {
    assert.equal(
      resolveSessionResetAction({
        prevSessionId: null,
        nextSessionId: 1,
        prevBridgePort: null,
        nextBridgePort: null,
        status: 'connected',
      }),
      false,
    );
    assert.equal(
      resolveSessionResetAction({
        prevSessionId: 1,
        nextSessionId: 1,
        prevBridgePort: 'COM7',
        nextBridgePort: 'COM7',
        status: 'disconnected',
      }),
      false,
    );
    assert.equal(
      resolveSessionResetAction({
        prevSessionId: 1,
        nextSessionId: 2,
        prevBridgePort: null,
        nextBridgePort: null,
        status: 'connected',
      }),
      true,
    );
    assert.equal(
      resolveSessionResetAction({
        prevSessionId: 2,
        nextSessionId: 2,
        prevBridgePort: 'COM7',
        nextBridgePort: 'COM8',
        status: 'connected',
      }),
      true,
    );
    assert.equal(hasStudioBoardChanged(null, 'ESP32-S3'), false);
    assert.equal(hasStudioBoardChanged('ESP32-S3', 'ESP32-S3'), false);
    assert.equal(hasStudioBoardChanged('ESP32-S3', 'ESP8266'), true);
  });
});

describe('v3.8.3 11-MCU Firmware-in-the-Loop (FIL) Simulator', { timeout: 60_000 }, () => {
  it('compiles and executes 11 real firmware targets (6x ESP32 + ESP8266 + AVR + STM32 + 2x MicroPython) against live parsers', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openserial-fil-383-'));
    try {
      const incDir = path.join(tmpDir, 'inc');
      writeFilHeaders(incDir);

      // Write generated firmware artifacts once cleanly
      const esp32Dir = path.join(tmpDir, 'esp32');
      const esp8266Dir = path.join(tmpDir, 'esp8266');
      const avrDir = path.join(tmpDir, 'avr');
      const stm32Dir = path.join(tmpDir, 'stm32');
      const mpDir = path.join(tmpDir, 'mpy');
      for (const d of [esp32Dir, esp8266Dir, avrDir, stm32Dir, mpDir]) {
        fs.mkdirSync(d, { recursive: true });
      }

      fs.writeFileSync(path.join(esp32Dir, 'sketch.ino'), generateEsp32AllInOneCode(), 'utf8');
      fs.writeFileSync(path.join(esp32Dir, 'sim_main.cpp'), ESP32_SIM_MAIN, 'utf8');

      fs.writeFileSync(path.join(esp8266Dir, 'sketch.ino'), generateEsp8266AllInOneCode(), 'utf8');
      fs.writeFileSync(path.join(esp8266Dir, 'sim_main.cpp'), ESP8266_SIM_MAIN, 'utf8');

      fs.writeFileSync(path.join(avrDir, 'sketch.ino'), generateArduinoAvrAllInOneCode(), 'utf8');
      fs.writeFileSync(path.join(avrDir, 'sim_main.cpp'), AVR_SIM_MAIN, 'utf8');

      const stm32FwCode = generateStm32AllInOneCode();
      fs.writeFileSync(path.join(stm32Dir, 'stm32_fw.c'), stm32FwCode, 'utf8');
      fs.writeFileSync(path.join(stm32Dir, 'sim_main.c'), STM32_SIM_MAIN, 'utf8');

      const mpFwPath = path.join(mpDir, 'all_in_one.py');
      fs.writeFileSync(mpFwPath, generateMicroPythonAllInOneCode(), 'utf8');
      const mpWifiRunner = path.join(mpDir, 'run_wifi.py');
      const mpMcuRunner = path.join(mpDir, 'run_mcu.py');
      fs.writeFileSync(mpWifiRunner, buildMicroPythonRunnerScript(mpFwPath, true), 'utf8');
      fs.writeFileSync(mpMcuRunner, buildMicroPythonRunnerScript(mpFwPath, false), 'utf8');

      const esp32Targets = [
        { id: 'ESP32', defines: ['-DCONFIG_IDF_TARGET_ESP32=1', '-DSOC_WIFI_SUPPORTED=1', '-DSOC_BLE_SUPPORTED=1'], hasWifi: true, hasBle: true, hasTempSensor: false },
        { id: 'ESP32-S3', defines: ['-DCONFIG_IDF_TARGET_ESP32S3=1', '-DSOC_WIFI_SUPPORTED=1', '-DSOC_BLE_SUPPORTED=1'], hasWifi: true, hasBle: true, hasTempSensor: true },
        { id: 'ESP32-C3', defines: ['-DCONFIG_IDF_TARGET_ESP32C3=1', '-DSOC_WIFI_SUPPORTED=1', '-DSOC_BLE_SUPPORTED=1'], hasWifi: true, hasBle: true, hasTempSensor: true },
        { id: 'ESP32-C6', defines: ['-DCONFIG_IDF_TARGET_ESP32C6=1', '-DSOC_WIFI_SUPPORTED=1', '-DSOC_BLE_SUPPORTED=1'], hasWifi: true, hasBle: true, hasTempSensor: true },
        { id: 'ESP32-S2', defines: ['-DCONFIG_IDF_TARGET_ESP32S2=1', '-DSOC_WIFI_SUPPORTED=1', '-DSOC_BLE_SUPPORTED=0'], hasWifi: true, hasBle: false, hasTempSensor: true },
        { id: 'ESP32-H2', defines: ['-DCONFIG_IDF_TARGET_ESP32H2=1', '-DSOC_WIFI_SUPPORTED=0', '-DSOC_BLE_SUPPORTED=1'], hasWifi: false, hasBle: true, hasTempSensor: true },
      ];

      const exeExt = process.platform === 'win32' ? '.exe' : '';
      const compileTasks: Promise<void>[] = [];

      const esp32Exes = new Map<string, string>();
      for (const t of esp32Targets) {
        const outExe = path.join(esp32Dir, `sim_${t.id}${exeExt}`);
        esp32Exes.set(t.id, outExe);
        compileTasks.push(
          execFileAsync(GXX_BIN, [
            '-std=gnu++17',
            '-O0',
            '-Wall',
            '-Wextra',
            '-Werror',
            `-I${incDir}`,
            `-I${esp32Dir}`,
            ...t.defines,
            path.join(esp32Dir, 'sim_main.cpp'),
            '-o',
            outExe,
            '-lm',
          ]).then(() => undefined),
        );
      }

      const esp8266Exe = path.join(esp8266Dir, `sim_esp8266${exeExt}`);
      compileTasks.push(
        execFileAsync(GXX_BIN, [
          '-std=gnu++17', '-O0', '-Wall', '-Wextra', '-Werror',
          `-I${incDir}`, `-I${esp8266Dir}`,
          path.join(esp8266Dir, 'sim_main.cpp'), '-o', esp8266Exe, '-lm',
        ]).then(() => undefined),
      );

      const avrExe = path.join(avrDir, `sim_avr${exeExt}`);
      compileTasks.push(
        execFileAsync(GXX_BIN, [
          '-std=gnu++17', '-O0', '-Wall', '-Wextra', '-Werror',
          `-I${incDir}`, `-I${avrDir}`,
          path.join(avrDir, 'sim_main.cpp'), '-o', avrExe, '-lm',
        ]).then(() => undefined),
      );

      const stm32Exe = path.join(stm32Dir, `sim_stm32${exeExt}`);
      compileTasks.push(
        execFileAsync(GCC_BIN, [
          '-std=c11', '-O0', '-Wall', '-Wextra', '-Werror',
          `-I${incDir}`, `-I${stm32Dir}`,
          path.join(stm32Dir, 'stm32_fw.c'), path.join(stm32Dir, 'sim_main.c'), '-o', stm32Exe, '-lm',
        ]).then(() => undefined),
      );

      const compileSettled = await Promise.allSettled(compileTasks);
      const compileErrors = compileSettled
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map((r) => {
          const err = r.reason as { stderr?: string | Buffer; message?: string };
          return String(err.stderr || err.message || r.reason);
        });
      assert.deepEqual(compileErrors, [], `Firmware FIL compilation errors:\n${compileErrors.join('\n---\n')}`);

      // Run all 11 FIL simulations in parallel
      const simJobs = [
        ...esp32Targets.map(async (t) => {
          const { stdout } = await execFileAsync(esp32Exes.get(t.id)!, [], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
          return { kind: 'esp32' as const, target: t, parsed: parseRawFirmwareStream(stdout) };
        }),
        execFileAsync(esp8266Exe, [], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 }).then(({ stdout }) => ({
          kind: 'esp8266' as const,
          parsed: parseRawFirmwareStream(stdout),
        })),
        execFileAsync(avrExe, [], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 }).then(({ stdout }) => ({
          kind: 'avr' as const,
          parsed: parseRawFirmwareStream(stdout),
        })),
        execFileAsync(stm32Exe, [], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 }).then(({ stdout }) => ({
          kind: 'stm32' as const,
          parsed: parseRawFirmwareStream(stdout),
        })),
        execFileAsync(UV_BIN, ['run', '--python', '3.12', 'python', mpWifiRunner], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 }).then(({ stdout }) => ({
          kind: 'mp_wifi' as const,
          parsed: parseRawFirmwareStream(stdout),
        })),
        execFileAsync(UV_BIN, ['run', '--python', '3.12', 'python', mpMcuRunner], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 }).then(({ stdout }) => ({
          kind: 'mp_mcu' as const,
          parsed: parseRawFirmwareStream(stdout),
        })),
      ];
      type SimRunResult = Awaited<(typeof simJobs)[number]>;
      const simSettled = await Promise.allSettled(simJobs);
      const simErrors = simSettled
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map((r) => {
          const err = r.reason as { stderr?: string | Buffer; message?: string };
          return String(err.stderr || err.message || r.reason);
        });
      assert.deepEqual(simErrors, [], `Firmware FIL execution errors:\n${simErrors.join('\n---\n')}`);
      const simRuns = simSettled
        .filter((r): r is PromiseFulfilledResult<SimRunResult> => r.status === 'fulfilled')
        .map((r) => r.value);

      for (const run of simRuns) {
        assert.deepEqual(run.parsed.badJsonLines, [], `Malformed JSON lines on ${run.kind}`);
        assert.ok(run.parsed.announcements.length > 0, `Missing os_studio announcement on ${run.kind}`);
        assert.ok(run.parsed.telemetryFrames.length > 0, `Missing telemetry frames on ${run.kind}`);
        assert.ok(run.parsed.shieldEvents.length > 0, `Missing Virtual Shield output on ${run.kind}`);
        assert.ok(run.parsed.pixels.length > 0, `Missing Framebuffer 0xAA 0x55 packets on ${run.kind}`);
        for (const px of run.parsed.pixels) {
          assert.ok(px.x >= 0 && px.x < 80 && px.y >= 0 && px.y < 60, `Expected 80x60 pixel coordinate on ${run.kind}, got (${px.x},${px.y})`);
        }

        if (run.kind === 'esp32') {
          const { target, parsed } = run;
          const bootAnn = parsed.announcements[0]!;
          assert.equal(bootAnn.board, target.id);
          assert.equal(bootAnn.caps.includes('rf_wifi'), target.hasWifi, `${target.id} rf_wifi cap`);
          assert.equal(bootAnn.caps.includes('rf_ble'), target.hasBle, `${target.id} rf_ble cap`);
          assert.equal(parsed.probe?.wifi_begun_cold, 0, `${target.id} Zero-RF cold boot Wi-Fi`);
          assert.equal(parsed.probe?.ble_begun_cold, 0, `${target.id} Zero-RF cold boot BLE`);
          assert.ok((parsed.probe?.low_inrush_mhz_seen ?? 0) > 0, `${target.id} 80 MHz inrush guard`);

          if (target.hasTempSensor) {
            const temps = parsed.telemetryFrames.map((f) => Number(f.values.Temp_C));
            assert.ok(temps.every((v) => Number.isFinite(v) && v >= 38.0 && v <= 39.0), `${target.id} real temperatureRead() bounds`);
          } else {
            assert.ok(
              parsed.telemetryFrames.every((f) => f.values.Temp_C === undefined),
              `${target.id} sensorless target must omit Temp_C`,
            );
          }

          const rfState = applyRfBatch(createInitialRfDataState(), parsed.rfEvents, 1000);
          if (target.hasWifi) {
            assert.ok(Object.values(rfState.wifiAps).some((a) => a.ssid === 'OpenSerial_S3_Lab'), `${target.id} Wi-Fi AP decode`);
            assert.ok(Object.values(rfState.wifiAps).some((a) => a.ssid === 'Lab"Quote\\AP'), `${target.id} escaped JSON AP SSID`);
            assert.equal(rfState.wifiAps['10:20:30:40:50:02']?.ssid, '', `${target.id} hidden AP preserved with empty ssid`);
          }
          if (target.hasBle) {
            assert.ok(Object.values(rfState.bleDevices).some((b) => b.name === 'OS_BLE_Beacon'), `${target.id} BLE beacon decode`);
          }
          if (target.id === 'ESP32-S2') {
            const statuses = parsed.rfEvents.filter((e): e is Extract<RfEvent, { type: 'rf_status' }> => e.type === 'rf_status');
            assert.ok(statuses.every((s) => s.mode === 'wifi'), 'ESP32-S2 clamps BLE rf_mode request to wifi');
          }
          if (target.id === 'ESP32-H2') {
            const statuses = parsed.rfEvents.filter((e): e is Extract<RfEvent, { type: 'rf_status' }> => e.type === 'rf_status');
            assert.ok(statuses.every((s) => s.mode === 'ble'), 'ESP32-H2 clamps Wi-Fi rf_mode request to ble');
          }
          if (target.hasWifi && target.hasBle && (parsed.probe?.scan_starts ?? 0) >= 2) {
            assert.ok((parsed.probe?.min_inter_scan_gap_ms ?? 0) >= 350, `${target.id} RF inter-scan cooldown >= 350ms`);
          }
        } else if (run.kind === 'esp8266') {
          const { parsed } = run;
          assert.equal(parsed.announcements[0]?.board, 'ESP8266');
          assert.equal(parsed.announcements[0]?.caps.includes('rf_ble'), false);
          assert.ok((parsed.probe?.sleep_begin_cold ?? 0) >= 1, 'ESP8266 sleeps Wi-Fi at cold boot');
          assert.equal(parsed.probe?.wifi_begun_cold, 0, 'ESP8266 keeps Wi-Fi dormant before wireless tab');
          assert.ok((parsed.probe?.wake_calls ?? 0) >= 1, 'ESP8266 wakes Wi-Fi lazily');
          assert.ok((parsed.probe?.wifi_max_tx_pwr_dbm ?? 99) <= 14.1, 'ESP8266 RF power capped at 14 dBm');

          assert.ok(
            parsed.telemetryFrames.every((f) => f.values.Temp_C === undefined),
            'ESP8266 sensorless target must omit Temp_C',
          );

          const rfState = applyRfBatch(createInitialRfDataState(), parsed.rfEvents, 1000);
          assert.ok(
            Object.values(rfState.wifiAps).some((a) => a.ssid === 'OpenSerial_Lab_AP'),
            'ESP8266 SSID must not become <hidden> or UAF poison',
          );
          assert.ok(
            !parsed.rfRawLines.some((l) => l.includes('UAF_POISON')),
            'ESP8266 zero String UAF corruption',
          );
          assert.ok(Object.values(rfState.wifiAps).some((a) => a.ssid === 'Guest"Net'), 'ESP8266 escaped quote SSID');
          assert.ok(
            parsed.rfRawLines.some((l) => l.includes('"interval_ms":1000')),
            'ESP8266 accepts 1000ms rf_auto cadence',
          );
        } else if (run.kind === 'stm32') {
          const sigs = run.parsed.telemetryFrames.map((f) => Number(f.values.Signal_V));
          assert.ok(
            sigs.some((v) => v < 0 && v > -1.0),
            `STM32 HAL must preserve negative sign on -0.xxx fractional Signal_V, got [${sigs.join(', ')}]`,
          );
          assert.ok(
            run.parsed.shieldEvents.some((s) => s.seg7 === '-0.4'),
            'STM32 HAL os_format_tenths preserves negative sign on -0.4 C',
          );
        } else if (run.kind === 'mp_wifi') {
          assert.equal(run.parsed.probe?.wifi_begun_cold, 0, 'MicroPython Zero-RF cold boot before wireless tab');
          assert.ok((run.parsed.probe?.wifi_begun_rf ?? 0) >= 1, 'MicroPython lazy WLAN activation');
          assert.equal(run.parsed.announcements[0]?.caps.includes('rf_wifi'), true);
          assert.ok(
            run.parsed.rfRawLines.some((l) => l.includes('"rf": "rf_status"') && l.includes('"interval_ms": 2000')),
            'MicroPython rf_status emits valid schema and 2000ms default',
          );
          assert.ok(
            run.parsed.rfRawLines.some((l) => l.includes('"interval_ms": 1000')),
            'MicroPython rf_auto accepts 1000ms minimum',
          );
          const rfState = applyRfBatch(createInitialRfDataState(), run.parsed.rfEvents, 1000);
          assert.ok(Object.values(rfState.wifiAps).some((a) => a.ssid === 'OpenSerial_MP_AP'));
        } else if (run.kind === 'mp_mcu') {
          assert.equal(run.parsed.announcements[0]?.caps.includes('rf_wifi'), false);
          assert.equal(run.parsed.probe?.wifi_begun_rf, 0);
        }
      }
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // Best-effort temp dir cleanup on Windows AV scanners
      }
    }
  });
});

describe('v3.8.3 post-fix universal MCU, readLoop & RF UI hardening', () => {
  it('runUsbSerialReadLoop recovers across transient null port.readable after FramingError', async () => {
    const enc = new TextEncoder();
    const err = new Error('Framing error during ROM boot');
    err.name = 'FramingError';

    const makeStream = (steps: Array<() => Promise<{ value?: Uint8Array; done: boolean }>>) => {
      const stream = {
        locked: false,
        getReader() {
          let idx = 0;
          stream.locked = true;
          return {
            async read() {
              const fn = steps[idx++];
              return fn ? await fn() : { done: true };
            },
            async cancel() {
              return undefined;
            },
            releaseLock() {
              stream.locked = false;
            },
          };
        },
      };
      return stream;
    };

    const port: { readable: any } = {
      readable: makeStream([
        async () => {
          port.readable = null;
          setTimeout(() => {
            port.readable = makeStream([
              async () => ({ value: enc.encode('torn_prefix\n{"v":42}\n'), done: false }),
              async () => {
                keepReading = false;
                return { done: true };
              },
            ]);
          }, 45);
          throw err;
        },
      ]),
    };

    let keepReading = true;
    const frames: string[] = [];
    const errorCounts: number[] = [];
    const fatalErrors: string[] = [];

    await runUsbSerialReadLoop({
      port,
      shouldContinue: () => keepReading,
      stopReading: () => {
        keepReading = false;
      },
      onReaderChanged: () => {},
      onData: (frame) => frames.push(frame),
      onRecoverableErrorCount: (count) => errorCounts.push(count),
      onFatalError: (msg) => fatalErrors.push(msg),
    });

    assert.deepEqual(errorCounts, [1]);
    assert.deepEqual(fatalErrors, []);
    assert.deepEqual(frames, ['{"v":42}']);
  });

  it('runUsbSerialReadLoop signals fatal error on unexpected permanent stream closure', async () => {
    const stream = {
      locked: false,
      getReader() {
        stream.locked = true;
        return {
          async read() {
            port.readable = null;
            return { done: true };
          },
          async cancel() {
            return undefined;
          },
          releaseLock() {
            stream.locked = false;
          },
        };
      },
    };
    const port: { readable: any } = {
      readable: stream,
    };

    let keepReading = true;
    const fatalErrors: string[] = [];

    await runUsbSerialReadLoop({
      port,
      shouldContinue: () => keepReading,
      stopReading: () => {
        keepReading = false;
      },
      onReaderChanged: () => {},
      onData: () => {},
      onFatalError: (msg) => fatalErrors.push(msg),
    });

    assert.equal(keepReading, false);
    assert.deepEqual(fatalErrors, ['USB serial stream closed unexpectedly']);
  });

  it('runUsbSerialReadLoop keeps clean initial byte-0 JSON & >>> REPL flush while dropping torn mid-JSON prefix', async () => {
    const enc = new TextEncoder();
    const makeSinglePassPort = (chunks: Array<{ bytes: Uint8Array; delayMs?: number }>) => {
      let keep = true;
      const stream = {
        locked: false,
        getReader() {
          let idx = 0;
          stream.locked = true;
          return {
            async read() {
              if (idx < chunks.length) {
                const item = chunks[idx++];
                if (item.delayMs) {
                  await new Promise((r) => setTimeout(r, item.delayMs));
                }
                return { value: item.bytes, done: false };
              }
              keep = false;
              return { done: true };
            },
            async cancel() {
              keep = false;
            },
            releaseLock() {
              stream.locked = false;
            },
          };
        },
      };
      const port: { readable: any } = {
        readable: stream,
      };
      return {
        port,
        shouldContinue: () => keep,
        stopReading: () => {
          keep = false;
        },
      };
    };

    // Case 1: Clean byte-0 JSON + MicroPython >>> REPL prompt flushed on idle (>350ms)
    const cleanHarness = makeSinglePassPort([
      { bytes: enc.encode('{"v":1}\n>>> ') },
      { bytes: new Uint8Array(0), delayMs: 410 },
    ]);
    const cleanFrames: string[] = [];
    const cleanRaw: string[] = [];
    await runUsbSerialReadLoop({
      port: cleanHarness.port,
      shouldContinue: cleanHarness.shouldContinue,
      stopReading: cleanHarness.stopReading,
      onReaderChanged: () => {},
      onRawData: (c) => cleanRaw.push(new TextDecoder().decode(c)),
      onData: (f) => cleanFrames.push(f),
    });
    assert.ok(cleanFrames.includes('{"v":1}'), 'preserves clean byte-0 JSON frame');
    assert.ok(cleanFrames.includes('>>>'), 'flushes MicroPython REPL prompt without newline');
    assert.ok(cleanRaw.join('').includes('{"v":1}'), 'forwards clean raw chunk');

    // Case 2: Torn mid-JSON prefix must be dropped along with its pre-sync frame rawBytes
    const tornHarness = makeSinglePassPort([
      { bytes: enc.encode('34,"ok":true}\n') },
      { bytes: enc.encode('{"v":2}\n') },
    ]);
    const tornFrames: string[] = [];
    const frameRawTexts: string[] = [];
    await runUsbSerialReadLoop({
      port: tornHarness.port,
      shouldContinue: tornHarness.shouldContinue,
      stopReading: tornHarness.stopReading,
      onReaderChanged: () => {},
      onData: (f, _isMcp, rawBytes) => {
        tornFrames.push(f);
        if (rawBytes) {
          frameRawTexts.push(new TextDecoder().decode(rawBytes));
        }
      },
    });
    assert.deepEqual(tornFrames, ['{"v":2}']);
    assert.equal(frameRawTexts.join('').includes('34,"ok":true}'), false);
    assert.ok(frameRawTexts.join('').includes('{"v":2}'));
  });

  it('BaudProbeEvaluator handles ESP8266 download/boot banners, slow 1Hz MCUs, and sustained FramingErrors', () => {
    const enc = new TextEncoder();

    const dlProbe = new BaudProbeEvaluator(1000, 3000);
    const dlStep = dlProbe.push(enc.encode('ets Jan  8 2013,rst cause:2, boot mode:(1,6)\r\n'), 1050);
    assert.equal(dlStep.decision, 'download_mode');

    const weakProbe = new BaudProbeEvaluator(1000, 3000);
    const weakStep = weakProbe.push(enc.encode('ets Jan  8 2013,rst cause:2, boot mode:(3,6)\r\n'), 1050);
    assert.equal(weakStep.decision, 'continue');
    assert.equal(weakProbe.onTimeout().decision, 'weak_boot_match');

    // 2+ post-banner recoverable framing errors must reject rapidly instead of weak_boot_match
    const errProbe = new BaudProbeEvaluator(1000, 3000);
    errProbe.push(enc.encode('ets Jan  8 2013,rst cause:2, boot mode:(3,6)\r\n'), 1050);
    assert.equal(errProbe.noteRecoverableError(1800).decision, 'continue');
    assert.equal(errProbe.noteRecoverableError(1900).decision, 'rejected');
    assert.equal(errProbe.onTimeout().decision, 'rejected');

    // Sustained framing errors without valid bytes fast-reject inside probe
    const sustainedErrProbe = new BaudProbeEvaluator(1000, 3000);
    assert.equal(sustainedErrProbe.noteRecoverableError(1100).decision, 'continue');
    for (let k = 0; k < 4; k++) {
      sustainedErrProbe.noteRecoverableError(1800 + k * 50);
    }
    const finalErrStep = sustainedErrProbe.noteRecoverableError(2000);
    assert.equal(finalErrStep.decision, 'rejected');

    // Slow 1 Hz AVR/STM32 sensor with >=4 clean printable bytes or REPL locks on timeout
    const slowProbe = new BaudProbeEvaluator(1000, 3000);
    slowProbe.push(enc.encode('>>> '), 1400);
    assert.equal(slowProbe.getTotalByteCount(), 4);
    assert.equal(slowProbe.onTimeout().decision, 'locked');

    // resolveAutoScanCandidates keeps currentBaud as trailing fallback when includeCurrent=false
    const cands = resolveAutoScanCandidates(
      921600,
      { direction: 'unknown', rememberedBaud: null, includeCurrent: false },
      7,
    );
    assert.equal(cands.length, 7);
    assert.notEqual(cands[0], 921600);
    assert.equal(cands[cands.length - 1], 921600);
  });

  it('describeUsbDevice covers native USB-CDC PIDs vs external bridges across MCU families', () => {
    assert.equal(describeUsbDevice({ usbVendorId: 0x0483, usbProductId: 0x5740 }).isNativeUsbCdc, true);
    assert.equal(describeUsbDevice({ usbVendorId: 0x0483 }).isNativeUsbCdc, false);
    assert.equal(describeUsbDevice({ usbVendorId: 0x2e8a, usbProductId: 0x000a }).isNativeUsbCdc, true);
    assert.equal(describeUsbDevice({ usbVendorId: 0x2e8a, usbProductId: 0x000c }).isNativeUsbCdc, false);
    assert.equal(describeUsbDevice({ usbVendorId: 0x2341, usbProductId: 0x8036 }).isNativeUsbCdc, true);
    assert.equal(describeUsbDevice({ usbVendorId: 0x2341, usbProductId: 0x0043 }).isNativeUsbCdc, false);
    assert.equal(describeUsbDevice({ usbVendorId: 0x16c0, usbProductId: 0x0483 }).isNativeUsbCdc, true);
    assert.equal(describeUsbDevice({ usbVendorId: 0x239a, usbProductId: 0x80f4 }).isNativeUsbCdc, true);
    assert.equal(describeUsbDevice({ usbVendorId: 0x067b, usbProductId: 0x2303 }).isNativeUsbCdc, false);
  });

  it('Wireless UI caps, framebuffer reset, rfStore reset, codegen & lockfile invariants hold', () => {
    const avrDevice: StudioDeviceState = {
      proto: 1,
      board: 'Arduino AVR',
      caps: ['telemetry', 'shield', 'framebuffer'],
      mode: 'telemetry',
      detectedAt: Date.now(),
    };
    assert.equal(resolvePreferredRfViewMode('bench', avrDevice), 'wifi');
    assert.equal(resolvePreferredRfViewMode('wifi', avrDevice), 'wifi');

    // framebufferStore.resetStudioResolutionAuto restores RESOLUTION_PRESETS[0] (160x120)
    framebufferStore.clear();
    framebufferStore.applyStudioResolutionPreset(RESOLUTION_PRESETS[2]); // 320x240
    framebufferStore.putPixels([
      { x: 10, y: 10, r: 255, g: 0, b: 0, coreId: 0 },
      { x: 250, y: 200, r: 0, g: 255, b: 0, coreId: 1 },
    ]);
    framebufferStore.resetStudioResolutionAuto();
    const fbState = framebufferStore.state;
    assert.deepEqual(
      { w: fbState.resolution.width, h: fbState.resolution.height },
      { w: RESOLUTION_PRESETS[0].width, h: RESOLUTION_PRESETS[0].height },
    );
    assert.equal(fbState.pixelCount, 1);

    // rfStore.clearRf clears isFrozen too
    useRfStore.getState().setFrozen(true);
    assert.equal(useRfStore.getState().isFrozen, true);
    useRfStore.getState().clearRf();
    assert.equal(useRfStore.getState().isFrozen, false);

    // WirelessTab & RfBenchPanel source contracts
    const wirelessSrc = fs.readFileSync(path.resolve('src/features/wireless/WirelessTab.tsx'), 'utf8');
    assert.ok(wirelessSrc.includes('onSend(`${JSON.stringify(payload)}\\n`)'));
    assert.ok(wirelessSrc.includes('disabled={!isConnected || !uiCaps.hasAnyRadio}'));
    const benchSrc = fs.readFileSync(path.resolve('src/features/wireless/RfBenchPanel.tsx'), 'utf8');
    assert.ok(benchSrc.includes('disabled={wifiRunning || !uiCaps.hasBle}'));
    assert.ok(benchSrc.includes('disabled={!isConnected || !validWifiHost || !uiCaps.hasWifi}'));

    // Codegen invariants for ESP32, ESP8266, MicroPython
    const esp32Code = generateEsp32AllInOneCode();
    assert.ok(esp32Code.includes('static bool tempAttempted = false;'));
    assert.ok(esp32Code.includes('static volatile uint32_t lastScanEndMs = 0;'));
    assert.ok(esp32Code.includes('static volatile bool wifiScanning = false;'));
    assert.ok(esp32Code.includes('__sync_synchronize();'));
    assert.ok(esp32Code.includes('(int32_t)(cooldownNow - endMs) >= (int32_t)minGapMs'));
    assert.ok(esp32Code.includes("txLineBuf[len - 1U] = '\\n';"));

    const esp8266Code = generateEsp8266AllInOneCode();
    assert.ok(esp8266Code.includes("txLineBuf[len - 1U] = '\\n';"));

    const mpCode = generateMicroPythonAllInOneCode();
    const scanLoopIdx = mpCode.indexOf('scan_wifi_once()');
    assert.ok(scanLoopIdx > 0);
    const loopSlice = mpCode.slice(mpCode.indexOf('if current_mode in ("wireless", "all") and HAS_WIFI and rf_auto'));
    assert.ok(
      loopSlice.indexOf('scan_wifi_once()') < loopSlice.indexOf('last_rf = time.ticks_ms()'),
      'MicroPython records last_rf AFTER blocking scan_wifi_once()',
    );

    // package.json and package-lock.json version match
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
    const pkgLock = JSON.parse(fs.readFileSync(path.resolve('package-lock.json'), 'utf8'));
    assert.equal(pkg.version, '3.8.4');
    assert.equal(pkgLock.version, '3.8.4');
    assert.equal(pkgLock.packages?.['']?.version, '3.8.4');
  });
});

interface SignalSimState {
  dtr: boolean;
  rts: boolean;
  enLow: boolean;
  io0Low: boolean;
}

/**
 * Stateful ESP 2-transistor auto-reset & host UART driver simulator.
 * - `mode: 'usbser'`: models Windows `usbser.sys` (CH343) where `SETRTS`/`CLRRTS`
 *   while `DTR=false` is deferred until `DTR=true` or a `DTR` edge occurs.
 * - `mode: 'immediate'`: models immediate-commit drivers (CP210x, FTDI, CH340).
 */
function createSerialDriverSimulator(options: {
  mode: 'usbser' | 'immediate';
  initialDtr: boolean;
  initialRts: boolean;
  multiKeyOrder?: 'dtr-first' | 'rts-first';
  usbInfo?: { usbVendorId?: number; usbProductId?: number };
}) {
  let hwDtr = options.initialDtr;
  let hwRts = options.initialRts;
  let pendingRts = options.initialRts;
  const order = options.multiKeyOrder ?? 'dtr-first';

  const evalPins = (dtr: boolean, rts: boolean): SignalSimState => ({
    dtr,
    rts,
    enLow: !dtr && rts,
    io0Low: dtr && !rts,
  });

  let current = evalPins(hwDtr, hwRts);
  const history: SignalSimState[] = [{ ...current }];
  let setSignalsCalls = 0;
  let resetCount = 0;
  let flashBootCount = 0;
  let enteredDownloadOnEnRise = false;
  let lastBootMode: 'none' | 'flash' | 'download' = 'none';

  const commitHardware = () => {
    const prev = current;
    const next = evalPins(hwDtr, hwRts);
    if (next.dtr === prev.dtr && next.rts === prev.rts) {
      return;
    }
    if (!prev.enLow && next.enLow) {
      resetCount += 1;
    }
    if (prev.enLow && !next.enLow) {
      if (next.io0Low) {
        enteredDownloadOnEnRise = true;
        lastBootMode = 'download';
      } else {
        flashBootCount += 1;
        lastBootMode = 'flash';
      }
    }
    current = next;
    history.push({ ...next });
  };

  const applyDtr = (value: boolean) => {
    if (options.mode === 'usbser') {
      if (value !== hwDtr) {
        hwDtr = value;
        hwRts = pendingRts;
        commitHardware();
      }
    } else {
      hwDtr = value;
      commitHardware();
    }
  };

  const applyRts = (value: boolean) => {
    if (options.mode === 'usbser') {
      pendingRts = value;
      if (hwDtr) {
        hwRts = value;
        commitHardware();
      }
    } else {
      hwRts = value;
      commitHardware();
    }
  };

  const applyObjectSignals = async (signals: SerialControlSignals): Promise<void> => {
    setSignalsCalls += 1;
    const hasDtr = signals.dataTerminalReady !== undefined;
    const hasRts = signals.requestToSend !== undefined;
    if (hasDtr && hasRts) {
      if (order === 'dtr-first') {
        applyDtr(signals.dataTerminalReady!);
        applyRts(signals.requestToSend!);
      } else {
        applyRts(signals.requestToSend!);
        applyDtr(signals.dataTerminalReady!);
      }
      return;
    }
    if (hasDtr) applyDtr(signals.dataTerminalReady!);
    if (hasRts) applyRts(signals.requestToSend!);
  };

  return {
    port: {
      getInfo: () => options.usbInfo ?? { usbVendorId: 0x1a86, usbProductId: 0x55d3 },
      setSignals: applyObjectSignals,
    },
    applyDtr,
    applyRts,
    applyObjectSignals,
    get state() {
      return { ...current };
    },
    get calls() {
      return setSignalsCalls;
    },
    get resetCount() {
      return resetCount;
    },
    get flashBootCount() {
      return flashBootCount;
    },
    get enteredDownloadOnEnRise() {
      return enteredDownloadOnEnRise;
    },
    get lastBootMode() {
      return lastBootMode;
    },
    get history() {
      return history;
    },
  };
}

describe('v3.8.3 Windows usbser.sys control signals & port-switch reset hardening', () => {
  it('simulator faithfully reproduces the legacy DTR-first EN=LOW wedge on usbser.sys', async () => {
    const legacyReleaseSim = createSerialDriverSimulator({
      mode: 'usbser',
      initialDtr: true,
      initialRts: true,
    });
    // Legacy buggy release: clear DTR first -> EN=LOW, then {DTR:false, RTS:false} while DTR=false
    await legacyReleaseSim.port.setSignals({ dataTerminalReady: false });
    await legacyReleaseSim.port.setSignals({ dataTerminalReady: false, requestToSend: false });
    assert.equal(legacyReleaseSim.state.enLow, true, 'legacy DTR-first sequence must wedge EN=LOW on usbser.sys');

    const legacyPulseSim = createSerialDriverSimulator({
      mode: 'usbser',
      initialDtr: true,
      initialRts: false,
    });
    // Legacy buggy pulseUartHardReset: RTS=true -> DTR=false -> RTS=false (dropped!) -> DTR=false (no edge!)
    await legacyPulseSim.port.setSignals({ requestToSend: true });
    await legacyPulseSim.port.setSignals({ dataTerminalReady: false });
    await legacyPulseSim.port.setSignals({ requestToSend: false });
    await legacyPulseSim.port.setSignals({ dataTerminalReady: false });
    assert.equal(legacyPulseSim.state.enLow, true, 'legacy pulseUartHardReset must wedge EN=LOW on usbser.sys');
  });

  it('releaseBootControlSignals releases cleanly without EN=LOW wedge or download-mode edge on usbser.sys and immediate bridges', async () => {
    const bridgeDevices = [
      { label: 'WCH CH343', usbVendorId: 0x1a86, usbProductId: 0x55d3 },
      { label: 'CP210x', usbVendorId: 0x10c4, usbProductId: 0xea60 },
      { label: 'FTDI', usbVendorId: 0x0403, usbProductId: 0x6001 },
      { label: 'WCH CH340', usbVendorId: 0x1a86, usbProductId: 0x7523 },
      { label: 'Arduino Uno Bridge', usbVendorId: 0x2341, usbProductId: 0x0043 },
      { label: 'ST-Link VCP', usbVendorId: 0x0483, usbProductId: 0x374b },
      { label: 'Picoprobe UART', usbVendorId: 0x2e8a, usbProductId: 0x000c },
    ];

    for (const dev of bridgeDevices) {
      for (const mode of ['usbser', 'immediate'] as const) {
        for (const multiKeyOrder of ['dtr-first', 'rts-first'] as const) {
          const delays: number[] = [];
          const sim = createSerialDriverSimulator({
            mode,
            initialDtr: true,
            initialRts: true,
            multiKeyOrder,
            usbInfo: { usbVendorId: dev.usbVendorId, usbProductId: dev.usbProductId },
          });
          await releaseBootControlSignals(sim.port, true, {
            delay: async (ms) => {
              delays.push(ms);
            },
          });

          assert.deepEqual(delays, [25, 10], `${dev.label} (${mode}/${multiKeyOrder}) timing`);
          assert.equal(sim.state.dtr, false, `${dev.label} (${mode}/${multiKeyOrder}) ends DTR=false`);
          assert.equal(sim.state.rts, false, `${dev.label} (${mode}/${multiKeyOrder}) ends RTS=false`);
          assert.equal(sim.state.enLow, false, `${dev.label} (${mode}/${multiKeyOrder}) never ends EN=LOW`);
          assert.equal(sim.resetCount, 0, `${dev.label} (${mode}/${multiKeyOrder}) causes zero resets`);
          assert.equal(
            sim.enteredDownloadOnEnRise,
            false,
            `${dev.label} (${mode}/${multiKeyOrder}) never passes IO0=LOW on EN release`,
          );
        }
      }
    }
  });

  it('releaseBootControlSignals skips Native USB-CDC devices so DTR stays true for TX streaming', async () => {
    const nativeDevices = [
      { label: 'ESP32-S3 USB-JTAG', usbVendorId: 0x303a, usbProductId: 0x1001 },
      { label: 'RP2040 Pico SDK CDC', usbVendorId: 0x2e8a, usbProductId: 0x000a },
      { label: 'RP2040 MicroPython CDC', usbVendorId: 0x2e8a, usbProductId: 0x0005 },
      { label: 'Teensy USB Serial', usbVendorId: 0x16c0, usbProductId: 0x0483 },
      { label: 'STM32 USB CDC', usbVendorId: 0x0483, usbProductId: 0x5740 },
      { label: 'Arduino Native USB', usbVendorId: 0x2341, usbProductId: 0x8036 },
      { label: 'Adafruit USB CDC', usbVendorId: 0x239a, usbProductId: 0x80f4 },
    ];

    for (const dev of nativeDevices) {
      const sim = createSerialDriverSimulator({
        mode: 'usbser',
        initialDtr: true,
        initialRts: true,
        usbInfo: { usbVendorId: dev.usbVendorId, usbProductId: dev.usbProductId },
      });
      await releaseBootControlSignals(sim.port, true, { delay: async () => {} });
      assert.equal(sim.calls, 0, `${dev.label} must skip setSignals`);
      assert.equal(sim.state.dtr, true, `${dev.label} must keep DTR=true`);
    }
  });

  it('pulseHardwareResetSignals cleanly boots into flash (never download mode) from any initial state', async () => {
    const initialStates: Array<[boolean, boolean]> = [
      [false, false],
      [true, true],
      [false, true], // wedged EN=LOW
      [true, false], // latched IO0=LOW
    ];

    for (const mode of ['usbser', 'immediate'] as const) {
      for (const multiKeyOrder of ['dtr-first', 'rts-first'] as const) {
        for (const [initialDtr, initialRts] of initialStates) {
          const delays: number[] = [];
          const sim = createSerialDriverSimulator({
            mode,
            initialDtr,
            initialRts,
            multiKeyOrder,
          });
          await pulseHardwareResetSignals(sim.port, {
            delay: async (ms) => {
              delays.push(ms);
            },
          });

          assert.deepEqual(delays, [12, 80, 60, 12]);
          assert.equal(sim.state.dtr, false, `${mode}/${multiKeyOrder} from (${initialDtr},${initialRts}) ends DTR=false`);
          assert.equal(sim.state.rts, false, `${mode}/${multiKeyOrder} from (${initialDtr},${initialRts}) ends RTS=false`);
          assert.equal(sim.state.enLow, false, `${mode}/${multiKeyOrder} from (${initialDtr},${initialRts}) ends EN=HIGH`);
          assert.ok(sim.resetCount >= 1, `${mode}/${multiKeyOrder} from (${initialDtr},${initialRts}) asserts EN=LOW`);
          assert.equal(sim.lastBootMode, 'flash', `${mode}/${multiKeyOrder} from (${initialDtr},${initialRts}) boots flash`);
          assert.equal(
            sim.enteredDownloadOnEnRise,
            false,
            `${mode}/${multiKeyOrder} from (${initialDtr},${initialRts}) never enters download mode`,
          );
        }
      }
    }
  });

  it('pulseUartHardReset works cleanly across all 3 EsptoolTransportAdapter shapes on usbser.sys and immediate bridges', async () => {
    const noDelay = async () => {};

    for (const mode of ['usbser', 'immediate'] as const) {
      // Shape 1: transport.device.setSignals(obj)
      const simDevice = createSerialDriverSimulator({ mode, initialDtr: false, initialRts: false });
      const transportDevice: EsptoolTransportAdapter = {
        _DTR_state: false,
        device: simDevice.port,
        disconnect: async () => {},
      };
      await pulseUartHardReset(transportDevice, { delay: noDelay });
      assert.equal(simDevice.state.enLow, false, `shape1(${mode}) EN=HIGH`);
      assert.equal(simDevice.state.dtr, false, `shape1(${mode}) DTR=false`);
      assert.equal(simDevice.state.rts, false, `shape1(${mode}) RTS=false`);
      assert.equal(simDevice.lastBootMode, 'flash', `shape1(${mode}) flash boot`);
      assert.equal(simDevice.enteredDownloadOnEnRise, false, `shape1(${mode}) no download mode`);
      assert.equal(transportDevice._DTR_state, false, `shape1(${mode}) tracks _DTR_state`);

      // Shape 2: transport.setSignals(dtr, rts)
      const simCombined = createSerialDriverSimulator({ mode, initialDtr: false, initialRts: false });
      const combinedLog: Array<[boolean, boolean]> = [];
      const transportCombined: EsptoolTransportAdapter = {
        _DTR_state: false,
        setSignals: async (dtr: boolean, rts: boolean) => {
          combinedLog.push([dtr, rts]);
          await simCombined.applyObjectSignals({ dataTerminalReady: dtr, requestToSend: rts });
        },
        disconnect: async () => {},
      };
      await pulseUartHardReset(transportCombined, { delay: noDelay });
      assert.deepEqual(combinedLog, [
        [true, true],
        [false, true],
        [true, true],
        [true, false],
        [false, false],
      ]);
      assert.equal(simCombined.state.enLow, false, `shape2(${mode}) EN=HIGH`);
      assert.equal(simCombined.lastBootMode, 'flash', `shape2(${mode}) flash boot`);
      assert.equal(simCombined.enteredDownloadOnEnRise, false, `shape2(${mode}) no download mode`);
      assert.equal(transportCombined._DTR_state, false, `shape2(${mode}) tracks _DTR_state`);

      // Shape 3: transport.setRTS(bool) + transport.setDTR(bool)
      const simSplit = createSerialDriverSimulator({ mode, initialDtr: false, initialRts: false });
      const transportSplit: EsptoolTransportAdapter = {
        _DTR_state: false,
        setDTR: async (dtr: boolean) => {
          simSplit.applyDtr(dtr);
        },
        setRTS: async (rts: boolean) => {
          simSplit.applyRts(rts);
        },
        disconnect: async () => {},
      };
      await pulseUartHardReset(transportSplit, { delay: noDelay });
      assert.equal(simSplit.state.enLow, false, `shape3(${mode}) EN=HIGH`);
      assert.equal(simSplit.state.dtr, false, `shape3(${mode}) DTR=false`);
      assert.equal(simSplit.state.rts, false, `shape3(${mode}) RTS=false`);
      assert.equal(simSplit.lastBootMode, 'flash', `shape3(${mode}) flash boot`);
      assert.equal(simSplit.enteredDownloadOnEnRise, false, `shape3(${mode}) no download mode`);
      assert.equal(transportSplit._DTR_state, false, `shape3(${mode}) tracks _DTR_state`);
    }

    // Adapter without any signal control methods resolves cleanly as a no-op
    await pulseUartHardReset({ disconnect: async () => {} }, { delay: noDelay });
  });

  it('session reset tracker retains offline data on disconnect and wipes stale telemetry/console when switching COM ports', () => {
    let tracker: SessionResetTrackerState = { prevSessionId: null, prevBridgePort: null };

    // 1. Initial connect to COM8 (ESP8266) -> no reset needed
    let step = stepSessionResetTracker(tracker, {
      status: 'connected',
      sessionId: 1,
      bridgeActivePort: null,
    });
    assert.equal(step.shouldReset, false);
    tracker = step.next;

    // 2. Disconnect COM8 -> MUST keep offline data (shouldReset=false) AND preserve prevSessionId=1
    step = stepSessionResetTracker(tracker, {
      status: 'disconnected',
      sessionId: 1,
      bridgeActivePort: null,
    });
    assert.equal(step.shouldReset, false);
    assert.equal(step.next.prevSessionId, 1);
    tracker = step.next;

    // 3. Connect COM7 (ESP32-S3) -> MUST wipe stale COM8 telemetry & console logs
    step = stepSessionResetTracker(tracker, {
      status: 'connected',
      sessionId: 2,
      bridgeActivePort: null,
    });
    assert.equal(step.shouldReset, true);
    tracker = step.next;

    // 4. Bridge COM8 -> Disconnect (offline preserved) -> Bridge COM7 (same sessionId) -> MUST wipe
    tracker = { prevSessionId: null, prevBridgePort: null };
    step = stepSessionResetTracker(tracker, {
      status: 'connected',
      sessionId: 3,
      bridgeActivePort: 'COM8',
    });
    assert.equal(step.shouldReset, false);
    tracker = step.next;

    step = stepSessionResetTracker(tracker, {
      status: 'disconnected',
      sessionId: 3,
      bridgeActivePort: null,
    });
    assert.equal(step.shouldReset, false);
    assert.equal(step.next.prevBridgePort, 'COM8');
    tracker = step.next;

    step = stepSessionResetTracker(tracker, {
      status: 'connected',
      sessionId: 3,
      bridgeActivePort: 'COM7',
    });
    assert.equal(step.shouldReset, true);
    tracker = step.next;

    // 5. Re-broadcast on same Bridge COM7 session -> MUST NOT wipe live stream
    step = stepSessionResetTracker(tracker, {
      status: 'connected',
      sessionId: 3,
      bridgeActivePort: 'COM7',
    });
    assert.equal(step.shouldReset, false);

    // 6. Direct resolveSessionResetAction contract check
    assert.equal(
      resolveSessionResetAction({
        prevSessionId: 1,
        nextSessionId: 2,
        prevBridgePort: null,
        nextBridgePort: null,
        status: 'connected',
      }),
      true,
    );

    // 7. Source seam verification: App.tsx must not clear session refs on disconnect and useWebSerial must use serialSignals
    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    assert.ok(appSrc.includes('stepSessionResetTracker('));
    assert.ok(!appSrc.includes('prevConnectedSessionRef.current = null;'));
    assert.ok(!appSrc.includes('prevBridgePortRef.current = null;'));

    const serialHookSrc = fs.readFileSync(path.resolve('src/hooks/useWebSerial.ts'), 'utf8');
    assert.ok(serialHookSrc.includes("from '../lib/serialSignals'"));
    assert.ok(!serialHookSrc.includes('async function releaseBootControlSignals('));
    assert.ok(serialHookSrc.includes('await pulseHardwareResetSignals(existingPort);'));
  });

  it('Control Lines override modes enforce exact DTR/RTS behavior across bridges and Native USB-CDC', async () => {
    const ch343 = { usbVendorId: 0x1a86, usbProductId: 0x55d3 };
    const esp32S3Native = { usbVendorId: 0x303a, usbProductId: 0x1001 };
    const rp2040Native = { usbVendorId: 0x2e8a, usbProductId: 0x000a };
    const unknownDevice = { usbVendorId: 0x1234, usbProductId: 0x5678 };
    const noDelay = async () => {};

    assert.deepEqual([...VALID_CONTROL_LINES_MODES], [
      'auto',
      'no-touch',
      'esp-auto-reset',
      'native-cdc',
    ]);
    assert.equal(parseControlLinesMode('no-touch'), 'no-touch');
    assert.equal(parseControlLinesMode('bogus-mode'), 'auto');

    // 1. no-touch: 0 setSignals calls on BOTH bridges and Native USB-CDC; auto-reset disabled
    for (const dev of [ch343, esp32S3Native, unknownDevice]) {
      const behavior = resolveEffectiveControlLinesBehavior('no-touch', dev);
      assert.equal(behavior.action, 'no-touch');
      assert.equal(behavior.allowAutoResetWatchdog, false);
      assert.equal(behavior.skipReason, 'no-touch-mode');

      const sim = createSerialDriverSimulator({
        mode: 'usbser',
        initialDtr: true,
        initialRts: true,
        usbInfo: dev,
      });
      await releaseBootControlSignals(sim.port, true, { mode: 'no-touch', delay: noDelay });
      assert.equal(sim.calls, 0);
      assert.equal(sim.state.dtr, true);
      assert.equal(sim.state.rts, true);
    }

    // 2. native-cdc: asserts DTR=true even when starting DTR=false; never drops DTR; auto-reset disabled
    for (const dev of [unknownDevice, rp2040Native, ch343]) {
      const behavior = resolveEffectiveControlLinesBehavior('native-cdc', dev);
      assert.equal(behavior.action, 'keep-dtr-true');
      assert.equal(behavior.allowAutoResetWatchdog, false);
      assert.equal(behavior.skipReason, 'native-cdc-mode');

      const sim = createSerialDriverSimulator({
        mode: 'immediate',
        initialDtr: false,
        initialRts: false,
        usbInfo: dev,
      });
      await releaseBootControlSignals(sim.port, true, { mode: 'native-cdc', delay: noDelay });
      assert.equal(sim.calls, 1);
      assert.equal(sim.state.dtr, true);
    }

    // 3. esp-auto-reset: forces RTS-first release even on Native USB-CDC VID/PID; auto-reset enabled
    for (const dev of [ch343, esp32S3Native, unknownDevice]) {
      const behavior = resolveEffectiveControlLinesBehavior('esp-auto-reset', dev);
      assert.equal(behavior.action, 'release-rts-first');
      assert.equal(behavior.allowAutoResetWatchdog, true);
      assert.equal(behavior.skipReason, 'none');

      const sim = createSerialDriverSimulator({
        mode: 'usbser',
        initialDtr: true,
        initialRts: true,
        usbInfo: dev,
      });
      await releaseBootControlSignals(sim.port, true, { mode: 'esp-auto-reset', delay: noDelay });
      assert.equal(sim.state.dtr, false);
      assert.equal(sim.state.rts, false);
      assert.equal(sim.state.enLow, false);
      assert.equal(sim.resetCount, 0);
    }

    // 4. auto: bridge -> release-rts-first + allowAutoResetWatchdog=true; Native CDC -> no-touch + skip
    assert.deepEqual(resolveEffectiveControlLinesBehavior('auto', ch343), {
      mode: 'auto',
      action: 'release-rts-first',
      allowAutoResetWatchdog: true,
      skipReason: 'none',
      isNativeUsbCdc: false,
    });
    assert.deepEqual(resolveEffectiveControlLinesBehavior('auto', esp32S3Native), {
      mode: 'auto',
      action: 'no-touch',
      allowAutoResetWatchdog: false,
      skipReason: 'native-cdc-auto',
      isNativeUsbCdc: true,
    });

    // 5. pulseHardwareResetSignals restoreDtrTrueAfterReset=true leaves DTR=true for manual Native CDC reset
    const nativeResetSim = createSerialDriverSimulator({
      mode: 'usbser',
      initialDtr: true,
      initialRts: true,
      usbInfo: esp32S3Native,
    });
    await pulseHardwareResetSignals(nativeResetSim.port, {
      restoreDtrTrueAfterReset: true,
      delay: noDelay,
    });
    assert.equal(nativeResetSim.lastBootMode, 'flash');
    assert.equal(nativeResetSim.state.enLow, false);
    assert.equal(nativeResetSim.state.dtr, true);
  });

  it('0-byte silent port watchdog runs auto-reset at most once, shows waiting/stalled states, and supports manual Safe Reset', () => {
    // Path A: Healthy stream arrives before 3s -> disarms cleanly, never auto-resets
    let w = createInitialSilentRxWatchdogState();
    w = transitionSilentRxWatchdog(w, { type: 'session_started', eligible: true });
    assert.equal(w.phase, 'armed');
    w = transitionSilentRxWatchdog(w, { type: 'rx_bytes', byteCount: 32 });
    assert.equal(w.phase, 'idle');
    assert.equal(w.receivedAnyRx, true);
    w = transitionSilentRxWatchdog(w, {
      type: 'initial_timeout',
      allowAutoReset: true,
      skipReason: 'none',
    });
    assert.equal(w.phase, 'idle');
    assert.equal(w.autoResetAttempted, false);

    // Path B: Silent 3s on bridge -> 1x auto_resetting -> verifying_after_reset -> rx arrives -> recovered -> idle
    w = transitionSilentRxWatchdog(w, { type: 'session_started', eligible: true });
    w = transitionSilentRxWatchdog(w, {
      type: 'initial_timeout',
      allowAutoReset: true,
      skipReason: 'none',
    });
    assert.equal(w.phase, 'auto_resetting');
    assert.equal(w.autoResetAttempted, true);

    w = transitionSilentRxWatchdog(w, { type: 'reset_pulse_completed' });
    assert.equal(w.phase, 'verifying_after_reset');

    w = transitionSilentRxWatchdog(w, { type: 'rx_bytes', byteCount: 64 });
    assert.equal(w.phase, 'recovered');
    assert.equal(w.receivedAnyRx, true);

    w = transitionSilentRxWatchdog(w, { type: 'recovered_notice_expired' });
    assert.equal(w.phase, 'idle');

    // Path C: Bytes arrive mid-pulse during auto_resetting -> stays recovered when pulse finishes
    w = transitionSilentRxWatchdog(w, { type: 'session_started', eligible: true });
    w = transitionSilentRxWatchdog(w, {
      type: 'initial_timeout',
      allowAutoReset: true,
      skipReason: 'none',
    });
    w = transitionSilentRxWatchdog(w, { type: 'rx_bytes', byteCount: 16 });
    assert.equal(w.phase, 'recovered');
    w = transitionSilentRxWatchdog(w, { type: 'reset_pulse_completed' });
    assert.equal(w.phase, 'recovered');

    // Path D: Still 0 bytes after auto-reset -> stalled banner -> NEVER auto-resets twice -> manual Safe Reset works
    w = transitionSilentRxWatchdog(w, { type: 'session_started', eligible: true });
    w = transitionSilentRxWatchdog(w, {
      type: 'initial_timeout',
      allowAutoReset: true,
      skipReason: 'none',
    });
    w = transitionSilentRxWatchdog(w, { type: 'reset_pulse_completed' });
    w = transitionSilentRxWatchdog(w, { type: 'verify_timeout' });
    assert.equal(w.phase, 'stalled');
    assert.equal(w.autoResetAttempted, true);

    // Spurious second initial_timeout must never trigger another auto reset
    const afterSecondTimeout = transitionSilentRxWatchdog(w, {
      type: 'initial_timeout',
      allowAutoReset: true,
      skipReason: 'none',
    });
    assert.equal(afterSecondTimeout.phase, 'stalled');

    // Manual Safe Reset click + double-click guard
    w = transitionSilentRxWatchdog(w, { type: 'manual_reset_requested' });
    assert.equal(w.phase, 'manual_resetting');
    assert.equal(w.manualResetCount, 1);
    const doubleClick = transitionSilentRxWatchdog(w, { type: 'manual_reset_requested' });
    assert.equal(doubleClick.manualResetCount, 1, 'duplicate click during active pulse is ignored');

    w = transitionSilentRxWatchdog(w, { type: 'reset_pulse_completed' });
    assert.equal(w.phase, 'verifying_after_reset');
    w = transitionSilentRxWatchdog(w, { type: 'verify_timeout' });
    assert.equal(w.phase, 'stalled');

    // Second manual reset recovers when board starts streaming
    w = transitionSilentRxWatchdog(w, { type: 'manual_reset_requested' });
    assert.equal(w.manualResetCount, 2);
    w = transitionSilentRxWatchdog(w, { type: 'reset_pulse_completed' });
    w = transitionSilentRxWatchdog(w, { type: 'rx_bytes', byteCount: 128 });
    assert.equal(w.phase, 'recovered');

    // Path E: Auto-reset skipped on no-touch / native-cdc / native-cdc-auto -> straight to stalled
    for (const reason of ['no-touch-mode', 'native-cdc-mode', 'native-cdc-auto'] as const) {
      let skipped = transitionSilentRxWatchdog(createInitialSilentRxWatchdogState(), {
        type: 'session_started',
        eligible: true,
      });
      skipped = transitionSilentRxWatchdog(skipped, {
        type: 'initial_timeout',
        allowAutoReset: false,
        skipReason: reason,
      });
      assert.equal(skipped.phase, 'stalled');
      assert.equal(skipped.autoResetAttempted, false);
      assert.equal(skipped.skipReason, reason);
    }

    // Path F: Dismiss & session_ended reset cleanly
    let dismissed = transitionSilentRxWatchdog(w, { type: 'dismiss' });
    assert.equal(dismissed.phase, 'idle');
    assert.equal(dismissed.dismissed, true);
    dismissed = transitionSilentRxWatchdog(dismissed, { type: 'session_ended' });
    assert.deepEqual(dismissed, createInitialSilentRxWatchdogState());

    // Source seam verification for watchdog banner + Control Lines UI wiring
    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    const settingsSrc = fs.readFileSync(
      path.resolve('src/components/widgets/SettingsModal.tsx'),
      'utf8',
    );
    const bannerSrc = fs.readFileSync(
      path.resolve('src/components/widgets/SilentPortWatchdogBanner.tsx'),
      'utf8',
    );
    const serialHookSrc = fs.readFileSync(path.resolve('src/hooks/useWebSerial.ts'), 'utf8');
    assert.ok(appSrc.includes('<SilentPortWatchdogBanner'));
    assert.ok(appSrc.includes('onReconnectWithSettings='));
    assert.ok(appSrc.includes('currentControlLinesMode={controlLinesMode}'));
    assert.ok(settingsSrc.includes('Control Lines (DTR / RTS)'));
    assert.ok(settingsSrc.includes('control-lines-opt-'));
    assert.ok(bannerSrc.includes('Safe Reset Board'));
    assert.ok(bannerSrc.includes('data-testid="safe-reset-board-btn"'));
    assert.ok(serialHookSrc.includes('safeResetBoard'));
    assert.ok(serialHookSrc.includes('setControlLinesMode'));

    // Ensure SerialControlLinesMode type stays assignable across all 4 modes
    const allModes: SerialControlLinesMode[] = ['auto', 'no-touch', 'esp-auto-reset', 'native-cdc'];
    assert.equal(allModes.length, 4);
  });

  it('resolveWirelessEmptyState shows initial scan progress on RF-capable boards and respects brownout/override/non-RF gates', () => {
    const esp32S3Telemetry: StudioDeviceState = {
      proto: 1,
      board: 'ESP32-S3',
      mode: 'telemetry',
      caps: ['telemetry', 'rf_wifi', 'rf_ble', 'shield', 'framebuffer'],
      version: '3.8.3',
      detectedAt: 1000,
    };
    const esp32S3Wireless: StudioDeviceState = {
      ...esp32S3Telemetry,
      mode: 'wireless',
    };
    const avrBoard: StudioDeviceState = {
      proto: 1,
      board: 'Arduino Uno',
      mode: 'telemetry',
      caps: ['telemetry', 'shield'],
      version: '3.8.3',
      detectedAt: 1000,
    };

    // Disconnected -> awaiting stream
    assert.equal(
      resolveWirelessEmptyState({
        isConnected: false,
        isActive: true,
        scanning: true,
        studioDevice: esp32S3Wireless,
        studioModeOverride: 'auto',
        radioBrownoutTripped: false,
      }),
      'awaiting_stream',
    );

    // Connected generic non-Studio device not scanning -> awaiting stream
    assert.equal(
      resolveWirelessEmptyState({
        isConnected: true,
        isActive: true,
        scanning: false,
        studioDevice: null,
        studioModeOverride: 'auto',
        radioBrownoutTripped: false,
      }),
      'awaiting_stream',
    );

    // Connected standalone RF sketch actively scanning (no os_studio) -> scanning_initial
    assert.equal(
      resolveWirelessEmptyState({
        isConnected: true,
        isActive: true,
        scanning: true,
        studioDevice: null,
        studioModeOverride: 'auto',
        radioBrownoutTripped: false,
      }),
      'scanning_initial',
    );

    // Connected ESP32-S3 switching onto Wireless tab (before 150ms tab_mode ACK) -> scanning_initial
    assert.equal(
      resolveWirelessEmptyState({
        isConnected: true,
        isActive: true,
        scanning: false,
        studioDevice: esp32S3Telemetry,
        studioModeOverride: 'auto',
        radioBrownoutTripped: false,
      }),
      'scanning_initial',
    );

    // Connected ESP32-S3 already in wireless mode -> scanning_initial
    assert.equal(
      resolveWirelessEmptyState({
        isConnected: true,
        isActive: false,
        scanning: false,
        studioDevice: esp32S3Wireless,
        studioModeOverride: 'auto',
        radioBrownoutTripped: false,
      }),
      'scanning_initial',
    );

    // User explicitly disabled Auto-Sync ('off') -> do not spin forever
    assert.equal(
      resolveWirelessEmptyState({
        isConnected: true,
        isActive: true,
        scanning: false,
        studioDevice: esp32S3Telemetry,
        studioModeOverride: 'off',
        radioBrownoutTripped: false,
      }),
      'awaiting_stream',
    );

    // Non-RF Studio board (AVR) -> awaiting stream
    assert.equal(
      resolveWirelessEmptyState({
        isConnected: true,
        isActive: true,
        scanning: false,
        studioDevice: avrBoard,
        studioModeOverride: 'auto',
        radioBrownoutTripped: false,
      }),
      'awaiting_stream',
    );

    // USB 5V brownout breaker active -> radio_paused_brownout
    assert.equal(
      resolveWirelessEmptyState({
        isConnected: true,
        isActive: true,
        scanning: false,
        studioDevice: esp32S3Telemetry,
        studioModeOverride: 'auto',
        radioBrownoutTripped: true,
      }),
      'radio_paused_brownout',
    );
  });

  it('rfStore.clearRf preserves viewMode on in-session clear and restores coex on board/session switch', () => {
    const store = useRfStore.getState();
    store.clearRf({ resetViewMode: true });
    assert.equal(useRfStore.getState().viewMode, 'coex');

    // Simulate connecting ESP8266 (Wi-Fi only) forcing viewMode to wifi
    const esp8266: StudioDeviceState = {
      proto: 1,
      board: 'ESP8266EX',
      mode: 'wireless',
      caps: ['telemetry', 'rf_wifi', 'shield', 'framebuffer'],
      version: '3.8.3',
      detectedAt: 1000,
    };
    const coerced = resolvePreferredRfViewMode(useRfStore.getState().viewMode, esp8266);
    assert.equal(coerced, 'wifi');
    useRfStore.getState().setViewMode(coerced);
    useRfStore.getState().setFrozen(true);

    // In-session Trash button clearRf() must keep user's viewMode ('wifi')
    useRfStore.getState().clearRf();
    assert.equal(useRfStore.getState().viewMode, 'wifi');
    assert.equal(useRfStore.getState().isFrozen, false);

    // Session/board switch resetLiveDeviceData() calls clearRf({ resetViewMode: true }) -> restores 'coex'
    useRfStore.getState().clearRf({ resetViewMode: true });
    assert.equal(useRfStore.getState().viewMode, 'coex');

    // Connecting ESP32-S3 afterwards keeps 'coex' so both Wi-Fi & BLE are visible
    const esp32S3: StudioDeviceState = {
      proto: 1,
      board: 'ESP32-S3',
      mode: 'wireless',
      caps: ['telemetry', 'rf_wifi', 'rf_ble', 'shield', 'framebuffer'],
      version: '3.8.3',
      detectedAt: 2000,
    };
    assert.equal(resolvePreferredRfViewMode(useRfStore.getState().viewMode, esp32S3), 'coex');
  });

  it('shouldAutoWakeBleAdvertising wakes BLE only on confirmed BLE-capable RF boards and enforces source seams', () => {
    const esp32S3: StudioDeviceState = {
      proto: 1,
      board: 'ESP32-S3',
      mode: 'wireless',
      caps: ['telemetry', 'rf_wifi', 'rf_ble', 'shield', 'framebuffer'],
      version: '3.8.3',
      detectedAt: 1000,
    };

    // USB-connected ESP32-S3 with BLE not yet connected -> wake BLE advertising
    assert.equal(
      shouldAutoWakeBleAdvertising({
        isConnected: true,
        hasBle: true,
        hasConfirmedRfFirmware: true,
        bleConnectionState: 'disconnected',
        radioBrownoutTripped: false,
        studioDevice: esp32S3,
        studioModeOverride: 'auto',
      }),
      true,
    );

    // Generic non-RF board (unconfirmed firmware) -> MUST NOT send unsolicited TX
    assert.equal(
      shouldAutoWakeBleAdvertising({
        isConnected: true,
        hasBle: true,
        hasConfirmedRfFirmware: false,
        bleConnectionState: 'disconnected',
        radioBrownoutTripped: false,
        studioDevice: null,
        studioModeOverride: 'auto',
      }),
      false,
    );

    // Already BLE-connected, disconnected USB, Wi-Fi-only board, or brownout tripped -> false
    assert.equal(
      shouldAutoWakeBleAdvertising({
        isConnected: true,
        hasBle: true,
        hasConfirmedRfFirmware: true,
        bleConnectionState: 'connected',
        radioBrownoutTripped: false,
        studioDevice: esp32S3,
        studioModeOverride: 'auto',
      }),
      false,
    );
    assert.equal(
      shouldAutoWakeBleAdvertising({
        isConnected: false,
        hasBle: true,
        hasConfirmedRfFirmware: true,
        bleConnectionState: 'disconnected',
        radioBrownoutTripped: false,
        studioDevice: esp32S3,
        studioModeOverride: 'auto',
      }),
      false,
    );
    assert.equal(
      shouldAutoWakeBleAdvertising({
        isConnected: true,
        hasBle: false,
        hasConfirmedRfFirmware: true,
        bleConnectionState: 'disconnected',
        radioBrownoutTripped: false,
        studioDevice: esp32S3,
        studioModeOverride: 'auto',
      }),
      false,
    );
    assert.equal(
      shouldAutoWakeBleAdvertising({
        isConnected: true,
        hasBle: true,
        hasConfirmedRfFirmware: true,
        bleConnectionState: 'disconnected',
        radioBrownoutTripped: true,
        studioDevice: esp32S3,
        studioModeOverride: 'auto',
      }),
      false,
    );

    // Source seam verification for WirelessTab, RfBenchPanel, and App resetLiveDeviceData
    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    const wirelessSrc = fs.readFileSync(
      path.resolve('src/features/wireless/WirelessTab.tsx'),
      'utf8',
    );
    const benchSrc = fs.readFileSync(
      path.resolve('src/features/wireless/RfBenchPanel.tsx'),
      'utf8',
    );
    assert.ok(appSrc.includes('clearRf({ resetViewMode: true })'));
    assert.ok(appSrc.includes('radioBrownoutTripped={radioBrownoutTripped}'));
    assert.ok(wirelessSrc.includes('data-testid="wireless-initial-scan-card"'));
    assert.ok(wirelessSrc.includes('data-testid="wireless-scanning-pill"'));
    assert.ok(wirelessSrc.includes('onClick={() => clearRf()}'));
    assert.ok(benchSrc.includes('shouldAutoWakeBleAdvertising'));
    assert.ok(benchSrc.includes('handleConnectBle'));
  });
});
