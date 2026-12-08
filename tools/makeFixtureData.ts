// Generates deterministic procedural brush-stroke pyramids in the exact .bin layout the
// browser painters consume (src/shared/strokeModel.ts RECORD_BYTES records, tile-local
// level coordinates). This is a fixture/stand-in generator for checkouts that do not have
// the scan-derived data (public/data/** is gitignored):
//   - exterior: the grisaille "Creation" wing atlas (public/data/exterior/strokes, z0..3,
//     EXT_W x EXT_H) — every stroke is achromatic gray, so the closed wings show a gray
//     painted image through the real STROKE_FS pipeline;
//   - interior: coarse colour levels z0..2 (public/data/strokes) so the open triptych has
//     the three coloured panels for pixel-level verification.
// It never writes a photograph: every pixel on screen is still painted from stroke records.
// Usage: node tools/makeFixtureData.ts [exterior|interior|all]
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeStrokes, type Stroke } from '../src/shared/strokeModel.ts';
import { levelTiles, TILE } from '../src/world.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_EXT = path.join(root, 'public/data/exterior/strokes');
const OUT_INT = path.join(root, 'public/data/strokes');

// Deterministic PRNG so the generated atlas is stable across runs.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ri = (r: () => number, a: number, b: number) => a + r() * (b - a);
const clamp255 = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
function gray(r: () => number, v: number, spread = 6): [number, number, number] {
  const g = clamp255(v + ri(r, -spread, spread));
  return [g, g, g];
}
function stroke(s: Partial<Stroke> & { cx: number; cy: number }): Stroke {
  return {
    angle: 0, len: 20, bend: 0, width: 10,
    r: 128, g: 128, b: 128, alpha: 0.3, seed: Math.floor(Math.random() * 16),
    ...s,
  };
}

// ---------------------------------------------------------------- exterior grisaille
const EXT_W = 1402, EXT_H = 1700, EXT_ZMAX = 3;

