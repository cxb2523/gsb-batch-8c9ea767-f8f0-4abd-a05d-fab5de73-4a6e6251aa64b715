import '@fontsource/kristi/400.css';
import '@fontsource/caveat/latin-500.css';
import { wavedash } from './wavedash.js';

const q = new URLSearchParams(location.search);

// Paper-pool test surface, available in every view (including the flat
// galleries). Same-tier/same-tone lookups return the same canvas; after
// releasePapers() the pool rebuilds from fixed seeds, pixel-for-pixel.
const paperHook = await import('./draw/paper.js');
window.__paper = {
  TIERS: paperHook.TIERS,
  tierForSize: paperHook.tierForSize,
  papers: paperHook.papers,
  paperFor: paperHook.paperFor,
  release: paperHook.releasePapers,
  same(a, b) { return a === b; },
  identical(a, b) {
    if (a === b) return true;
    if (!a || !b || a.width !== b.width || a.height !== b.height) return false;
    const x = a.getContext('2d').getImageData(0, 0, a.width, a.height).data;
    const y = b.getContext('2d').getImageData(0, 0, b.width, b.height).data;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  },
};

// world-taste's browser check looks for its hook the moment the page has
// loaded, long before the world exists, so a placeholder goes up straight away
let worldIsReady;
window.__worldTaste = { ready: new Promise((r) => { worldIsReady = r; }), cameras: [] };
if (q.has('gallery')) {
  const { showGallery } = await import('./gallery.js');
  await showGallery(q.get('gallery') || 'land');
  wavedash.ready();
} else {
  // the loader is small and goes up first; the game arrives behind it
  const { papers } = await import('./draw/paper.js');
  document.documentElement.style.setProperty('--scrap', `url(${papers('small').get('pale').toDataURL()})`);
  const { Loader } = await import('./loader.js');
  const loader = new Loader();
  if (import.meta.env.DEV || q.has('debug')) window.__inkLoader = loader;
  loader.set(0.02);
  const { boot } = await import('./game.js');
  // boot calls wavedash.ready() once the world is drawing; if boot fails, still
  // lift Wavedash's loading screen so the page is not stuck behind it
  try { await boot(q, loader, worldIsReady); } finally { wavedash.ready(); }
}
