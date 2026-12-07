/**
 * A single-flight requestAnimationFrame loop.
 *
 * The component used to manage its own `rafId`, which made it possible for a
 * frame that was already running to schedule a second loop while a
 * visibility/motion handler scheduled another. This loop owns the only
 * pending frame id and tokens each request, so:
 *
 * - `start()` is idempotent: a second call while a frame is pending is a no-op.
 * - `stop()` always cancels the pending frame.
 * - a stale callback (queued before a stop/restart) is ignored by token.
 * - `onFrame` returning `false` stops the loop without scheduling another.
 * - restarting resets the timestamp baseline, so the first frame after a
 *   resume has delta 0 and the simulation continues from where it left off
 *   instead of jumping (or replaying) the hidden interval.
 */

export interface FrameLoopOptions {
  request: (callback: FrameRequestCallback) => number
  cancel: (id: number) => void
  /** Advance one frame; return `false` to stop the loop after this frame. */
  onFrame: (deltaMs: number) => boolean
  /** Called whenever the loop stops — explicitly or because `onFrame`
   * returned `false` — so owners can mirror `running` into reactive state. */
  onStop?: () => void
}

export interface FrameLoop {
  start(): void
  stop(): void
  /** True while a frame is pending or executing. */
  readonly running: boolean
}

export function createFrameLoop(opts: FrameLoopOptions): FrameLoop {
  let pending: number | null = null
  let active = false
  let lastTs: number | null = null
  // Every request gets a fresh token; a callback carrying an older token is
  // stale (it was cancelled, but the browser may still have it queued).
  let token = 0
  let activeToken = 0

  function schedule(): void {
    // Capture the token now, not when the callback runs: a callback queued
    // before a stop/restart must be recognised as stale by its own token.
    const myToken = ++token
    activeToken = myToken
    pending = opts.request((ts) => tick(myToken, ts))
  }

  function tick(myToken: number, ts: number): void {
    if (!active || myToken !== activeToken) return
    pending = null
    const delta = lastTs === null ? 0 : Math.max(0, ts - lastTs)
    lastTs = ts
    if (!opts.onFrame(delta)) {
      stop()
      return
    }
    // `onFrame` may itself have stopped or restarted the loop; only schedule
    // when it left the loop running with nothing pending.
    if (active && pending === null) schedule()
  }

  function stop(): void {
    const wasActive = active
    active = false
    activeToken = 0
    lastTs = null
    if (pending !== null) {
      opts.cancel(pending)
      pending = null
    }
    if (wasActive) opts.onStop?.()
  }

  function start(): void {
    if (active) return
    active = true
    lastTs = null
    schedule()
  }

  return {
    start,
    stop,
    get running() {
      return active
    },
  }
}
