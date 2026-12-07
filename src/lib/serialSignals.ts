import { describeUsbDevice, type UsbDeviceInput } from './autoSerial.ts';
import {
  parseControlLinesMode,
  VALID_CONTROL_LINES_MODES,
  type SerialControlLinesMode,
} from './workspace.ts';

export { parseControlLinesMode, VALID_CONTROL_LINES_MODES, type SerialControlLinesMode };

export interface SerialControlSignals {
  dataTerminalReady?: boolean;
  requestToSend?: boolean;
  break?: boolean;
}

export interface SerialSignalPortLike {
  getInfo?: () => (UsbDeviceInput & { usbVendorId?: number; usbProductId?: number }) | null;
  setSignals?: (signals: SerialControlSignals) => Promise<void>;
}

export interface ReleaseBootControlOptions {
  /** Control-line handling policy override. Defaults to 'auto' when skipNativeUsbCdc=true, else 'esp-auto-reset'. */
  mode?: SerialControlLinesMode;
  /** Wait ms after open() before clearing RTS so any EN RC rise settles above V_IH. Default 25ms. */
  settleMs?: number;
  /** Gap ms between clearing RTS and dropping DTR to idle. Default 10ms. */
  stepMs?: number;
  /** Injectable delay for deterministic unit tests. */
  delay?: (ms: number) => Promise<void>;
}

export interface HardwareResetSignalOptions {
  /** Reset hold duration with DTR=false, RTS=true (EN=LOW). Default 80ms. */
  holdMs?: number;
  /** Wait ms after raising DTR=true with RTS=true so EN rises with IO0=HIGH. Default 60ms. */
  bootSettleMs?: number;
  /** Inter-step settle delay ms. Default 12ms. */
  stepMs?: number;
  /**
   * Re-assert DTR=true after completing the reset sequence.
   * Keep false (default) for USB-UART bridges so idle lines rest at (false, false);
   * set true only when explicitly resetting a Native USB-CDC interface whose TX gates on DTR.
   */
  restoreDtrTrueAfterReset?: boolean;
  /** Injectable delay for deterministic unit tests. */
  delay?: (ms: number) => Promise<void>;
}

export type EffectiveControlLinesAction = 'release-rts-first' | 'keep-dtr-true' | 'no-touch';

export type SilentRxAutoResetSkipReason =
  | 'none'
  | 'no-touch-mode'
  | 'native-cdc-mode'
  | 'native-cdc-auto';

export interface EffectiveControlLinesBehavior {
  mode: SerialControlLinesMode;
  action: EffectiveControlLinesAction;
  allowAutoResetWatchdog: boolean;
  skipReason: SilentRxAutoResetSkipReason;
  isNativeUsbCdc: boolean;
}

/**
 * Resolves exact DTR/RTS port-open behavior and watchdog auto-reset eligibility
 * from the user's Control Lines setting plus USB VID/PID classification.
 */
export function resolveEffectiveControlLinesBehavior(
  mode: SerialControlLinesMode = 'auto',
  usbInfo?: UsbDeviceInput | null,
): EffectiveControlLinesBehavior {
  const normalized = parseControlLinesMode(mode);
  const isNativeUsbCdc = describeUsbDevice(usbInfo).isNativeUsbCdc;

  switch (normalized) {
    case 'no-touch':
      return {
        mode: normalized,
        action: 'no-touch',
        allowAutoResetWatchdog: false,
        skipReason: 'no-touch-mode',
        isNativeUsbCdc,
      };
    case 'native-cdc':
      return {
        mode: normalized,
        action: 'keep-dtr-true',
        allowAutoResetWatchdog: false,
        skipReason: 'native-cdc-mode',
        isNativeUsbCdc,
      };
    case 'esp-auto-reset':
      return {
        mode: normalized,
        action: 'release-rts-first',
        allowAutoResetWatchdog: true,
        skipReason: 'none',
        isNativeUsbCdc,
      };
    case 'auto':
    default:
      if (isNativeUsbCdc) {
        return {
          mode: 'auto',
          action: 'no-touch',
          allowAutoResetWatchdog: false,
          skipReason: 'native-cdc-auto',
          isNativeUsbCdc: true,
        };
      }
      return {
        mode: 'auto',
        action: 'release-rts-first',
        allowAutoResetWatchdog: true,
        skipReason: 'none',
        isNativeUsbCdc: false,
      };
  }
}

