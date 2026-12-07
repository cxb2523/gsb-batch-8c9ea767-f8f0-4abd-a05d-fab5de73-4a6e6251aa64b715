import { StatefulBinaryDemuxer } from './framebuffer.ts';
import { shouldFlushUnframedBuffer, syncSerialFrameStream } from './parser.ts';
import { parseStudioAnnouncement } from './studioSync.ts';
import {
  isDeviceLostError,
  isExpectedReaderReleaseError,
  isRecoverableSerialReadError,
} from './serialErrors.ts';

const RECOVERABLE_RETRY_DELAY_MS = 35;
const RECOVERABLE_BACKOFF_DELAY_MS = 140;
const TRANSIENT_ERROR_DISPLAY_THRESHOLD = 3;
const MAX_CONSECUTIVE_RECOVERABLE_ERRORS = 40;
const MAX_READABLE_RECOVERY_POLLS = 12;

function isLikelyTornInitialPrefix(prefix: string): boolean {
  const trimmed = prefix.trim();
  if (!trimmed) return true;
  if (trimmed.includes('\ufffd')) return true;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) {
      return true;
    }
  }
  if (trimmed.startsWith('{')) {
    if (!trimmed.endsWith('}')) return true;
    try {
      JSON.parse(trimmed);
      return false;
    } catch {
      return true;
    }
  }
  const firstCh = trimmed[0];
  if (firstCh === '}' || firstCh === '"' || firstCh === ',' || firstCh === ':') {
    return true;
  }
  // Torn mid-JSON / mid-key-value fragment before first delimiter (e.g. `48,"T_SSI_DBM":0}`)
  if (trimmed.includes('}') || /"\s*:/.test(trimmed)) {
    return true;
  }
  return false;
}

export interface UsbReadLoopOptions {
  port: {
    readable: ReadableStream<Uint8Array> | null;
  };
  shouldContinue: () => boolean;
  stopReading: () => void;
  onReaderChanged: (reader: ReadableStreamDefaultReader<Uint8Array> | null) => void;
  onData?: (frame: string, isMcpTx?: boolean, rawBytes?: Uint8Array) => void;
  onRawData?: (chunk: Uint8Array) => void;
  onRecoverableRetryDelay?: (ms: number) => Promise<void>;
  onRecoverableErrorCount?: (count: number, msg: string) => void;
  onTransientError?: (msg: string | null) => void;
  onFatalError?: (msg: string) => void;
  onDeviceLost?: () => void;
}

const defaultRetryDelay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs the Web Serial USB RX read loop with automatic recovery from transient
 * UART framing/overrun/break/parity errors (such as ESP8266 74880-baud boot
 * bursts when opened at 115200 bps) and pre-delimiter stream synchronization.
 */
