// The wings' independent brush atlas: the grisaille "Creation of the World" exterior,
// painted from its own stroke pyramid (public/data/exterior/strokes) with the same GPU
// stroke painter as the interior. The offscreen GL canvas is vertically flipped by the
// stroke shader's clip mapping, so we blit it upright into a 2D canvas that Post uploads
// as u_wing. A missing or blocked atlas is a normal state, not an error: ready stays false
// and the post shader paints a solid neutral-gray wing behind the exact same coverage mask.
import { ExteriorPainter, EXT_W } from './exteriorPainter.ts';

// Mid gray ground for the grisaille: the strokes themselves are all achromatic.
const GRAY_GROUND: readonly [number, number, number] = [128, 128, 128];

export class WingAtlas {
  painter: ExteriorPainter | null = null;
  canvas: HTMLCanvasElement | null = null; // the upright atlas uploaded to Post
  ready = false;
  failed = false;
  strokeView = false;

  get drawn(): number { return this.painter ? this.painter.drawn : 0; }

  // Load, paint every stroke and build the upright atlas. `publish` uploads the canvas
  // into the Post GL context; it is called once the atlas is fully painted (and again for
  // stroke-view repaints). Never throws: failure is reported via `ready`.
  async load(publish: (canvas: HTMLCanvasElement) => void): Promise<void> {
    try {
      const painter = new ExteriorPainter(EXT_W * 2, GRAY_GROUND); // 2x source resolution
      this.painter = painter;
      await painter.load();
      painter.strokeView = this.strokeView;
      painter.paintTo(1);
      this.canvas = this.upright(painter);
      publish(this.canvas);
      this.ready = true;
    } catch (err) {
      this.failed = true;
      this.ready = false;
      console.warn('[shutters] wing stroke atlas unavailable; using solid gray fallback', err);
    }
  }

  // Repaint in stroke-view mode (each stroke in its own colour) or back to the grisaille.
  async setStrokeView(on: boolean, publish: (canvas: HTMLCanvasElement) => void): Promise<void> {
    this.strokeView = on;
    const painter = this.painter;
    if (!painter || !this.ready) return;
    painter.reset();
    painter.strokeView = on;
    painter.paintTo(1);
    this.canvas = this.upright(painter);
    publish(this.canvas);
  }

  // Copy the whole exterior GL canvas (both wings side by side) flipped upright.
  private upright(painter: ExteriorPainter): HTMLCanvasElement {
    const src = painter.canvas;
    const out = document.createElement('canvas');
    out.width = src.width;
    out.height = src.height;
    const ctx = out.getContext('2d')!;
    painter.blit(ctx, 0, EXT_W, 0, 0, out.width, out.height);
    return out;
  }

  dispose(): void {
    this.painter?.dispose();
    this.painter = null;
    this.canvas = null;
    this.ready = false;
  }
}
