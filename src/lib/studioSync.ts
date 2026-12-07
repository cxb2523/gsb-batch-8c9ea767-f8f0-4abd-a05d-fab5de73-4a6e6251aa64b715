import type { WorkspaceTab } from './workspace.ts';

export type StudioCapability =
  | 'telemetry'
  | 'rf_wifi'
  | 'rf_ble'
  | 'shield'
  | 'framebuffer';

export type StudioTabMode =
  | 'telemetry'
  | 'wireless'
  | 'shield'
  | 'framebuffer'
  | 'all';

export type StudioModeOverride = 'auto' | 'all' | 'off';

export interface StudioDeviceState {
  proto: number;
  board: string;
  mode: StudioTabMode;
  caps: StudioCapability[];
  version?: string;
  detectedAt: number;
}

export interface TabSupportResult {
  supported: boolean;
  reason?: string;
}

export const STUDIO_CAPABILITIES: readonly StudioCapability[] = [
  'telemetry',
  'rf_wifi',
  'rf_ble',
  'shield',
  'framebuffer',
] as const;

export const STUDIO_TAB_MODES: readonly StudioTabMode[] = [
  'telemetry',
  'wireless',
  'shield',
  'framebuffer',
  'all',
] as const;

const VALID_CAPABILITIES = new Set<StudioCapability>(STUDIO_CAPABILITIES);
const VALID_MODES = new Set<StudioTabMode>(STUDIO_TAB_MODES);
const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const MAX_ANNOUNCEMENT_LINE_LEN = 2048;
const MAX_BOARD_NAME_LEN = 48;
const MAX_VERSION_LEN = 24;
const MAX_CAPS_COUNT = 8;

function sanitizeAsciiText(raw: string, maxLen: number): string {
  let out = '';
  for (let i = 0; i < raw.length && out.length < maxLen; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += raw[i];
    }
  }
  return out.trim();
}

function isSafePlainObject(val: unknown): val is Record<string, unknown> {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const keys = Object.getOwnPropertyNames(val);
  for (let i = 0; i < keys.length; i++) {
    if (DANGEROUS_OBJECT_KEYS.has(keys[i])) return false;
  }
  return true;
}

/**
 * Parses an incoming `{"os_studio":{...}}` runtime announcement frame emitted by
 * All-in-One MCU firmware. Returns null for unrelated lines or malformed/unsafe JSON.
 */
export function parseStudioAnnouncement(rawLine: string, now = Date.now()): StudioDeviceState | null {
  if (!rawLine || rawLine.length > MAX_ANNOUNCEMENT_LINE_LEN) return null;
  const trimmed = rawLine.trim();
  if (!trimmed.endsWith('}') || !trimmed.includes('"os_studio"')) {
    return null;
  }

  let candidate = trimmed;
  if (!trimmed.startsWith('{')) {
    // Recover announcements prefixed by orphan mid-stream UART/binary pixel tail bytes
    // (e.g. reconnecting while MCU is streaming 8-byte [0xAA, 0x55, ...] Framebuffer packets)
    const keyIdx = trimmed.indexOf('"os_studio"');
    const braceIdx = trimmed.lastIndexOf('{', keyIdx);
    if (braceIdx === -1 || braceIdx > 64) {
      return null;
    }
    candidate = trimmed.slice(braceIdx);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }

  if (!isSafePlainObject(parsed)) return null;
  const envelope = parsed.os_studio;
  if (!isSafePlainObject(envelope)) return null;

  let proto = 1;
  if (envelope.proto !== undefined) {
    if (typeof envelope.proto !== 'number' || !Number.isInteger(envelope.proto) || envelope.proto < 1 || envelope.proto > 100) {
      return null;
    }
    proto = envelope.proto;
  }

  const board =
    typeof envelope.board === 'string'
      ? sanitizeAsciiText(envelope.board, MAX_BOARD_NAME_LEN) || 'Unknown MCU'
      : 'Unknown MCU';

  let mode: StudioTabMode = 'telemetry';
  if (typeof envelope.mode === 'string' && VALID_MODES.has(envelope.mode as StudioTabMode)) {
    mode = envelope.mode as StudioTabMode;
  }

  const caps: StudioCapability[] = [];
  const seenCaps = new Set<StudioCapability>();
  if (Array.isArray(envelope.caps)) {
    const limit = Math.min(envelope.caps.length, MAX_CAPS_COUNT);
    for (let i = 0; i < limit; i++) {
      const cap = envelope.caps[i];
      if (typeof cap === 'string' && VALID_CAPABILITIES.has(cap as StudioCapability)) {
        const validCap = cap as StudioCapability;
        if (!seenCaps.has(validCap)) {
          seenCaps.add(validCap);
          caps.push(validCap);
        }
      }
    }
  } else if (envelope.caps === undefined) {
    caps.push('telemetry');
  }

  const version =
    typeof envelope.version === 'string'
      ? sanitizeAsciiText(envelope.version, MAX_VERSION_LEN) || undefined
      : undefined;

  return {
    proto,
    board,
    mode,
    caps,
    ...(version ? { version } : {}),
    detectedAt: now,
  };
}