function buildExteriorDesign(): Stroke[] {
  const r = rng(20261208);
  const out: Stroke[] = [];
  const add = (s: Partial<Stroke> & { cx: number; cy: number }) => out.push(stroke(s));

  // 1) sky wash: broad horizontal gray strokes, light at the top
  for (let n = 0; n < 760; n++) {
    const y = ri(r, 20, 640);
    const top = 1 - y / 640; // 1 at the very top
    const g = 150 + top * 52 + ri(r, -12, 12);
    const [cr, cg, cb] = gray(r, g, 4);
    add({ cx: ri(r, -60, EXT_W + 60), cy: y, angle: ri(r, -0.08, 0.08), len: ri(r, 260, 900), bend: ri(r, -0.12, 0.12), width: ri(r, 50, 170), r: cr, g: cg, b: cb, alpha: ri(r, 0.05, 0.12), seed: Math.floor(r() * 16) });
  }
  // 2) soft cloud clusters
  for (let c = 0; c < 26; c++) {
    const ccx = ri(r, 60, EXT_W - 60), ccy = ri(r, 90, 560), rad = ri(r, 60, 190);
    for (let n = 0; n < 26; n++) {
      const a = r() * Math.PI * 2, d = Math.sqrt(r()) * rad;
      const [cr, cg, cb] = gray(r, ri(r, 196, 228), 5);
      add({ cx: ccx + Math.cos(a) * d, cy: ccy + Math.sin(a) * d * 0.5, angle: ri(r, -0.3, 0.3), len: ri(r, 70, 260), bend: ri(r, -0.5, 0.5), width: ri(r, 16, 64), r: cr, g: cg, b: cb, alpha: ri(r, 0.08, 0.2), seed: Math.floor(r() * 16) });
    }
  }
  // 3) the Creation globe, centred on the split between the wings
  const GX = 701, GY = 905, GR = 545;
  for (let n = 0; n < 1500; n++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r()) * GR;
    const x = GX + Math.cos(a) * d, y = GY + Math.sin(a) * d;
    const nx = (x - GX) / GR, ny = (y - GY) / GR;
    const lam = Math.max(0, Math.min(1, 0.55 + 0.55 * (-nx * 0.45 - ny * 0.65)));
    const [cr, cg, cb] = gray(r, 88 + 96 * lam + ri(r, -14, 14), 5);
    add({ cx: x, cy: y, angle: ri(r, 0, Math.PI), len: ri(r, 30, 150), bend: ri(r, -0.35, 0.35), width: ri(r, 12, 44), r: cr, g: cg, b: cb, alpha: ri(r, 0.1, 0.26), seed: Math.floor(r() * 16) });
  }
  // globe rim and limb shadow (curved arcs)
  for (let n = 0; n < 220; n++) {
    const a = r() * Math.PI * 2;
    const x = GX + Math.cos(a) * GR * ri(r, 0.96, 1.02), y = GY + Math.sin(a) * GR * ri(r, 0.96, 1.02);
    const tangent = a + Math.PI / 2;
    const [cr, cg, cb] = gray(r, ri(r, 48, 92), 6);
    add({ cx: x, cy: y, angle: tangent, len: ri(r, 60, 240), bend: ri(r, 0.5, 1.1) * (r() < 0.5 ? -1 : 1), width: ri(r, 8, 26), r: cr, g: cg, b: cb, alpha: ri(r, 0.2, 0.4), seed: Math.floor(r() * 16) });
  }
  // land masses inside the globe
  for (let c = 0; c < 16; c++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r()) * GR * 0.8;
    const ccx = GX + Math.cos(a) * d, ccy = GY + Math.sin(a) * d, rad = ri(r, 40, 130);
    for (let n = 0; n < 60; n++) {
      const aa = r() * Math.PI * 2, dd = Math.sqrt(r()) * rad;
      const [cr, cg, cb] = gray(r, ri(r, 62, 112), 8);
      add({ cx: ccx + Math.cos(aa) * dd, cy: ccy + Math.sin(aa) * dd * 0.8, angle: ri(r, 0, Math.PI), len: ri(r, 16, 80), bend: ri(r, -0.6, 0.6), width: ri(r, 5, 22), r: cr, g: cg, b: cb, alpha: ri(r, 0.16, 0.38), seed: Math.floor(r() * 16) });
    }
  }
  // upper-left highlight on the sphere
  for (let n = 0; n < 130; n++) {
    const a = ri(r, Math.PI * 0.9, Math.PI * 1.55);
    const rr = GR * ri(r, 0.55, 0.95);
    const [cr, cg, cb] = gray(r, ri(r, 196, 226), 4);
    add({ cx: GX + Math.cos(a) * rr, cy: GY + Math.sin(a) * rr, angle: a + Math.PI / 2, len: ri(r, 30, 130), bend: ri(r, 0.2, 0.7), width: ri(r, 6, 20), r: cr, g: cg, b: cb, alpha: ri(r, 0.12, 0.28), seed: Math.floor(r() * 16) });
  }
  // 4) dark sea / earth band at the bottom with horizontal wave strokes
  for (let n = 0; n < 980; n++) {
    const y = ri(r, 1380, EXT_H + 20);
    const dark = r() < 0.55;
    const [cr, cg, cb] = gray(r, dark ? ri(r, 42, 82) : ri(r, 110, 168), 8);
    add({ cx: ri(r, -80, EXT_W + 80), cy: y, angle: ri(r, -0.06, 0.06), len: ri(r, 120, 520), bend: ri(r, -0.18, 0.18), width: ri(r, 5, 26), r: cr, g: cg, b: cb, alpha: ri(r, 0.14, 0.4), seed: Math.floor(r() * 16) });
  }
  // rocky silhouettes at the globe's base and corners
  for (let n = 0; n < 320; n++) {
    const side = r() < 0.5 ? ri(r, 0, 320) : ri(r, EXT_W - 320, EXT_W);
    const [cr, cg, cb] = gray(r, ri(r, 38, 72), 6);
    add({ cx: side, cy: ri(r, 1180, 1620), angle: ri(r, -0.5, 0.5), len: ri(r, 40, 200), bend: ri(r, -0.4, 0.4), width: ri(r, 10, 40), r: cr, g: cg, b: cb, alpha: ri(r, 0.2, 0.45), seed: Math.floor(r() * 16) });
  }
  // 5) fine bristle texture over the whole panel
  for (let n = 0; n < 2600; n++) {
    const [cr, cg, cb] = gray(r, ri(r, 46, 222), 10);
    add({ cx: ri(r, 0, EXT_W), cy: ri(r, 0, EXT_H), angle: ri(r, 0, Math.PI), len: ri(r, 8, 70), bend: ri(r, -0.25, 0.25), width: ri(r, 1.4, 5), r: cr, g: cg, b: cb, alpha: ri(r, 0.1, 0.32), seed: Math.floor(r() * 16) });
  }
  return out;
}

