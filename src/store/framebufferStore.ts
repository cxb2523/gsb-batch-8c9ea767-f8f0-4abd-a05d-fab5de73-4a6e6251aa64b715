import {
  type PixelData,
  type CanvasViewMode,
  type ResolutionPreset,
  RESOLUTION_PRESETS,
  getCoreHeatmapRgb,
} from '../lib/framebuffer.ts';

export interface FramebufferState {
  resolution: ResolutionPreset;
  viewMode: CanvasViewMode;
  zoom: '1x' | '2x' | '4x' | 'fit';
  pixelCount: number;
  activeCoreCount: number;
  fps: number;
  throughput: number;
  isDirty: boolean;
  activeCores: Set<number>;
  pixelsMap: Map<number, PixelData>;
}

class FramebufferStore {
  private userSelectedResolution = false;

  public state: FramebufferState = {
    resolution: RESOLUTION_PRESETS[0], // 160x120
    viewMode: 'rgb',
    zoom: 'fit',
    pixelCount: 0,
    activeCoreCount: 0,
    fps: 0,
    throughput: 0,
    isDirty: false,
    activeCores: new Set<number>(),
    pixelsMap: new Map<number, PixelData>(),
  };

  private listeners: Set<() => void> = new Set();
  private fpsCounter = 0;
  private lastFpsTime = Date.now();

  constructor() {
    if (typeof window !== 'undefined') {
      window.setInterval(() => {
        const now = Date.now();
        const dt = (now - this.lastFpsTime) / 1000;
        if (dt >= 1.0) {
          this.state.throughput = Math.round(this.fpsCounter / dt);
          this.fpsCounter = 0;
          this.lastFpsTime = now;
          this.notify();
        }
      }, 1000);
    }
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }

  public setResolution(res: ResolutionPreset, manual = true): void {
    this.userSelectedResolution = manual;
    this.applyResolution(res);
  }

  /**
   * Applies a new framebuffer geometry, preserving every pixel that still falls
   * inside the new coordinate space. Pixels are re-keyed against the new width
   * (row-major index) so lookups such as getPixelAt() stay valid, while
   * out-of-bounds pixels are dropped. Counters mirror the retained pixels.
   */
  private applyResolution(res: ResolutionPreset): void {
    const changed =
      this.state.resolution.width !== res.width ||
      this.state.resolution.height !== res.height;

    this.state.resolution = res;
    this.rekeyPixels(res.width, res.height);

    if (changed) {
      this.state.isDirty = true;
    }
    this.notify();
  }

  private rekeyPixels(width: number, height: number): void {
    const current = this.state.pixelsMap;
    if (current.size === 0) {
      this.state.activeCores = new Set<number>();
      this.state.pixelCount = 0;
      this.state.activeCoreCount = 0;
      return;
    }

    const kept = new Map<number, PixelData>();
    const cores = new Set<number>();
    current.forEach((p) => {
      if (p.x >= 0 && p.x < width && p.y >= 0 && p.y < height) {
        kept.set(p.y * width + p.x, p);
        cores.add(p.coreId);
      }
    });

    this.state.pixelsMap = kept;
    this.state.activeCores = cores;
    this.state.pixelCount = kept.size;
    this.state.activeCoreCount = cores.size;
  }

  public applyStudioResolutionPreset(res: ResolutionPreset): boolean {
    if (this.userSelectedResolution) return false;
    if (
      this.state.resolution.width === res.width &&
      this.state.resolution.height === res.height
    ) {
      return false;
    }
    this.applyResolution(res);
    return true;
  }

  public resetStudioResolutionAuto(): void {
    this.userSelectedResolution = false;
    this.applyStudioResolutionPreset(RESOLUTION_PRESETS[0]);
  }

  public setViewMode(mode: CanvasViewMode): void {
    this.state.viewMode = mode;
    this.state.isDirty = true;
    this.notify();
  }

  public setZoom(zoom: '1x' | '2x' | '4x' | 'fit'): void {
    this.state.zoom = zoom;
    this.notify();
  }

  public putPixels(pixels: PixelData[]): void {
    this.ingestPixels(pixels);
  }

  public getPixelAt(x: number, y: number): PixelData | null {
    const { width, height } = this.state.resolution;
    if (x < 0 || x >= width || y < 0 || y >= height) return null;
    return this.state.pixelsMap.get(y * width + x) || null;
  }

  public ingestPixels(pixels: PixelData[]): void {
    if (pixels.length === 0) return;
    const { width, height } = this.state.resolution;
    const map = this.state.pixelsMap;
    const cores = this.state.activeCores;

    let added = 0;
    for (let i = 0; i < pixels.length; i++) {
      const p = pixels[i];
      if (p.x >= 0 && p.x < width && p.y >= 0 && p.y < height) {
        const key = p.y * width + p.x;
        map.set(key, p);
        cores.add(p.coreId);
        added++;
      }
    }

    if (added > 0) {
      this.fpsCounter += added;
      this.state.pixelCount = map.size;
      this.state.activeCoreCount = cores.size;
      this.state.isDirty = true;
      this.notify();
    }
  }

  public renderToCanvas(canvas: HTMLCanvasElement): void {
    const { width, height } = this.state.resolution;

    // Keep the backing store in lockstep with the active resolution. Resizing
    // a canvas clears it, so this must happen before the context is acquired
    // and before the pixel blit below.
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const imgData = ctx.createImageData(width, height);
    const data = imgData.data;

    // Dark slate metallic background (15, 20, 28, 255)
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 15;
      data[i + 1] = 20;
      data[i + 2] = 28;
      data[i + 3] = 255;
    }

    const isRgb = this.state.viewMode === 'rgb';
    this.state.pixelsMap.forEach((p) => {
      if (p.x >= 0 && p.x < width && p.y >= 0 && p.y < height) {
        const idx = (p.y * width + p.x) * 4;
        if (isRgb) {
          data[idx] = p.r;
          data[idx + 1] = p.g;
          data[idx + 2] = p.b;
          data[idx + 3] = 255;
        } else {
          const [hr, hg, hb] = getCoreHeatmapRgb(p.coreId);
          data[idx] = hr;
          data[idx + 1] = hg;
          data[idx + 2] = hb;
          data[idx + 3] = 255;
        }
      }
    });

    ctx.putImageData(imgData, 0, 0);
    this.state.isDirty = false;
  }

  public clear(): void {
    this.state.pixelsMap.clear();
    this.state.activeCores.clear();
    this.state.pixelCount = 0;
    this.state.activeCoreCount = 0;
    this.state.throughput = 0;
    this.state.isDirty = true;
    this.notify();
  }
}

export const framebufferStore = new FramebufferStore();