export function mapWorkspaceTabToMode(tab: WorkspaceTab): StudioTabMode | null {
  switch (tab) {
    case 'telemetry':
      return 'telemetry';
    case 'wireless':
      return 'wireless';
    case 'shield':
      return 'shield';
    case 'framebuffer':
      return 'framebuffer';
    case 'console':
    case 'controls':
      return null;
  }
}

export function isTabSupportedByCaps(tab: WorkspaceTab, caps: readonly StudioCapability[]): TabSupportResult {
  switch (tab) {
    case 'telemetry':
      return caps.includes('telemetry')
        ? { supported: true }
        : { supported: false, reason: 'Connected firmware did not advertise Telemetry streaming.' };
    case 'wireless':
      return caps.includes('rf_wifi') || caps.includes('rf_ble')
        ? { supported: true }
        : { supported: false, reason: 'Connected board/firmware has no Wi-Fi or BLE radio support.' };
    case 'shield':
      return caps.includes('shield')
        ? { supported: true }
        : { supported: false, reason: 'Connected firmware did not advertise Virtual Shield support.' };
    case 'framebuffer':
      return caps.includes('framebuffer')
        ? { supported: true }
        : { supported: false, reason: 'Connected firmware did not advertise Framebuffer pixel streaming.' };
    case 'console':
    case 'controls':
      return { supported: true };
  }
}

export function describePartialCapabilities(tab: WorkspaceTab, caps: readonly StudioCapability[]): string | null {
  if (tab !== 'wireless') return null;
  const hasWifi = caps.includes('rf_wifi');
  const hasBle = caps.includes('rf_ble');
  if (hasWifi && !hasBle) {
    return 'Hardware note: 2.4 GHz Wi-Fi is supported on this chip; BLE radio is unavailable.';
  }
  if (!hasWifi && hasBle) {
    return 'Hardware note: BLE is supported on this chip; Wi-Fi radio is unavailable.';
  }
  return null;
}

export function buildTabModeCommand(mode: StudioTabMode): string {
  return `${JSON.stringify({ cmd: 'tab_mode', tab: mode })}\n`;
}

export function buildStudioHelloCommand(): string {
  return '{"cmd":"studio_hello"}\n';
}

export function resolveDesiredStudioMode(
  activeTab: WorkspaceTab,
  override: StudioModeOverride,
): StudioTabMode | null {
  if (override === 'off') return null;
  if (override === 'all') return 'all';
  return mapWorkspaceTabToMode(activeTab);
}

/**
 * True when switching into this Studio mode activates MCU Wi-Fi/BLE radios.
 */
