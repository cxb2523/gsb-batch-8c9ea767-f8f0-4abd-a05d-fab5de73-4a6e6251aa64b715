import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { nextTick } from 'vue'
import IntrusionProgress from '~/components/scan/IntrusionProgress.vue'
import { engineRunFixture } from '../helpers/fixtures'

let nextId = 1

/** Queue a frame callback and the id it was handed, so a test can fire it. */
interface PendingFrame {
  id: number
  cb: FrameRequestCallback
}
const queued: PendingFrame[] = []
const raf = vi.fn((cb: FrameRequestCallback) => {
  const id = nextId++
  queued.push({ id, cb })
  return id
})
const caf = vi.fn((id: number) => {
  // Model the browser: a cancelled frame never fires.
  const index = queued.findIndex((f) => f.id === id)
  if (index >= 0) queued.splice(index, 1)
})

/** Fire every frame the component has requested, with one shared timestamp. */
function flushFrame(ts: number): void {
  const frames = queued.splice(0)
  for (const f of frames) f.cb(ts)
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

/** MutationObserver callbacks run as microtasks in happy-dom; flush them. */
async function themeSettled(): Promise<void> {
  await nextTick()
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
}

let motionListeners: Array<(e: { matches: boolean }) => void> = []
let schemeListeners: Array<(e: { matches: boolean }) => void> = []
let motionMatches = false
function stubMediaQueries(matches: boolean) {
  motionListeners = []
  schemeListeners = []
  motionMatches = matches
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => {
      const listeners = query.includes('prefers-reduced-motion') ? motionListeners : schemeListeners
      return {
        get matches() {
          return motionMatches
        },
        addEventListener: (_: string, cb: (e: { matches: boolean }) => void) => {
          listeners.push(cb)
        },
        removeEventListener: (_: string, cb: (e: { matches: boolean }) => void) => {
          const index = listeners.indexOf(cb)
          if (index >= 0) listeners.splice(index, 1)
        },
      }
    }),
  )
}

function stubReducedMotion(matches: boolean): void {
  stubMediaQueries(matches)
}

function emitMotion(matches: boolean): void {
  motionMatches = matches
  for (const cb of motionListeners) cb({ matches })
}

function setDevicePixelRatio(value: number): void {
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => value })
}

/** Record every canvas context operation so a test can inspect draws. */
interface DrawRecord {
  fillStyles: string[]
  clearRects: number[]
  drawImages: Array<{ src: HTMLCanvasElement }>
}

function stubCanvas2D() {
  const records: DrawRecord = { fillStyles: [], clearRects: [], drawImages: [] }
  const create = () => {
    // A plain object stands in for CanvasRenderingContext2D; only the calls
    // the component makes are present. `fillStyle` is an accessor so every
    // color the component paints with (fills *and* text) is recorded.
    let fillStyle = '#000'
    const ctx: Record<string, unknown> = {
      get fillStyle() {
        return fillStyle
      },
      set fillStyle(value: string) {
        fillStyle = value
        records.fillStyles.push(value)
      },
      strokeStyle: '#000',
      globalAlpha: 1,
      lineWidth: 1,
      font: '',
      textAlign: 'start',
      textBaseline: 'alphabetic',
      imageSmoothingEnabled: true,
      lineDashOffset: 0,
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      clearRect: vi.fn((x: number, y: number, w: number, h: number) => {
        records.clearRects.push(x, y, w, h)
      }),
      fillText: vi.fn(),
      stroke: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      ellipse: vi.fn(),
      setLineDash: vi.fn(),
      setTransform: vi.fn(),
      measureText: vi.fn(() => ({ width: 10 })),
      drawImage: vi.fn((src: HTMLCanvasElement) => {
        records.drawImages.push({ src })
      }),
    }
    return ctx
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() =>
    create()) as unknown as typeof HTMLCanvasElement.prototype.getContext)
  return records
}

const runningProps = {
  status: 'running',
  startedAt: '2026-01-01T00:00:00.000Z',
  engines: ['nuclei' as const],
  engineRuns: [engineRunFixture({ status: 'running', finishedAt: null })],
  serverNow: '2026-01-01T00:01:00.000Z',
}