// Write a design (source-space strokes) as a z-pyramid of tile-local .bin files.
function writePyramid(design: Stroke[], outDir: string, w: number, h: number, zMax: number, zBase: number): number {
  let files = 0, records = 0;
  for (let z = 0; z <= zMax; z++) {
    const s = Math.pow(2, z - zBase); // level px per source/world px
    const lw = Math.ceil(w * s), lh = Math.ceil(h * s);
    const nx = Math.ceil(lw / TILE), ny = Math.ceil(lh / TILE);
    for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
      const local: Stroke[] = [];
      for (const d of design) {
        const lx = d.cx * s - tx * TILE;
        const ly = d.cy * s - ty * TILE;
        // assign by transformed centre to this tile
        const gx = Math.floor((d.cx * s) / TILE), gy = Math.floor((d.cy * s) / TILE);
        if (gx !== tx || gy !== ty) continue;
        local.push({ ...d, cx: lx, cy: ly, width: Math.max(0.4, d.width * s), len: Math.max(0.5, d.len * s) });
      }
      const dir = path.join(outDir, String(z));
      mkdirSync(dir, { recursive: true });
      const buf = encodeStrokes(local);
      writeFileSync(path.join(dir, `${tx}_${ty}.bin`), buf);
      files++; records += local.length;
    }
  }
  return files;
}

function makeExterior(): void {
  const design = buildExteriorDesign();
  const files = writePyramid(design, OUT_EXT, EXT_W, EXT_H, EXT_ZMAX, EXT_ZMAX);
  console.log(`exterior: ${design.length} design strokes -> ${files} bin files under ${path.relative(root, OUT_EXT)}`);
}

// ---------------------------------------------------------------- interior fixture
interface PanelDef { id: string; x0: number; y0: number; x1: number; y1: number; palette: [number, number, number][]; accent: [number, number, number][] }

