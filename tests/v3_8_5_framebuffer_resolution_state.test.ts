import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RESOLUTION_PRESETS, type PixelData } from '../src/lib/framebuffer.ts';
import { framebufferStore } from '../src/store/framebufferStore.ts';

const PRESET_160 = RESOLUTION_PRESETS[0]; // 160x120
const PRESET_80 = RESOLUTION_PRESETS[1]; // 80x60
const PRESET_320 = RESOLUTION_PRESETS[2]; // 320x240

const pixel = (x: number, y: number, coreId = 0, r = 255): PixelData => ({
  x,
  y,
  r,
  g: 0,
  b: 0,
  coreId,
});

interface FakeCanvas {
  width: number;
  height: number;
  getContext: (kind: string) => any;
}

function makeFakeCanvas(width = 0, height = 0): { canvas: FakeCanvas; readback: () => Uint8ClampedArray } {
  let last: Uint8ClampedArray = new Uint8ClampedArray(0);
  const ctx = {
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (img: { data: Uint8ClampedArray }) => {
      last = img.data;
    },
  };
  return {
    canvas: {
      width,
      height,
      getContext: () => ctx,
    },
    readback: () => last,
  };
}

function resetStore(): void {
  framebufferStore.clear();
  framebufferStore.resetStudioResolutionAuto();
  framebufferStore.setResolution(PRESET_160, false);
  framebufferStore.setViewMode('rgb');
}

function countersAreConsistent(): boolean {
  const s = framebufferStore.state;
  return (
    s.pixelCount === s.pixelsMap.size &&
    s.activeCoreCount === s.activeCores.size &&
    [...s.pixelsMap.values()].every((p) => s.activeCores.has(p.coreId))
  );
}