export async function runUsbSerialReadLoop(opts: UsbReadLoopOptions): Promise<void> {
  const retryDelay = opts.onRecoverableRetryDelay ?? defaultRetryDelay;
  let consecutiveRecoverableErrors = 0;
  let reportedTransientError = false;
  let recoveringFromRxError = false;
  let terminatedReported = false;

  while (opts.shouldContinue() && opts.port.readable) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let idleFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let streamEndedCleanly = false;
    let shouldRetryAfterError = false;

    const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
    const usbDemuxer = new StatefulBinaryDemuxer();
    let buffer = '';
    const strictRecoverySync = recoveringFromRxError;
    let awaitingLineSync = true;
    let pendingRawChunks: Uint8Array[] = [];
    let pendingRawLen = 0;

    const clearIdleTimer = () => {
      if (idleFlushTimer !== null) {
        clearTimeout(idleFlushTimer);
        idleFlushTimer = null;
      }
    };

    const takePendingRaw = (): Uint8Array | undefined => {
      if (pendingRawChunks.length === 0) return undefined;
      if (pendingRawChunks.length === 1) {
        const single = pendingRawChunks[0];
        pendingRawChunks = [];
        pendingRawLen = 0;
        return single;
      }
      const merged = new Uint8Array(pendingRawLen);
      let offset = 0;
      for (const c of pendingRawChunks) {
        merged.set(c, offset);
        offset += c.length;
      }
      pendingRawChunks = [];
      pendingRawLen = 0;
      return merged;
    };

    const flushRemainderNow = () => {
      clearIdleTimer();
      const flushed = buffer.trim();
      buffer = '';
      const rawSnapshot = takePendingRaw();
      if (!flushed || !opts.shouldContinue()) return;
      opts.onData?.(flushed, false, rawSnapshot);
    };

    const scheduleIdleFlush = () => {
      clearIdleTimer();
      if (!buffer.trim()) return;
      if (awaitingLineSync && (strictRecoverySync || isLikelyTornInitialPrefix(buffer))) {
        return;
      }
      idleFlushTimer = setTimeout(() => {
        awaitingLineSync = false;
        flushRemainderNow();
      }, 350);
    };

    try {
      reader = opts.port.readable.getReader();
      opts.onReaderChanged(reader);

      while (opts.shouldContinue()) {
        const { value, done } = await reader.read();
        if (done) {
          streamEndedCleanly = true;
          break;
        }

        if (value && value.length > 0) {
          if (consecutiveRecoverableErrors > 0 || reportedTransientError) {
            consecutiveRecoverableErrors = 0;
            recoveringFromRxError = false;
            if (reportedTransientError) {
              reportedTransientError = false;
              opts.onTransientError?.(null);
            }
          }

          if (opts.onRawData) {
            try {
              opts.onRawData(value);
            } catch (rawErr) {
              console.error('Error in onRawData callback:', rawErr);
            }
          }

          const { cleanTextBytes } = usbDemuxer.push(value);
          if (cleanTextBytes.length > 0) {
            clearIdleTimer();
            if (pendingRawLen < 4096) {
              pendingRawChunks.push(cleanTextBytes);
              pendingRawLen += cleanTextBytes.length;
            }

            buffer += decoder.decode(cleanTextBytes, { stream: true });

            let dropPreDelim = awaitingLineSync;
            if (awaitingLineSync) {
              const nlIdx = buffer.indexOf('\n');
              const nulIdx = buffer.indexOf('\0');
              const firstDelim =
                nlIdx >= 0 && nulIdx >= 0 ? Math.min(nlIdx, nulIdx) : Math.max(nlIdx, nulIdx);
              if (firstDelim >= 0) {
                const firstLine = buffer.slice(0, firstDelim);
                if (!strictRecoverySync && !isLikelyTornInitialPrefix(firstLine)) {
                  awaitingLineSync = false;
                  dropPreDelim = false;
                } else if (firstLine.includes('"os_studio"')) {
                  // Preserve intact {"os_studio":...} replies prefixed by torn mid-stream
                  // binary pixel bytes or boot noise instead of discarding the handshake line.
                  const keyIdx = firstLine.lastIndexOf('"os_studio"');
                  const braceIdx = firstLine.lastIndexOf('{', keyIdx);
                  const embeddedSuffix = braceIdx >= 0 ? firstLine.slice(braceIdx).trim() : '';
                  if (embeddedSuffix && parseStudioAnnouncement(embeddedSuffix) !== null) {
                    buffer = embeddedSuffix + buffer.slice(firstDelim);
                    awaitingLineSync = false;
                    dropPreDelim = false;
                  }
                }
              }
            }

            const synced = syncSerialFrameStream(buffer, dropPreDelim);
            const justSynchronized = awaitingLineSync && synced.synchronized;
            awaitingLineSync = !synced.synchronized;
            buffer = synced.remainder;

            if (justSynchronized && dropPreDelim) {
              // Never leak discarded pre-sync fragment bytes into post-sync raw chunks
              pendingRawChunks = synced.frames.length > 0 || synced.remainder.length > 0 ? [cleanTextBytes] : [];
              pendingRawLen = pendingRawChunks.length > 0 ? cleanTextBytes.length : 0;
            }

            if (synced.frames.length > 0) {
              const frameRaw = synced.remainder.length === 0 ? takePendingRaw() : value;
              if (opts.onData) {
                for (const frame of synced.frames) {
                  opts.onData(frame, false, frameRaw);
                }
              }
            }

            if (buffer.length > 0) {
              if (shouldFlushUnframedBuffer(buffer)) {
                awaitingLineSync = false;
                flushRemainderNow();
              } else {
                scheduleIdleFlush();
              }
            }
          }
        }
      }
    } catch (err: unknown) {
      if (isExpectedReaderReleaseError(err, opts.shouldContinue())) {
        terminatedReported = true;
        return;
      }
      if (isDeviceLostError(err)) {
        terminatedReported = true;
        opts.stopReading();
        opts.onDeviceLost?.();
        return;
      }
      if (isRecoverableSerialReadError(err)) {
        consecutiveRecoverableErrors += 1;
        recoveringFromRxError = true;
        const errMsg =
          err instanceof Error && err.message
            ? err.message
            : String(err || 'Transient serial read error');
        opts.onRecoverableErrorCount?.(consecutiveRecoverableErrors, errMsg);
        if (consecutiveRecoverableErrors <= MAX_CONSECUTIVE_RECOVERABLE_ERRORS) {
          if (
            consecutiveRecoverableErrors >= TRANSIENT_ERROR_DISPLAY_THRESHOLD &&
            !reportedTransientError
          ) {
            reportedTransientError = true;
            opts.onTransientError?.(errMsg);
          }
          shouldRetryAfterError = true;
        } else {
          terminatedReported = true;
          opts.stopReading();
          opts.onFatalError?.(errMsg);
          return;
        }
      } else {
        const errMsg =
          err instanceof Error && err.message ? err.message : String(err || 'Error reading data');
        terminatedReported = true;
        opts.stopReading();
        opts.onFatalError?.(errMsg);
        return;
      }
    } finally {
      clearIdleTimer();
      if (reader) {
        try {
          reader.releaseLock();
        } catch {
          // Ignore if already unlocked
        }
        reader = null;
      }
      opts.onReaderChanged(null);
    }

    if (streamEndedCleanly) {
      break;
    }

    if (shouldRetryAfterError && opts.shouldContinue()) {
      const waitMs =
        consecutiveRecoverableErrors <= 10
          ? RECOVERABLE_RETRY_DELAY_MS
          : RECOVERABLE_BACKOFF_DELAY_MS;
      await retryDelay(waitMs);
      // In Chromium/Edge Web Serial, `port.readable` can be transiently null right after a
      // FramingError before the underlying pipe resets; poll briefly so recovery doesn't abort.
      let readableWaitTries = 0;
      while (
        !opts.port.readable &&
        opts.shouldContinue() &&
        readableWaitTries < MAX_READABLE_RECOVERY_POLLS
      ) {
        readableWaitTries += 1;
        await retryDelay(RECOVERABLE_RETRY_DELAY_MS);
      }
    }
  }

  if (!terminatedReported && opts.shouldContinue()) {
    opts.stopReading();
    opts.onFatalError?.('USB serial stream closed unexpectedly');
  }
}