const defaultDelay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Releases boot/reset control lines after opening a USB-UART bridge without
 * triggering an unintended reset or wedging Windows `usbser.sys` (WCH CH343).
 *
 * Clearing RTS while DTR is still high commits `RTS=false` cleanly before
 * deasserting both lines, whereas clearing DTR first momentarily pulls EN=LOW
 * and causes `usbser.sys` to ignore the subsequent RTS=false (`CLRRTS` at `DTR=0`).
 * Respects `options.mode` ('auto' | 'no-touch' | 'esp-auto-reset' | 'native-cdc').
 */
export async function releaseBootControlSignals(
  port: SerialSignalPortLike | null | undefined,
  skipNativeUsbCdc = true,
  options: ReleaseBootControlOptions = {},
): Promise<void> {
  if (!port || typeof port.setSignals !== 'function') {
    return;
  }
  const rawInfo = typeof port.getInfo === 'function' ? port.getInfo() : null;
  const effectiveMode: SerialControlLinesMode =
    options.mode ?? (skipNativeUsbCdc ? 'auto' : 'esp-auto-reset');
  const behavior = resolveEffectiveControlLinesBehavior(effectiveMode, rawInfo);

  if (behavior.action === 'no-touch') {
    return;
  }

  if (behavior.action === 'keep-dtr-true') {
    await port.setSignals({ dataTerminalReady: true }).catch(() => {});
    return;
  }

  const delay = options.delay ?? defaultDelay;
  const settleMs = options.settleMs ?? 25;
  const stepMs = options.stepMs ?? 10;

  if (settleMs > 0) {
    await delay(settleMs);
  }
  // Clear RTS first while DTR remains high from port.open(), preventing EN=LOW brownout/latch.
  await port.setSignals({ requestToSend: false }).catch(() => {});
  if (stepMs > 0) {
    await delay(stepMs);
  }
  await port.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => {});
}

/**
 * Executes a USB-CDC-safe hardware reset pulse (EN=LOW -> EN=HIGH with IO0=HIGH)
 * across CH343 (`usbser.sys`), CP210x, CH340, FTDI, and generic UART reset circuits.
 *
 * Ensures DTR=true before every RTS transition that must reach hardware immediately,
 * preventing `usbser.sys` from dropping `CLRRTS` while DTR=false and stranding the MCU in reset.
 */
export async function pulseHardwareResetSignals(
  port: SerialSignalPortLike | null | undefined,
  options: HardwareResetSignalOptions = {},
): Promise<void> {
  if (!port || typeof port.setSignals !== 'function') {
    return;
  }

  const delay = options.delay ?? defaultDelay;
  const holdMs = options.holdMs ?? 80;
  const bootSettleMs = options.bootSettleMs ?? 60;
  const stepMs = options.stepMs ?? 12;

  // 1. Prime DTR=true & RTS=true (EN=HIGH, IO0=HIGH) so usbser.sys commits the next DTR transition.
  await port.setSignals({ dataTerminalReady: true, requestToSend: true }).catch(() => {});
  if (stepMs > 0) await delay(stepMs);

  // 2. Assert EN=LOW while keeping IO0=HIGH (DTR=false transitions 1->0 -> commits RTS=true atomically).
  await port.setSignals({ dataTerminalReady: false, requestToSend: true }).catch(() => {});
  if (holdMs > 0) await delay(holdMs);

  // 3. Release EN=HIGH with IO0=HIGH by raising DTR=true BEFORE clearing RTS (normal flash boot).
  await port.setSignals({ dataTerminalReady: true, requestToSend: true }).catch(() => {});
  if (bootSettleMs > 0) await delay(bootSettleMs);

  // 4. Clear RTS while DTR=true, then drop both control lines to idle (false, false).
  await port.setSignals({ requestToSend: false }).catch(() => {});
  if (stepMs > 0) await delay(stepMs);
  await port.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => {});

  if (options.restoreDtrTrueAfterReset) {
    if (stepMs > 0) await delay(stepMs);
    await port.setSignals({ dataTerminalReady: true }).catch(() => {});
  }
}

export const SILENT_RX_TIMEOUT_MS = 3000;
export const SILENT_RX_POST_RESET_VERIFY_MS = 3000;
export const SILENT_RX_RECOVERED_NOTICE_MS = 3500;

export type SilentRxWatchdogPhase =
  | 'idle'
  | 'armed'
  | 'auto_resetting'
  | 'manual_resetting'
  | 'verifying_after_reset'
  | 'recovered'
  | 'stalled';

export interface SilentRxWatchdogState {
  phase: SilentRxWatchdogPhase;
  autoResetAttempted: boolean;
  manualResetCount: number;
  receivedAnyRx: boolean;
  dismissed: boolean;
  skipReason: SilentRxAutoResetSkipReason;
}

