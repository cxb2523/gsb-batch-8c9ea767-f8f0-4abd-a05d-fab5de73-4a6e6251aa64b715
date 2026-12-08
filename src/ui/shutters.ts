// The triptych's shutters, driven entirely inside the WebGL2 post pass (src/engine/post.ts):
// a single eased fold value 0 (three colour panels) .. 1 (the two grisaille wings tile the
// centre panel) is pushed to u_fold every frame. The shader derives the wing coverage rects
// from u_panels and uses those same rects for the mask test and the wing paint, so the
// centre scene can never leak past a wing edge at any point of the ~0.6 s transition.
//
// The controller is re-entrant: every click flips the target and retargets the tween from
// the current fold, so five clicks within a second settle at the same state as one click
// (an odd number of toggles closes, an even one opens) with no stale mask.
import { WingAtlas } from '../engine/wingAtlas.ts';
import type { Rect } from '../world.ts';
import type { Camera } from '../engine/camera.ts';
import type { Post } from '../engine/post.ts';
import type { Scene } from '../scene.ts';

const SWING_MS = 600; // the requested continuous transition is about 0.6 s
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

export type ShutterState = 'open' | 'closing' | 'closed' | 'opening';

export class Shutters {
  camera: Camera;
  post: Post;
  scene: Scene;
  C: Rect; // the centre panel, inside the frame (world px, inset matches post.ts)
  L: { x0: number; x1: number }; // the left wing's span
  R: { x0: number; x1: number }; // the right wing's span
  atlas: WingAtlas;
  state: ShutterState;
  target: 0 | 1; // 0 = open layout, 1 = shut
  fold: number; // current eased value (mirrored to post.fold)
  strokeView: boolean;
  onSettle: ((closed: boolean) => void) | null;
  private t0 = 0;
  private from = 0;
  private to: 0 | 1 = 0;
  private running = false;
  private idleResolvers: (() => void)[] = [];
  private reduceMotion: boolean;

  constructor({ camera, post, scene }: { camera: Camera; post: Post; scene: Scene }) {
    this.camera = camera;
    this.post = post;
    this.scene = scene;
    const inset = 140; // matches the frame inset in post.ts
    const [eden, centre, hell] = scene.panels;
    this.C = { x0: centre.x0 + inset, y0: centre.y0 + inset, x1: centre.x1 - inset, y1: centre.y1 - inset };
    this.L = { x0: eden.x0 + inset, x1: eden.x1 - inset };
    this.R = { x0: hell.x0 + inset, x1: hell.x1 - inset };
    this.atlas = new WingAtlas();
    this.state = 'open';
    this.target = 0;
    this.fold = 0;
    this.strokeView = false;
    this.onSettle = null;
    this.reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Paint the independent grisaille atlas as soon as the app starts; a failure (missing or
    // blocked data) is contained in WingAtlas and the shader keeps the correct gray mask.
    void this.atlas.load((canvas) => this.post.setWingCanvas(canvas));
  }

  get busy(): boolean { return this.state === 'closing' || this.state === 'opening'; }
  get strokes(): number { return this.atlas.drawn; }
  get wingReady(): boolean { return this.atlas.ready; }

  // Flip the target and start (or retarget) the fold tween. The returned promise resolves
  // when the controller next settles; every outstanding await shares that final settle, so
  // rapid toggles cannot leave a promise or a half-finished transition behind.
  toggle(): Promise<void> {
    this.target = this.target === 1 ? 0 : 1;
    this.startTween(this.target);
    return new Promise<void>((resolve) => { this.idleResolvers.push(resolve); });
  }

  private startTween(to: 0 | 1): void {
    this.state = to === 1 ? 'closing' : 'opening';
    this.from = this.fold;
    this.to = to;
    this.t0 = performance.now();
    this.running = true;
  }

  // Advance the fold from the main frame loop (src/main.ts). Wall-clock based, so it stays
  // correct if frames are skipped; retargeting restarts from the value currently on screen.
  frame(): void {
    if (!this.running) return;
    const now = performance.now();
    const u = this.reduceMotion ? 1 : Math.min(1, (now - this.t0) / SWING_MS);
    const e = ease(u);
    this.fold = this.from + (this.to - this.from) * e;
    this.post.fold = this.fold;
    if (u < 1) return;

    this.fold = this.to;
    this.post.fold = this.to;
    this.post.hideWings = this.to;
    this.running = false;
    this.state = this.to === 1 ? 'closed' : 'open';
    // Reframe the fixed frame's opening to the centre panel once shut (the closed exterior
    // is explorable like the rest), and back to the whole triptych when open. The fold is
    // exactly at its endpoint and the shader covers/restores the same rects, so the switch
    // is pixel-consistent.
    if (this.to === 1) this.camera.setFramed(this.C);
    else this.camera.setFramed(this.camera.painting);

    const resolvers = this.idleResolvers;
    this.idleResolvers = [];
    for (const resolve of resolvers) resolve();
    this.onSettle?.(this.state === 'closed');
  }

  // The Strokes panel switch also repaints the exterior atlas in stroke colours.
  async setStrokeView(on: boolean): Promise<void> {
    this.strokeView = on;
    this.post.wingGray = on ? 0 : 1;
    await this.atlas.setStrokeView(on, (canvas) => this.post.setWingCanvas(canvas));
  }
}
