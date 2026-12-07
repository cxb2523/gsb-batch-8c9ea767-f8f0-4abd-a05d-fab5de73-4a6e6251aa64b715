import { describe, expect, it, vi } from 'vitest'
import { createFrameLoop } from '~/utils/intrusion/frame-loop'

/** A controllable requestAnimationFrame: callbacks are queued until `flush`
 * runs them with a supplied timestamp, like the browser's frame scheduler. */
function harness() {
  let nextId = 1
  const queued = new Map<number, FrameRequestCallback>()
  const request = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++
    queued.set(id, cb)
    return id
  })
  const cancel = vi.fn((id: number) => {
    queued.delete(id)
  })
  function flush(ts: number): void {
    const callbacks = [...queued.values()]
    queued.clear()
    for (const cb of callbacks) cb(ts)
  }
  return { request, cancel, flush, queued }
}

describe('createFrameLoop', () => {
  it('is single-flight: a second start() while running schedules nothing', () => {
    const h = harness()
    const loop = createFrameLoop({ request: h.request, cancel: h.cancel, onFrame: () => true })
    loop.start()
    expect(h.request).toHaveBeenCalledTimes(1)
    loop.start()
    loop.start()
    expect(h.request).toHaveBeenCalledTimes(1)
    expect(loop.running).toBe(true)
    loop.stop()
  })

  it('stop() cancels the one pending frame and reports not running', () => {
    const h = harness()
    const loop = createFrameLoop({ request: h.request, cancel: h.cancel, onFrame: () => true })
    loop.start()
    expect(loop.running).toBe(true)
    loop.stop()
    expect(h.cancel).toHaveBeenCalledTimes(1)
    expect(loop.running).toBe(false)
    // Stopping again must not double-cancel or fire callbacks.
    loop.stop()
    expect(h.cancel).toHaveBeenCalledTimes(1)
  })

  it('ignores a stale callback queued before a stop/restart', () => {
    const h = harness()
    const frames: number[] = []
    const loop = createFrameLoop({
      request: h.request,
      cancel: h.cancel,
      onFrame: () => {
        frames.push(1)
        return true
      },
    })
    loop.start()
    const stale = [...h.queued.values()][0]!
    // Restart while a frame is pending; the previous callback is now stale.
    loop.stop()
    loop.start()
    stale(0)
    expect(frames).toHaveLength(0)
    expect(h.request).toHaveBeenCalledTimes(2)
    loop.stop()
  })

  it('passes delta 0 on the first frame and real deltas afterwards', () => {
    const h = harness()
    const deltas: number[] = []
    const loop = createFrameLoop({
      request: h.request,
      cancel: h.cancel,
      onFrame: (d) => {
        deltas.push(d)
        return deltas.length < 3
      },
    })
    loop.start()
    h.flush(1000)
    h.flush(1033)
    h.flush(1066)
    expect(deltas).toEqual([0, 33, 33])
    expect(loop.running).toBe(false)
  })

  it('restart resets the timestamp baseline, so resume does not jump the gap', () => {
    const h = harness()
    const deltas: number[] = []
    const loop = createFrameLoop({
      request: h.request,
      cancel: h.cancel,
      onFrame: (d) => {
        deltas.push(d)
        return true
      },
    })
    loop.start()
    h.flush(500)
    loop.stop()
    loop.start()
    // The browser clock moved on while stopped; the first resumed frame
    // must report 0, not the hidden interval.
    h.flush(5000)
    expect(deltas).toEqual([0, 0])
    loop.stop()
  })

  it('onFrame returning false stops the loop without another request', () => {
    const h = harness()
    const onStop = vi.fn()
    const loop = createFrameLoop({
      request: h.request,
      cancel: h.cancel,
      onStop,
      onFrame: () => false,
    })
    loop.start()
    h.flush(0)
    expect(loop.running).toBe(false)
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(h.request).toHaveBeenCalledTimes(1) // no follow-up frame
  })

  it('never leaves two pending frames after interleaved start/stop', () => {
    const h = harness()
    const loop = createFrameLoop({ request: h.request, cancel: h.cancel, onFrame: () => true })
    loop.start()
    loop.stop()
    loop.start()
    loop.stop()
    loop.start()
    expect(h.queued.size).toBe(1)
    loop.stop()
    expect(h.queued.size).toBe(0)
  })
})