function buildInteriorDesign(): Stroke[] {
  const r = rng(77123);
  const out: Stroke[] = [];
  const add = (s: Partial<Stroke> & { cx: number; cy: number }) => out.push(stroke(s));
  const panels: PanelDef[] = [
    { // Eden: light sky, green garden, dark foliage, blue pond
      id: 'eden', x0: 992, y0: 992, x1: 36640, y1: 88128,
      palette: [[158, 196, 202], [122, 168, 150], [96, 142, 74], [62, 110, 52], [40, 82, 40]],
      accent: [[70, 120, 170], [206, 190, 150], [190, 90, 70]],
    },
    { // Centre: warm sky, rich greens, colourful figures, the blue Pool of Youth
      id: 'garden', x0: 37600, y0: 992, x1: 118944, y1: 88128,
      palette: [[216, 202, 163], [178, 178, 120], [111, 154, 68], [63, 112, 49], [42, 84, 40]],
      accent: [[181, 64, 47], [58, 95, 158], [201, 162, 75], [232, 226, 205], [150, 60, 120]],
    },
    { // Hell: dark ground, fire oranges and reds, black forms
      id: 'hell', x0: 119904, y0: 992, x1: 155552, y1: 88128,
      palette: [[42, 20, 16], [74, 28, 18], [120, 44, 22], [170, 70, 24], [214, 120, 40]],
      accent: [[242, 177, 61], [224, 123, 42], [30, 26, 34], [90, 40, 60]],
    },
  ];
  for (const p of panels) {
    const pw = p.x1 - p.x0, ph = p.y1 - p.y0;
    // broad field washes, colour banded by height
    for (let n = 0; n < 1500; n++) {
      const y = ri(r, p.y0, p.y1);
      const t = (y - p.y0) / ph;
      const band = Math.min(p.palette.length - 1, Math.floor(t * p.palette.length + ri(r, -0.6, 0.6)));
      const base = p.palette[Math.max(0, Math.min(p.palette.length - 1, band))];
      const j = ri(r, -14, 14);
      add({ cx: ri(r, p.x0 - 400, p.x1 + 400), cy: y, angle: ri(r, -0.1, 0.1), len: ri(r, 1200, 6000), bend: ri(r, -0.1, 0.1), width: ri(r, 300, 1400), r: clamp255(base[0] + j), g: clamp255(base[1] + j), b: clamp255(base[2] + j), alpha: ri(r, 0.18, 0.42), seed: Math.floor(r() * 16) });
    }
    // mid-size painterly patches in the panel's colours
    for (let n = 0; n < 1400; n++) {
      const base = p.palette[Math.floor(r() * p.palette.length)];
      const j = ri(r, -22, 22);
      add({ cx: ri(r, p.x0, p.x1), cy: ri(r, p.y0, p.y1), angle: ri(r, 0, Math.PI), len: ri(r, 120, 900), bend: ri(r, -0.4, 0.4), width: ri(r, 40, 220), r: clamp255(base[0] + j), g: clamp255(base[1] + j), b: clamp255(base[2] + j), alpha: ri(r, 0.2, 0.5), seed: Math.floor(r() * 16) });
    }
    // accent strokes: figures / water / fire
    for (let n = 0; n < 900; n++) {
      const base = p.accent[Math.floor(r() * p.accent.length)];
      const j = ri(r, -18, 18);
      add({ cx: ri(r, p.x0 + 200, p.x1 - 200), cy: ri(r, p.y0 + 200, p.y1 - 200), angle: ri(r, 0, Math.PI), len: ri(r, 30, 260), bend: ri(r, -0.5, 0.5), width: ri(r, 8, 70), r: clamp255(base[0] + j), g: clamp255(base[1] + j), b: clamp255(base[2] + j), alpha: ri(r, 0.3, 0.7), seed: Math.floor(r() * 16) });
    }
    // fine texture
    for (let n = 0; n < 1600; n++) {
      const base = p.palette[Math.floor(r() * p.palette.length)];
      add({ cx: ri(r, p.x0, p.x1), cy: ri(r, p.y0, p.y1), angle: ri(r, 0, Math.PI), len: ri(r, 10, 120), bend: ri(r, -0.2, 0.2), width: ri(r, 3, 14), r: base[0], g: base[1], b: base[2], alpha: ri(r, 0.15, 0.4), seed: Math.floor(r() * 16) });
    }
  }
  return out;
}

function makeInterior(): void {
  const design = buildInteriorDesign();
  // interior pyramid base levels z0..2 (MAX_Z=9 is the source-scan level)
  const files = writePyramidInterior(design);
  console.log(`interior: ${design.length} design strokes -> ${files} bin files under ${path.relative(root, OUT_INT)}`);
}

// Same pyramid write as writePyramid but with the interior level scale 2^(z-9) and the
// world dimensions from src/world.ts (tile enumeration must match levelTiles()).
function writePyramidInterior(design: Stroke[]): number {
  let files = 0;
  const W = 156547, H = 89116, ZMAX = 2, ZBASE = 9;
  for (let z = 0; z <= ZMAX; z++) {
    const s = Math.pow(2, z - ZBASE);
    const { nx, ny } = levelTiles(z);
    for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
      const local: Stroke[] = [];
      for (const d of design) {
        const gx = Math.floor((d.cx * s) / TILE), gy = Math.floor((d.cy * s) / TILE);
        if (gx !== tx || gy !== ty) continue;
        local.push({ ...d, cx: d.cx * s - tx * TILE, cy: d.cy * s - ty * TILE, width: Math.max(0.3, d.width * s), len: Math.max(0.4, d.len * s) });
      }
      const dir = path.join(OUT_INT, String(z));
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, `${tx}_${ty}.bin`), encodeStrokes(local));
      files++;
    }
  }
  return files;
}

const mode = process.argv[2] || 'all';
if (mode === 'exterior' || mode === 'all') makeExterior();
if (mode === 'interior' || mode === 'all') makeInterior();