export function isRadioStudioMode(mode: StudioTabMode): boolean {
  return mode === 'wireless' || mode === 'all';
}

/**
 * Circuit breaker predicate preventing infinite `E BOD -> reboot -> Auto-Sync`
 * boot loops when a weak USB cable/port cannot sustain radio startup.
 */
export function shouldBlockRadioAutoSync(
  desiredMode: StudioTabMode | null,
  radioBrownoutTripped: boolean,
): boolean {
  return Boolean(radioBrownoutTripped && desiredMode !== null && isRadioStudioMode(desiredMode));
}

export interface RadioBreakerViewInput {
  radioBrownoutTripped: boolean;
  studioDevice: StudioDeviceState | null;
  activeTab: WorkspaceTab;
  studioModeOverride: StudioModeOverride;
}

/**
 * Canonical view predicate for whether the Radio Auto-Sync circuit breaker
 * is currently blocking the active tab/override configuration.
 */
export function isRadioBreakerActiveForView({
  radioBrownoutTripped,
  studioDevice,
  activeTab,
  studioModeOverride,
}: RadioBreakerViewInput): boolean {
  if (!radioBrownoutTripped || !studioDevice) return false;
  const desiredMode = resolveDesiredStudioMode(activeTab, studioModeOverride);
  if (!shouldBlockRadioAutoSync(desiredMode, radioBrownoutTripped)) return false;
  if (studioModeOverride === 'auto' && !isTabSupportedByCaps(activeTab, studioDevice.caps).supported) {
    return false;
  }
  return true;
}

export function resolveStudioDeviceOnStatus(
  status: string,
  current: StudioDeviceState | null,
): StudioDeviceState | null {
  return status === 'disconnected' ? null : current;
}

export type RfUiViewMode = 'wifi' | 'ble' | 'coex' | 'bench';

export type RecommendedFirmwareTarget =
  | 'esp32_all'
  | 'esp8266_all'
  | 'avr_all'
  | 'stm32_all'
  | 'micropython_all'
  | 'esp32_rf';

export interface WirelessUiCapabilities {
  hasWifi: boolean;
  hasBle: boolean;
  hasAnyRadio: boolean;
  supportsCoex: boolean;
  supportsRfBench: boolean;
  recommendedFirmwarePlatform: RecommendedFirmwareTarget;
  firmwareButtonLabel: string;
}

export function getWirelessUiCapabilities(
  studioDevice: StudioDeviceState | null,
): WirelessUiCapabilities {
  if (!studioDevice) {
    return {
      hasWifi: true,
      hasBle: true,
      hasAnyRadio: true,
      supportsCoex: true,
      supportsRfBench: true,
      recommendedFirmwarePlatform: 'esp32_rf',
      firmwareButtonLabel: 'ESP32-S3 Firmware',
    };
  }

  const hasWifi = studioDevice.caps.includes('rf_wifi');
  const hasBle = studioDevice.caps.includes('rf_ble');
  const hasAnyRadio = hasWifi || hasBle;
  const supportsCoex = hasWifi && hasBle;
  const boardLower = studioDevice.board.toLowerCase();

  let recommendedFirmwarePlatform: RecommendedFirmwareTarget = 'esp32_all';
  let firmwareButtonLabel = `${studioDevice.board} Firmware`;
  let supportsRfBench = hasAnyRadio && boardLower.includes('esp32');

  if (boardLower.includes('esp8266')) {
    recommendedFirmwarePlatform = 'esp8266_all';
    firmwareButtonLabel = 'ESP8266 Firmware';
    supportsRfBench = hasWifi;
  } else if (boardLower.includes('micropython')) {
    recommendedFirmwarePlatform = 'micropython_all';
    firmwareButtonLabel = 'MicroPython Firmware';
    supportsRfBench = false;
  } else if (boardLower.includes('stm32')) {
    recommendedFirmwarePlatform = 'stm32_all';
    firmwareButtonLabel = 'STM32 Firmware';
    supportsRfBench = false;
  } else if (boardLower.includes('avr') || boardLower.includes('arduino')) {
    recommendedFirmwarePlatform = 'avr_all';
    firmwareButtonLabel = 'AVR Firmware';
    supportsRfBench = false;
  }

  return {
    hasWifi,
    hasBle,
    hasAnyRadio,
    supportsCoex,
    supportsRfBench,
    recommendedFirmwarePlatform,
    firmwareButtonLabel,
  };
}