describe('v3.8.5 Framebuffer resolution state chain', () => {
  it('manual resolution change preserves in-bounds pixels, rekeys against the new width, and drops out-of-bounds pixels', () => {
    resetStore();

    // 80x60 pixels blended with one that only fits the 160x120 frame.
    framebufferStore.ingestPixels([
      pixel(10, 5, 1),
      pixel(79, 59, 2),
      pixel(10, 100, 3), // y >= 60 -> out of bounds after shrink
      pixel(159, 0, 4), // x >= 80 -> out of bounds after shrink
    ]);
    assert.equal(framebufferStore.state.pixelCount, 4);
    assert.equal(framebufferStore.state.activeCoreCount, 4);

    framebufferStore.setResolution(PRESET_80);

    const s = framebufferStore.state;
    assert.equal(s.resolution.width, 80);
    assert.equal(s.resolution.height, 60);
    assert.equal(s.pixelCount, 2, 'only in-bounds pixels survive');
    assert.equal(s.pixelsMap.size, 2);
    assert.equal(s.activeCoreCount, 2, 'cores must follow retained pixels');
    assert.deepEqual([...s.activeCores].sort((a, b) => a - b), [1, 2]);

    // Keys are rebuilt against the new width (y * newWidth + x), not the old one.
    const p = s.pixelsMap.get(59 * 80 + 79);
    assert.ok(p && p.coreId === 2, 'bottom-right pixel must be rekeyed at new width');
    assert.equal(s.pixelsMap.get(5 * 80 + 10)?.coreId, 1);
    assert.equal(s.pixelsMap.has(100 * 80 + 10), false);
    assert.equal(s.pixelsMap.has(0 * 80 + 159), false);
    assert.equal(countersAreConsistent(), true);

    // Old-coordinate lookups must not expose stale pixels.
    assert.equal(framebufferStore.getPixelAt(10, 100), null);
    assert.equal(framebufferStore.getPixelAt(159, 0), null);
    assert.equal(framebufferStore.getPixelAt(10, 5)?.coreId, 1);

    // Fill rate derives from the retained count against the new area.
    const fill = s.pixelCount / (s.resolution.width * s.resolution.height);
    assert.equal(fill, 2 / (80 * 60));
  });

  it('automatic studio preset change follows the same retain/rekey path as manual switching', () => {
    resetStore();

    framebufferStore.ingestPixels([
      pixel(70, 50, 7),
      pixel(120, 110, 8),
      pixel(2, 2, 9),
    ]);
    const before = framebufferStore.state.pixelCount;
    assert.equal(before, 3);

    assert.equal(framebufferStore.applyStudioResolutionPreset(PRESET_80), true);

    const s = framebufferStore.state;
    assert.equal(s.resolution.width, 80);
    assert.equal(s.pixelCount, 2, 'only (70,50) and (2,2) fit inside 80x60');
    assert.equal(s.activeCoreCount, 2);
    assert.deepEqual([...s.activeCores].sort((a, b) => a - b), [7, 9]);
    assert.equal(s.pixelsMap.get(50 * 80 + 70)?.coreId, 7);
    assert.equal(s.pixelsMap.get(2 * 80 + 2)?.coreId, 9);
    assert.equal(s.pixelsMap.has(110 * 80 + 120), false);
    assert.equal(countersAreConsistent(), true);
    assert.equal(framebufferStore.state.isDirty, true, 'a geometry change dirties the canvas');

    // Returning to a larger preset does not resurrect discarded pixels.
    assert.equal(framebufferStore.applyStudioResolutionPreset(PRESET_320), true);
    assert.equal(framebufferStore.state.pixelCount, 2);
    assert.equal(framebufferStore.state.pixelsMap.get(50 * 320 + 70)?.coreId, 7);
    assert.equal(framebufferStore.state.pixelsMap.has(110 * 320 + 120), false);
  });

  it('pixels received after a switch are stored in the new frame and hover lookups follow the active resolution', () => {
    resetStore();
    framebufferStore.setResolution(PRESET_80);
    framebufferStore.ingestPixels([pixel(79, 59, 5, 10), pixel(160, 10, 6)]);

    const s = framebufferStore.state;
    assert.equal(s.pixelCount, 1, 'pixels outside the active resolution are discarded on ingest');
    assert.equal(framebufferStore.getPixelAt(79, 59)?.r, 10);
    assert.equal(framebufferStore.getPixelAt(160, 10), null);
    assert.equal(framebufferStore.getPixelAt(-1, 0), null);
  });

  it('manual selection outranks automatic presets; resetting auto restores preset following and converges to the default size', () => {
    resetStore();

    // Manual selection wins.
    framebufferStore.setResolution(PRESET_320);
    assert.equal(framebufferStore.applyStudioResolutionPreset(PRESET_80), false);
    assert.equal(framebufferStore.state.resolution.width, 320);

    // Reset auto re-enables preset following and snaps to the default 160x120,
    // while preserving pixels that still fit.
    framebufferStore.ingestPixels([pixel(100, 90, 3), pixel(300, 220, 4)]);
    framebufferStore.resetStudioResolutionAuto();
    assert.equal(framebufferStore.state.resolution.width, PRESET_160.width);
    assert.equal(framebufferStore.state.resolution.height, PRESET_160.height);
    assert.equal(framebufferStore.state.pixelCount, 1);
    assert.equal(framebufferStore.state.pixelsMap.get(90 * 160 + 100)?.coreId, 3);

    // After the reset, subsequent auto presets take effect again.
    assert.equal(framebufferStore.applyStudioResolutionPreset(PRESET_80), true);
    assert.equal(framebufferStore.state.resolution.width, 80);
  });

  it('redraw follows geometry and view-mode changes and clears the dirty flag after painting', () => {
    resetStore();
    framebufferStore.ingestPixels([pixel(10, 5, 1)]);

    const { canvas, readback } = makeFakeCanvas(160, 120);
    framebufferStore.setViewMode('heatmap');
    assert.equal(framebufferStore.state.isDirty, true);
    framebufferStore.renderToCanvas(canvas as unknown as HTMLCanvasElement);
    assert.equal(framebufferStore.state.isDirty, false, 'render must clear the dirty flag');

    // The backing store must match the active resolution on every draw. In
    // heatmap mode the pixel colour comes from the core palette, not RGB.
    framebufferStore.setViewMode('rgb');
    framebufferStore.renderToCanvas(canvas as unknown as HTMLCanvasElement);
    assert.equal(readback()[(5 * 160 + 10) * 4], 255);

    framebufferStore.setResolution(PRESET_80);
    assert.equal(framebufferStore.state.isDirty, true);
    framebufferStore.renderToCanvas(canvas as unknown as HTMLCanvasElement);
    assert.equal(canvas.width, 80);
    assert.equal(canvas.height, 60);
    assert.equal(framebufferStore.state.isDirty, false);

    const rgb = readback();
    const idx = (5 * 80 + 10) * 4;
    assert.equal(rgb[idx], 255);
    assert.equal(rgb[idx + 1], 0);
    assert.equal(rgb[idx + 2], 0);
    // Background where no pixel exists.
    assert.equal(rgb[(0 * 80 + 0) * 4], 15);

    // Switching back to RGB repaints immediately (dirty set by setViewMode).
    framebufferStore.setViewMode('rgb');
    framebufferStore.renderToCanvas(canvas as unknown as HTMLCanvasElement);
    assert.equal(readback()[(5 * 80 + 10) * 4], 255);
    assert.equal(framebufferStore.state.isDirty, false);
  });

  it('CanvasWidget preserves in-bounds pixels and repaints after a manual resolution switch', () => {
    const src = fs.readFileSync(
      path.resolve('src/components/widgets/CanvasWidget.tsx'),
      'utf8'
    );
    // The old path cleared the cache and deferred a blank repaint; the unified
    // path retains, rekeys, and repaints after the React commit.
    assert.ok(!src.includes('setTimeout(() => renderCanvas'), 'no deferred blank repaint');
    assert.ok(src.includes('applyResolution(matched)'));
    assert.ok(src.includes('kept.set(p.y * next.width + p.x, p)'));
    assert.ok(src.includes('canvas.width !== res.width'));
    assert.ok(src.includes('}, [resolution, viewMode, renderCanvas]);'));
  });

  it('FramebufferTab repaints on resolution/view-mode changes and only draws when dirty or geometrically stale', () => {
    const src = fs.readFileSync(
      path.resolve('src/features/framebuffer/FramebufferTab.tsx'),
      'utf8'
    );
    // Render loop is gated by the dirty flag...
    assert.ok(src.includes('framebufferStore.state.isDirty'));
    // ...and recovers if the canvas backing store drifted from the resolution.
    assert.ok(src.includes('canvas.width !== width'));
    assert.ok(src.includes('canvas.height !== height'));
    // A dedicated effect repaints on geometry/view-mode change.
    assert.ok(src.includes('}, [isActive, resolution, viewMode]);'));
    // Hover readout is recomputed against the new frame and drops stale coords.
    assert.ok(src.includes('setHoverInfo((prev)'));
    assert.ok(src.includes('framebufferStore.getPixelAt(prev.x, prev.y)'));
  });
});