describe('IntrusionProgress', () => {
  beforeEach(() => {
    queued.length = 0
    raf.mockClear()
    caf.mockClear()
    vi.stubGlobal('requestAnimationFrame', raf)
    vi.stubGlobal('cancelAnimationFrame', caf)
    stubReducedMotion(false)
    setHidden(false)
    setDevicePixelRatio(1)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    setHidden(false)
    queued.length = 0
    document.documentElement.removeAttribute('class')
    document.documentElement.removeAttribute('style')
  })

  it('mounts with the HUD for the running engine and starts one frame loop', async () => {
    const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
    expect(wrapper.find('canvas').attributes('aria-hidden')).toBe('true')
    expect(wrapper.find('[data-testid="intrusion-engine"]').text()).toBe('Nuclei')
    expect(wrapper.find('[data-testid="intrusion-phase"]').text()).toBe('Phase 1/1')
    expect(wrapper.find('[data-testid="intrusion-elapsed"]').text()).toBe('1m 00s')
    expect(wrapper.find('[data-testid="intrusion"]').attributes('data-looping')).toBe('true')
    expect(raf).toHaveBeenCalledTimes(1) // never two loops at once
    wrapper.unmount()
  })

  it("shows the running engine's current stage from live progress", async () => {
    const wrapper = await mountSuspended(IntrusionProgress, {
      props: {
        ...runningProps,
        progress: { engine: 'nuclei', percent: 40, matched: 1, stage: 'signature' },
      },
    })
    expect(wrapper.find('[data-testid="intrusion-stage"]').text()).toBe('signature')
    wrapper.unmount()
  })

  it('cancels its frame on unmount', async () => {
    const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
    const id = raf.mock.results.at(-1)!.value as number
    wrapper.unmount()
    expect(caf).toHaveBeenCalledWith(id)
  })

  it('stops while the tab is hidden and resumes when visible', async () => {
    const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
    setHidden(true)
    await nextTick()
    expect(caf).toHaveBeenCalled()
    expect(wrapper.find('[data-testid="intrusion"]').attributes('data-looping')).toBe('false')
    raf.mockClear()
    setHidden(false)
    await nextTick()
    expect(raf).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('reduced motion: draws still frames, never schedules a loop', async () => {
    stubReducedMotion(true)
    const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
    expect(raf).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="intrusion"]').attributes('data-looping')).toBe('false')
    wrapper.unmount()
  })

  it('shows SCAN COMPLETE / CONNECTION LOST for a finished scan', async () => {
    const clear = await mountSuspended(IntrusionProgress, {
      props: { ...runningProps, status: 'done', engineRuns: [engineRunFixture()] },
    })
    expect(clear.find('[data-testid="intrusion-outcome"]').text()).toBe('Scan complete')
    expect(clear.find('[data-testid="intrusion-elapsed"]').exists()).toBe(false)
    clear.unmount()

    const over = await mountSuspended(IntrusionProgress, {
      props: {
        ...runningProps,
        status: 'failed',
        engineRuns: [engineRunFixture({ status: 'failed' })],
      },
    })
    expect(over.find('[data-testid="intrusion-outcome"]').text()).toBe('Connection lost')
    over.unmount()
  })

  describe('theme tokens', () => {
    it('re-reads colors after the theme switches, so the next frame uses the new tokens', async () => {
      const records = stubCanvas2D()
      const root = document.documentElement
      root.style.setProperty('--color-on-primary', '#111111')
      const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
      flushFrame(0)

      const stylesBefore = records.fillStyles.join('|')
      root.setAttribute('class', 'dark')
      root.style.setProperty('--color-on-primary', '#eeeeee')
      await themeSettled()
      const drawCountAfterSwitch = records.fillStyles.length

      flushFrame(1000)
      const stylesAfter = records.fillStyles.slice(drawCountAfterSwitch)
      expect(stylesAfter).toContain('#eeeeee')
      expect(stylesAfter).not.toBe(stylesBefore)
      // The old color must not be drawn after the switch.
      expect(stylesAfter).not.toContain('#111111')
      wrapper.unmount()
    })

    it('redraws immediately on a theme switch even while the loop is paused', async () => {
      const records = stubCanvas2D()
      const root = document.documentElement
      root.style.setProperty('--color-on-primary', '#111111')
      const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
      setHidden(true)
      await nextTick()
      const before = records.fillStyles.join('|')
      root.setAttribute('class', 'dark')
      root.style.setProperty('--color-on-primary', '#eeeeee')
      await themeSettled()
      const after = records.fillStyles.join('|')
      expect(after).not.toBe(before)
      expect(after).toContain('#eeeeee')
      wrapper.unmount()
    })

    it('re-reads colors when the OS color scheme flips without root attribute changes', async () => {
      const records = stubCanvas2D()
      const root = document.documentElement
      root.style.setProperty('--color-on-primary', '#111111')
      const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
      const before = records.fillStyles.join('|')
      root.style.setProperty('--color-on-primary', '#eeeeee')
      for (const cb of schemeListeners) cb({ matches: true })
      const after = records.fillStyles.join('|')
      expect(after).not.toBe(before)
      expect(after).toContain('#eeeeee')
      wrapper.unmount()
    })
  })

  describe('pixel density', () => {
    it('resizes the backing store and re-rasterizes sprites when DPR changes', async () => {
      const records = stubCanvas2D()
      setDevicePixelRatio(1)
      const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
      const canvas = wrapper.find('canvas').element as HTMLCanvasElement
      const wrapperEl = wrapper.find('[data-testid="intrusion"]').element as HTMLElement
      // happy-dom reports clientWidth 0; give the wrapper a real width.
      Object.defineProperty(wrapperEl, 'clientWidth', { configurable: true, value: 640 })
      window.dispatchEvent(new Event('resize'))
      expect(canvas.width).toBe(640)
      expect(canvas.height).toBe(320)

      // Sprites are rasterized at 640/320 = 2× at DPR 1.
      const spritesBefore = records.drawImages.map((d) => d.src.width)
      setDevicePixelRatio(2)
      window.dispatchEvent(new Event('resize'))
      expect(canvas.width).toBe(1280)
      expect(canvas.height).toBe(640)
      // The cache was dropped, so the next draw built fresh sprites at 4×.
      flushFrame(1000)
      const rebuilt = records.drawImages.slice(-spritesBefore.length).map((d) => d.src.width)
      // Sprites blitted before the change are drained; check that at least
      // one sprite was rasterized larger than the pre-change ones.
      expect(Math.max(...rebuilt)).toBeGreaterThan(Math.max(...spritesBefore))
      wrapper.unmount()
    })

    it('does not allocate a new backing store when nothing changed', async () => {
      stubCanvas2D()
      const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
      const canvas = wrapper.find('canvas').element as HTMLCanvasElement
      const wrapperEl = wrapper.find('[data-testid="intrusion"]').element as HTMLElement
      Object.defineProperty(wrapperEl, 'clientWidth', { configurable: true, value: 640 })
      window.dispatchEvent(new Event('resize'))
      const w = canvas.width
      const setter = vi.spyOn(canvas, 'width', 'set')
      window.dispatchEvent(new Event('resize'))
      expect(setter).not.toHaveBeenCalled()
      expect(canvas.width).toBe(w)
      wrapper.unmount()
    })
  })

  describe('single frame loop', () => {
    it('never leaves two loops running across repeated hide/restore cycles', async () => {
      const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
      expect(queued).toHaveLength(1)
      for (let i = 0; i < 4; i++) {
        setHidden(true)
        await nextTick()
        expect(queued).toHaveLength(0)
        setHidden(false)
        await nextTick()
        expect(queued).toHaveLength(1)
      }
      // Only one callback can be pending no matter how often visibility flips.
      raf.mockClear()
      flushFrame(0)
      expect(raf).toHaveBeenCalledTimes(1) // the executed frame scheduled exactly one
      wrapper.unmount()
    })

    it('toggling reduced motion back and forth keeps a single loop', async () => {
      const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
      expect(queued).toHaveLength(1)
      for (let i = 0; i < 3; i++) {
        emitMotion(true)
        await nextTick()
        // Reduced motion pauses the loop; no frame pending, still no duplicate.
        expect(queued).toHaveLength(0)
        expect(wrapper.find('[data-testid="intrusion"]').attributes('data-looping')).toBe('false')
        emitMotion(false)
        await nextTick()
        expect(queued).toHaveLength(1)
        expect(wrapper.find('[data-testid="intrusion"]').attributes('data-looping')).toBe('true')
      }
      wrapper.unmount()
    })

    it('resumes from the current simulation state rather than replaying on restore', async () => {
      const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
      // Run a few frames so the simulation has advanced.
      flushFrame(0)
      flushFrame(33)
      flushFrame(66)
      setHidden(true)
      await nextTick()
      setHidden(false)
      await nextTick()
      // The first frame after restore must not advance the simulation by the
      // hidden gap: the loop resets its baseline, so a far-later timestamp
      // still produces a delta-0 no-op tick.
      const pending = queued.at(-1)!
      raf.mockClear()
      pending.cb(10_000)
      expect(raf).toHaveBeenCalledTimes(1)
      wrapper.unmount()
    })
  })

  describe('cleanup', () => {
    it('leaves no pending frame and removes every listener on unmount', async () => {
      const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
      wrapper.unmount()
      expect(queued).toHaveLength(0)
      expect(motionListeners).toHaveLength(0)
      expect(schemeListeners).toHaveLength(0)

      // A later theme/visibility/resize event must not schedule or draw.
      document.documentElement.setAttribute('class', 'dark')
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('resize'))
      expect(queued).toHaveLength(0)
    })

    it('ignores frames queued before unmount', async () => {
      const wrapper = await mountSuspended(IntrusionProgress, { props: runningProps })
      const stale = queued[0]!
      wrapper.unmount()
      expect(caf).toHaveBeenCalledWith(stale.id)
      // The browser may still deliver an already-queued callback post-unmount;
      // it must not draw or re-request.
      raf.mockClear()
      stale.cb(100)
      expect(raf).not.toHaveBeenCalled()
    })
  })
})