export function resolvePreferredRfViewMode(
  currentView: RfUiViewMode,
  studioDevice: StudioDeviceState | null,
): RfUiViewMode {
  if (!studioDevice) return currentView;
  const uiCaps = getWirelessUiCapabilities(studioDevice);
  if (!uiCaps.hasAnyRadio) return currentView === 'bench' ? 'wifi' : currentView;
  if (uiCaps.hasWifi && uiCaps.hasBle) return currentView;

  if (uiCaps.hasWifi && !uiCaps.hasBle) {
    if (
      currentView === 'ble' ||
      currentView === 'coex' ||
      (!uiCaps.supportsRfBench && currentView === 'bench')
    ) {
      return 'wifi';
    }
    return currentView;
  }

  // BLE-only targets (e.g. ESP32-H2)
  if (
    currentView === 'wifi' ||
    currentView === 'coex' ||
    (!uiCaps.supportsRfBench && currentView === 'bench')
  ) {
    return 'ble';
  }
  return currentView;
}

export type WirelessEmptyViewState =
  | 'awaiting_stream'
  | 'scanning_initial'
  | 'radio_paused_brownout';

export interface WirelessEmptyStateInput {
  isConnected: boolean;
  isActive: boolean;
  scanning: boolean;
  studioDevice: StudioDeviceState | null;
  studioModeOverride: StudioModeOverride;
  radioBrownoutTripped: boolean;
  awaitingInitialHandshake?: boolean;
}

/**
 * Determines which empty-state panel to render in WirelessTab before the first
 * Wi-Fi AP or BLE advertiser record arrives, avoiding a misleading "Awaiting RF Stream"
 * screen while an RF-capable board is actively initializing radios and running sweep #1.
 */
export function resolveWirelessEmptyState(
  input: WirelessEmptyStateInput,
): WirelessEmptyViewState {
  if (!input.isConnected) return 'awaiting_stream';
  if (
    isRadioBreakerActiveForView({
      radioBrownoutTripped: input.radioBrownoutTripped,
      studioDevice: input.studioDevice,
      activeTab: 'wireless',
      studioModeOverride: input.studioModeOverride,
    })
  ) {
    return 'radio_paused_brownout';
  }
  if (input.scanning) return 'scanning_initial';
  if (input.studioDevice) {
    const uiCaps = getWirelessUiCapabilities(input.studioDevice);
    if (!uiCaps.hasAnyRadio) return 'awaiting_stream';
    if (input.studioDevice.mode === 'wireless' || input.studioDevice.mode === 'all') {
      return 'scanning_initial';
    }
    if (input.isActive && input.studioModeOverride !== 'off') {
      return 'scanning_initial';
    }
  } else if (
    input.isActive &&
    input.awaitingInitialHandshake &&
    input.studioModeOverride !== 'off'
  ) {
    return 'scanning_initial';
  }
  return 'awaiting_stream';
}

export interface BleAutoWakeInput {
  isConnected: boolean;
  hasBle: boolean;
  hasConfirmedRfFirmware: boolean;
  bleConnectionState: string;
  radioBrownoutTripped: boolean;
  studioDevice: StudioDeviceState | null;
  studioModeOverride: StudioModeOverride;
  rfMode?: 'wifi' | 'ble' | 'coex';
  hasObservedBle?: boolean;
}

