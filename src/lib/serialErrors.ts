/**
 * Classifies Web Serial reader exceptions so intentional disconnects,
 * stream cancellations, and baud-rate reopens do not surface misleading red
 * error banners in the UI.
 */
export function isExpectedReaderReleaseError(err: unknown, keepReading: boolean): boolean {
  if (!keepReading) {
    return true;
  }

  const name =
    err && typeof err === 'object' && 'name' in err
      ? String((err as { name?: unknown }).name ?? '')
      : '';
  const message =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : String(err ?? '');

  if (name === 'AbortError') {
    return true;
  }

  const lower = message.toLowerCase();
  if (
    lower.includes('releasing default reader') ||
    lower.includes('reader was released') ||
    lower.includes('cannot be acquired on a locked stream')
  ) {
    return true;
  }

  return false;
}

function extractSerialErrorDetails(err: unknown): { name: string; message: string } {
  const name =
    err && typeof err === 'object' && 'name' in err
      ? String((err as { name?: unknown }).name ?? '')
      : '';
  const message =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : String(err ?? '');
  return { name, message };
}

/**
 * Returns true when an error indicates the USB serial device was physically
 * unplugged or reset out from under an active reader.
 */
export function isDeviceLostError(err: unknown): boolean {
  const { name, message } = extractSerialErrorDetails(err);
  return name === 'NetworkError' || message.toLowerCase().includes('the device has been lost');
}

const RECOVERABLE_SERIAL_ERROR_NAMES = new Set([
  'FramingError',
  'ParityError',
  'BufferOverrunError',
  'OverrunError',
  'BreakError',
]);

const RECOVERABLE_SERIAL_ERROR_SUBSTRINGS = [
  'framing error',
  'parity error',
  'buffer overrun',
  'overrun error',
  'break received',
];

/**
 * Returns true for transient UART RX link errors (e.g., ESP8266 74880-baud boot
 * ROM bursts or cable noise when opened at 115200 bps) where Web Serial closes
 * only the active reader and the caller should re-acquire a fresh reader on the
 * same port rather than aborting the session.
 */
export function isRecoverableSerialReadError(err: unknown): boolean {
  if (isDeviceLostError(err)) return false;
  const { name, message } = extractSerialErrorDetails(err);
  if (RECOVERABLE_SERIAL_ERROR_NAMES.has(name)) return true;
  const lower = message.toLowerCase();
  return RECOVERABLE_SERIAL_ERROR_SUBSTRINGS.some((token) => lower.includes(token));
}