export type SilentRxWatchdogEvent =
  | { type: 'session_started'; eligible: boolean }
  | { type: 'session_ended' }
  | { type: 'rx_bytes'; byteCount: number }
  | { type: 'initial_timeout'; allowAutoReset: boolean; skipReason: SilentRxAutoResetSkipReason }
  | { type: 'reset_pulse_completed' }
  | { type: 'verify_timeout' }
  | { type: 'manual_reset_requested' }
  | { type: 'recovered_notice_expired' }
  | { type: 'dismiss' };

export function createInitialSilentRxWatchdogState(): SilentRxWatchdogState {
  return {
    phase: 'idle',
    autoResetAttempted: false,
    manualResetCount: 0,
    receivedAnyRx: false,
    dismissed: false,
    skipReason: 'none',
  };
}

/**
 * Pure state machine governing the 0-byte USB connection watchdog:
 * - Arms for `SILENT_RX_TIMEOUT_MS` on a new USB Web Serial session.
 * - On initial timeout with 0 RX bytes, automatically pulses `pulseHardwareResetSignals`
 *   at most ONCE per session (only when allowed by the active Control Lines policy & device).
 * - While resetting and verifying boot output (`SILENT_RX_POST_RESET_VERIFY_MS`), exposes a
 *   waiting phase so the UI instructs the user to wait.
 * - If still 0 RX bytes after verification (or if auto-reset is skipped by policy), transitions
 *   to `stalled` so the UI displays an actionable banner with a manual "Safe Reset Board" button.
 */
export function transitionSilentRxWatchdog(
  state: SilentRxWatchdogState,
  event: SilentRxWatchdogEvent,
): SilentRxWatchdogState {
  switch (event.type) {
    case 'session_started':
      return {
        phase: event.eligible ? 'armed' : 'idle',
        autoResetAttempted: false,
        manualResetCount: 0,
        receivedAnyRx: false,
        dismissed: false,
        skipReason: 'none',
      };

    case 'session_ended':
      return createInitialSilentRxWatchdogState();

    case 'rx_bytes': {
      if (event.byteCount <= 0) {
        return state;
      }
      if (
        state.phase === 'auto_resetting' ||
        state.phase === 'manual_resetting' ||
        state.phase === 'verifying_after_reset' ||
        (state.phase === 'stalled' && (state.autoResetAttempted || state.manualResetCount > 0))
      ) {
        return {
          ...state,
          phase: 'recovered',
          receivedAnyRx: true,
          dismissed: false,
        };
      }
      if (state.phase === 'recovered') {
        return state.receivedAnyRx ? state : { ...state, receivedAnyRx: true };
      }
      if (state.phase === 'idle' && state.receivedAnyRx) {
        return state;
      }
      return {
        ...state,
        phase: 'idle',
        receivedAnyRx: true,
      };
    }

    case 'initial_timeout': {
      if (state.phase !== 'armed' || state.receivedAnyRx || state.dismissed) {
        return state;
      }
      if (event.allowAutoReset && !state.autoResetAttempted) {
        return {
          ...state,
          phase: 'auto_resetting',
          autoResetAttempted: true,
          skipReason: 'none',
        };
      }
      return {
        ...state,
        phase: 'stalled',
        skipReason: event.skipReason,
      };
    }

    case 'reset_pulse_completed': {
      if (state.phase !== 'auto_resetting' && state.phase !== 'manual_resetting') {
        return state;
      }
      if (state.receivedAnyRx) {
        return {
          ...state,
          phase: 'recovered',
          dismissed: false,
        };
      }
      return {
        ...state,
        phase: 'verifying_after_reset',
      };
    }

    case 'verify_timeout': {
      if (state.phase !== 'verifying_after_reset' || state.receivedAnyRx) {
        return state;
      }
      return {
        ...state,
        phase: 'stalled',
      };
    }

    case 'manual_reset_requested': {
      if (state.phase === 'auto_resetting' || state.phase === 'manual_resetting') {
        return state;
      }
      return {
        ...state,
        phase: 'manual_resetting',
        manualResetCount: state.manualResetCount + 1,
        dismissed: false,
      };
    }

    case 'recovered_notice_expired': {
      if (state.phase !== 'recovered') {
        return state;
      }
      return {
        ...state,
        phase: 'idle',
      };
    }

    case 'dismiss':
      return {
        ...state,
        phase: 'idle',
        dismissed: true,
      };

    default:
      return state;
  }
}