/**
 * Returns true when it is safe and helpful to wake BLE GATT advertising over USB
 * (`{"cmd":"rf_mode","mode":"ble"}`) before/during Web Bluetooth pairing.
 * Guarantees zero unsolicited TX to generic/non-RF boards and respects the
 * USB 5V brownout circuit breaker.
 */
export function shouldAutoWakeBleAdvertising(input: BleAutoWakeInput): boolean {
  if (!input.isConnected || !input.hasBle || !input.hasConfirmedRfFirmware) {
    return false;
  }
  if (
    !input.studioDevice &&
    input.rfMode === 'wifi' &&
    !input.hasObservedBle
  ) {
    return false;
  }
  if (input.bleConnectionState === 'connected') {
    return false;
  }
  if (
    isRadioBreakerActiveForView({
      radioBrownoutTripped: input.radioBrownoutTripped,
      studioDevice: input.studioDevice,
      activeTab: 'wireless',
      studioModeOverride: input.studioModeOverride,
    })
  ) {
    return false;
  }
  return true;
}

export interface SessionResetTransitionInput {
  prevSessionId: number | null;
  nextSessionId: number;
  prevBridgePort: string | null;
  nextBridgePort: string | null;
  status: string;
}

/**
 * Returns true when transitioning to a newly active USB serial session or a
 * different Bridge COM port after a prior session, indicating live per-device
 * runtime views should be wiped automatically without forcing a full F5 reload.
 */
export function resolveSessionResetAction(input: SessionResetTransitionInput): boolean {
  if (input.status !== 'connected') {
    return false;
  }
  if (
    input.prevBridgePort !== null &&
    input.nextBridgePort !== null &&
    input.nextBridgePort !== input.prevBridgePort
  ) {
    return true;
  }
  if (input.prevSessionId !== null && input.nextSessionId !== input.prevSessionId) {
    return true;
  }
  return false;
}

export interface SessionResetTrackerState {
  prevSessionId: number | null;
  prevBridgePort: string | null;
}

/**
 * Advances the tracked session/bridge-port state across connection transitions.
 * Preserves the last connected session across `disconnected` so offline charts
 * and console logs stay readable after Disconnect while guaranteeing a fresh
 * wipe when the next COM/Bridge session connects.
 */
export function stepSessionResetTracker(
  prev: SessionResetTrackerState,
  input: {
    status: string;
    sessionId: number;
    bridgeActivePort: string | null;
  },
): { shouldReset: boolean; next: SessionResetTrackerState } {
  if (input.status === 'connected') {
    const shouldReset = resolveSessionResetAction({
      prevSessionId: prev.prevSessionId,
      nextSessionId: input.sessionId,
      prevBridgePort: prev.prevBridgePort,
      nextBridgePort: input.bridgeActivePort,
      status: input.status,
    });
    return {
      shouldReset,
      next: {
        prevSessionId: input.sessionId,
        prevBridgePort: input.bridgeActivePort ?? prev.prevBridgePort,
      },
    };
  }

  return {
    shouldReset: false,
    next: prev,
  };
}

/**
 * Returns true when two non-empty `os_studio.board` identifiers refer to
 * different target MCUs (e.g., swapping a USB-UART cable from ESP32-S3 to
 * ESP8266EX cleanly without losing live dashboard consistency).
 */
export function hasStudioBoardChanged(
  prevBoard: string | null | undefined,
  nextBoard: string | null | undefined,
): boolean {
  const prevNorm = typeof prevBoard === 'string' ? prevBoard.trim().toLowerCase() : '';
  const nextNorm = typeof nextBoard === 'string' ? nextBoard.trim().toLowerCase() : '';
  if (!prevNorm || !nextNorm) {
    return false;
  }
  return prevNorm !== nextNorm;
}

export interface WirelessScanStatusBadgeInput {
  isConnected: boolean;
  viewMode: RfUiViewMode;
  autoScan: boolean;
  scanning: boolean;
  isFrozen: boolean;
  completedScans: number;
  hasAnyData: boolean;
}

export interface WirelessScanStatusBadge {
  kind: 'hidden' | 'scanning' | 'live' | 'idle' | 'frozen';
  label: string;
  title: string;
  activeSweep: boolean;
}

/**
 * Resolves the stable toolbar RF sweep status badge.
 * During continuous Auto-Scan once at least one sweep or RF device has arrived,
 * keeps a steady `Live · #N` indicator instead of repeatedly mounting/unmounting
 * `Scanning...` every ~2.5s (eliminating visual flicker & toolbar layout jumps).
 */
export function resolveWirelessScanStatusBadge(
  input: WirelessScanStatusBadgeInput,
): WirelessScanStatusBadge {
  if (!input.isConnected || input.viewMode === 'bench') {
    return { kind: 'hidden', label: '', title: '', activeSweep: false };
  }
  const scans = Math.max(0, Math.floor(input.completedScans));
  if (input.isFrozen) {
    return {
      kind: 'frozen',
      label: scans > 0 ? `Paused · #${scans}` : 'Paused',
      title: 'Live RF updates are frozen - click Frozen to resume',
      activeSweep: false,
    };
  }
  if (input.autoScan && (scans > 0 || input.hasAnyData)) {
    return {
      kind: 'live',
      label: scans > 0 ? `Live · #${scans}` : 'Live',
      title:
        scans > 0
          ? `Auto-scan active (${scans} sweeps completed - click Auto to pause periodic scans)`
          : 'Auto-scan active (live RF stream)',
      activeSweep: input.scanning,
    };
  }
  if (input.scanning) {
    return {
      kind: 'scanning',
      label: 'Scanning...',
      title: 'RF channel sweep in progress',
      activeSweep: true,
    };
  }
  if (scans > 0) {
    return {
      kind: 'idle',
      label: `Idle · #${scans}`,
      title: `Auto-scan off (${scans} sweeps completed) - click Scan Wi-Fi or Auto to refresh`,
      activeSweep: false,
    };
  }
  return { kind: 'hidden', label: '', title: '', activeSweep: false };
}

export const BINARY_PIXEL_AUTO_PROBE_MIN_PACKETS = 8;
export const BINARY_PIXEL_AUTO_PROBE_MAX_ATTEMPTS = 2;
export const BINARY_PIXEL_AUTO_PROBE_RETRY_MS = 600;

export interface BinaryPixelAutoProbeInput {
  status: string;
  hasStudioDevice: boolean;
  studioModeOverride: StudioModeOverride;
  probeAttempts: number;
  lastProbeAtMs: number;
  nowMs: number;
  confirmedBinaryPixels: number;
}

/**
 * Returns true when OpenSerial's own 8-byte binary Framebuffer packets
 * (`[0xAA, 0x55, ...]`) are actively streaming while `os_studio` has not been
 * announced yet (All-in-One firmware intentionally suppresses 3s `os_studio`
 * heartbeats in `STUDIO_MODE_FRAMEBUFFER`). Sends up to 2 `studio_hello` probes
 * spaced 600ms apart to recover Auto-Sync reliably without ever transmitting
 * unsolicited bytes to unknown third-party serial devices.
 */
export function shouldAutoProbeStudioFromBinaryPixels(
  input: BinaryPixelAutoProbeInput,
): boolean {
  if (input.status !== 'connected') return false;
  if (input.hasStudioDevice) return false;
  if (input.studioModeOverride === 'off') return false;
  if (input.probeAttempts >= BINARY_PIXEL_AUTO_PROBE_MAX_ATTEMPTS) return false;
  if (input.probeAttempts > 0 && input.nowMs - input.lastProbeAtMs < BINARY_PIXEL_AUTO_PROBE_RETRY_MS) {
    return false;
  }
  return input.confirmedBinaryPixels >= BINARY_PIXEL_AUTO_PROBE_MIN_PACKETS;
}
