/*
 * Headless acceptance tests — no browser, no camera, no network.
 *
 * Run:
 *   "C:\Program Files\nodejs\node.exe" tests/node-runner.js
 *
 * It loads the production script.js inside a vm sandbox fed with the stubs
 * from stubs.js, then drives the pipeline with fabricated landmarks and
 * synthetic theme/resize/visibility events.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Stubs = require("./stubs");

const SCRIPT_PATH = path.join(__dirname, "..", "script.js");
const productionSource = fs.readFileSync(SCRIPT_PATH, "utf8");

/* ---------------------------------- TAP-ish framework ------------------- */

let passed = 0;
let failed = 0;
const failures = [];

function ok(condition, message) {
  if (condition) {
    passed += 1;
    console.log(`  ok - ${message}`);
  } else {
    failed += 1;
    failures.push(message);
    console.log(`  NOT OK - ${message}`);
  }
}

function equal(actual, expected, message) {
  ok(actual === expected, `${message} (expected ${expected}, got ${actual})`);
}

function group(name) {
  console.log(`\n# ${name}`);
}

/* ----------------------------- sandbox construction --------------------- */

function buildSandbox(environmentOptions) {
  const env = Stubs.createNodeEnvironment(environmentOptions);
  const three = Stubs.createThreeStubs();
  const mediaPipe = Stubs.createMediaPipeStubs();

  const sandbox = {
    console,
    Math,
    Promise,
    Float32Array,
    Set,
    Array,
    Object,
    Boolean,
    Number,
    String,

    window: env.window,
    document: env.document,

    // Bare rAF calls inside script.js resolve to the window implementation.
    requestAnimationFrame: env.window.requestAnimationFrame.bind(env.window),
    cancelAnimationFrame: env.window.cancelAnimationFrame.bind(env.window),

    THREE: three.THREE,
    ...mediaPipe.globals
  };

  vm.createContext(sandbox);

  return { env, three, mediaPipe, sandbox };
}

function loadProduction(sandbox) {
  const contextScript = new vm.Script(productionSource, { filename: "script.js" });
  contextScript.runInContext(sandbox);
}

const LIGHT = { particle: 0x000000, connector: "#000000ff", landmark: "#ffffffff" };
const DARK = { particle: 0xffffff, connector: "#ffffffff", landmark: "#000000ff" };

/* ================================================================ GROUP A */

group("A. Initial state follows the theme toggle");

{
  const { env, sandbox } = buildSandbox();
  loadProduction(sandbox);

  const api = sandbox.window.__handParticles;

  ok(Boolean(api), "debug API exposed on window for offline driving");
  equal(api.isBlackTheme(), false, "light theme active initially (toggle unchecked)");
  equal(api.material.color.hex, LIGHT.particle, "particles initialized with light-theme color");
  equal(api.getColors().connector, LIGHT.connector, "connector palette resolves to light theme");
  equal(api.getColors().landmark, LIGHT.landmark, "landmark palette resolves to light theme");
  equal(env.sandbox, undefined, "sanity: no stray globals");
}

/* ================================================================ GROUP B */

group("B. Theme switch recolors particles immediately and survives later frames");

{
  const { env, sandbox } = buildSandbox();
  loadProduction(sandbox);

  const api = sandbox.window.__handParticles;
  const { themeToggle } = env.elements;

  // Switch to black theme.
  themeToggle.checked = true;
  themeToggle.dispatch("change");

  equal(api.isBlackTheme(), true, "black theme reported after toggle");
  equal(api.material.color.hex, DARK.particle, "particle material recolored synchronously on change");

  // A later hand result must not revert the particle palette.
  api.sendFakeResults(Stubs.buildFakeLandmarks());
  equal(api.material.color.hex, DARK.particle, "particle color still dark after a new hand frame");

  // Switch back to light.
  themeToggle.checked = false;
  themeToggle.dispatch("change");

  equal(api.material.color.hex, LIGHT.particle, "particles return to light color on toggle back");
}

/* ================================================================ GROUP C */

group("C. Displayed skeleton recolors immediately, no waiting for next result");

{
  const { env, sandbox } = buildSandbox();
  loadProduction(sandbox);

  const api = sandbox.window.__handParticles;
  const { themeToggle, cameraCanvas } = env.elements;
  const ctx = env.contextSpy;
  const hand = Stubs.buildFakeLandmarks({ pinchDistance: 0.3 });

  // First hand result under light theme.
  api.sendFakeResults(hand);

  equal(cameraCanvas.width, 640, "overlay backing store matched video width");
  equal(cameraCanvas.height, 480, "overlay backing store matched video height");

  equal(ctx.strokeStyle, LIGHT.connector, "connectors drawn with light theme on first frame");
  equal(ctx.fillStyle, LIGHT.landmark, "landmarks drawn with light theme on first frame");

  // Capture call counts, then switch theme without sending a new frame.
  const callsBefore = ctx.calls.length;
  themeToggle.checked = true;
  themeToggle.dispatch("change");

  ok(ctx.calls.length > callsBefore, "change handler repainted the overlay synchronously");
  equal(ctx.strokeStyle, DARK.connector, "connectors repainted dark without a new hand result");
  equal(ctx.fillStyle, DARK.landmark, "landmarks repainted dark without a new hand result");

  // Clear must happen before any stroke/fill within the repaint (no stale frame shown).
  const repaintSlice = ctx.calls.slice(callsBefore);
  const clearIndex = repaintSlice.findIndex(call => call.type === "clearRect");
  const strokeIndex = repaintSlice.findIndex(call => call.type === "stroke");
  const fillIndex = repaintSlice.findIndex(call => call.type === "fill");

  ok(clearIndex !== -1 && clearIndex < strokeIndex && strokeIndex < fillIndex,
    "repaint order is clear -> connectors -> landmarks (no old-color residue window)");
}

/* ================================================================ GROUP D */

group("D. First hand result after a switch already uses the new palette");

{
  const env1 = Stubs.createNodeEnvironment();
  const three1 = Stubs.createThreeStubs();
  const mp1 = Stubs.createMediaPipeStubs();
  const sandbox1 = vm.createContext({
    console, Math, Promise, Float32Array, Set, Array, Object, Boolean, Number, String,
    window: env1.window, document: env1.document,
    requestAnimationFrame: env1.window.requestAnimationFrame.bind(env1.window),
    cancelAnimationFrame: env1.window.cancelAnimationFrame.bind(env1.window),
    THREE: three1.THREE, ...mp1.globals
  });
  new vm.Script(productionSource, { filename: "script.js" }).runInContext(sandbox1);

  const api1 = sandbox1.window.__handParticles;

  // Toggle BEFORE any frame, while no hand has ever been detected.
  env1.elements.themeToggle.checked = true;
  env1.elements.themeToggle.dispatch("change");

  equal(api1.material.color.hex, DARK.particle, "particles dark before the first frame");

  api1.sendFakeResults(Stubs.buildFakeLandmarks());

  equal(env1.contextSpy.strokeStyle, DARK.connector, "first-ever skeleton frame uses dark connectors");
  equal(env1.contextSpy.fillStyle, DARK.landmark, "first-ever skeleton frame uses dark landmarks");
}

{
  // Toggle while camera exists but the current frame contains no hand.
  const { env, sandbox } = buildSandbox();
  loadProduction(sandbox);

  const api = sandbox.window.__handParticles;
  const { themeToggle } = env.elements;

  api.sendFakeResults(Stubs.buildFakeLandmarks());
  api.sendFakeResults([]); // hand leaves the frame

  equal(api.getState().lastLandmarks, null, "no-hand frame clears stored landmarks");

  themeToggle.checked = true;
  themeToggle.dispatch("change");

  // The next frame with a hand must already be dark.
  api.sendFakeResults(Stubs.buildFakeLandmarks());

  equal(env.contextSpy.strokeStyle, DARK.connector, "connectors dark on first hand frame after switch");
  equal(env.contextSpy.fillStyle, DARK.landmark, "landmarks dark on first hand frame after switch");

  // And empty results after a switch must not throw and must clear the canvas.
  const before = env.contextSpy.calls.length;
  themeToggle.checked = false;
  themeToggle.dispatch("change");
  api.sendFakeResults([]);

  ok(env.contextSpy.calls.length > before, "empty result still triggers a clear/repaint cycle");
  equal(api.getState().lastLandmarks, null, "landmarks remain cleared after empty result");
}

/* ================================================================ GROUP E */

group("E. Resize keeps canvases and pixel ratios in sync, without listener buildup");

{
  const { env, three, sandbox } = buildSandbox();
  loadProduction(sandbox);

  const renderer = three.instances[0];
  const { cameraCanvas, video } = env.elements;

  equal(three.instances.length, 1, "exactly one WebGL renderer created");
  equal(env.window.listenerCount("resize"), 1, "exactly one resize listener registered");

  // Simulate moving the window to a HiDPI screen and resizing.
  env.window.innerWidth = 800;
  env.window.innerHeight = 600;
  env.window.devicePixelRatio = 2;
  env.window.dispatch("resize");

  equal(renderer.width, 800, "renderer width updated on resize");
  equal(renderer.height, 600, "renderer height updated on resize");
  equal(renderer.pixelRatio, 2, "renderer pixel ratio re-synced on resize");
  equal(cameraCanvas.width, video.videoWidth, "camera overlay still matches video width after resize");
  equal(cameraCanvas.height, video.videoHeight, "camera overlay still matches video height after resize");

  // Repeated resizes must not accumulate listeners or renderers.
  env.window.dispatch("resize");
  env.window.dispatch("resize");

  equal(env.window.listenerCount("resize"), 1, "resize listener count stays at one");
  equal(three.instances.length, 1, "no additional renderer created after repeated resizes");
}

{
  // Before the camera produces a frame, the overlay must use the container
  // size scaled by the device pixel ratio instead of a zero-sized buffer.
  const { env, three, sandbox } = buildSandbox({ videoReady: false, devicePixelRatio: 2 });
  loadProduction(sandbox);

  const { cameraCanvas } = env.elements;

  equal(cameraCanvas.width, 600, "no-video overlay width = container width * DPR");
  equal(cameraCanvas.height, 450, "no-video overlay height = container height * DPR");

  env.window.devicePixelRatio = 3;
  env.window.dispatch("resize");

  equal(cameraCanvas.width, 900, "overlay width re-synced when DPR changes before camera start");
  equal(cameraCanvas.height, 675, "overlay height re-synced when DPR changes before camera start");
}

/* ================================================================ GROUP F */

group("F. Visibility changes pause/resume one loop and re-sync sizes");

{
  const { env, three, sandbox } = buildSandbox();
  loadProduction(sandbox);

  const api = sandbox.window.__handParticles;
  const renderer = three.instances[0];

  equal(env.document.listenerCount("visibilitychange"), 1, "one visibilitychange listener registered");
  ok(api.isThreeLoopRunning(), "render loop running while visible");

  const framesBefore = renderer.renderCount;
  env.flushAnimationFrames();
  ok(renderer.renderCount > framesBefore, "animation frames invoke renderer.render");

  // Hide the page.
  env.document.hidden = true;
  env.document.dispatch("visibilitychange");

  ok(!api.isThreeLoopRunning(), "render loop stopped while hidden");
  equal(env.scheduledFrameCount(), 0, "no animation frame remains scheduled while hidden");

  const rendersWhileHidden = renderer.renderCount;
  env.flushAnimationFrames();
  equal(renderer.renderCount, rendersWhileHidden, "no renders happen while hidden");

  // Show again after an effective DPR change.
  env.document.hidden = false;
  env.window.devicePixelRatio = 1.5;
  env.window.innerWidth = 1024;
  env.window.innerHeight = 768;
  env.document.dispatch("visibilitychange");

  ok(api.isThreeLoopRunning(), "render loop restarted when visible again");
  equal(renderer.pixelRatio, 1.5, "pixel ratio re-synced on resume");
  equal(renderer.width, 1024, "renderer width re-synced on resume");
  equal(renderer.height, 768, "renderer height re-synced on resume");

  // Hide/show again: still exactly one loop, no stacking.
  env.document.hidden = true;
  env.document.dispatch("visibilitychange");
  env.document.hidden = false;
  env.document.dispatch("visibilitychange");

  ok(api.isThreeLoopRunning(), "loop restarts after repeated toggles");
  equal(env.document.listenerCount("visibilitychange"), 1, "visibility listener never duplicated");
}

/* ================================================================ GROUP G */

group("G. Re-loading the script does not stack listeners or renderers");

{
  const { env, three, sandbox } = buildSandbox();
  loadProduction(sandbox);
  loadProduction(sandbox); // second load, e.g. accidental double include / HMR

  equal(three.instances.length, 1, "second load does not create another renderer");
  equal(env.window.listenerCount("resize"), 1, "second load does not add another resize listener");
  equal(env.document.listenerCount("visibilitychange"), 1, "second load does not add another visibility listener");
  equal(env.elements.themeToggle.listenerCount("change"), 1, "second load does not add another theme listener");
}

/* ================================================================ GROUP H */

group("H. Pinch still controls the explosion");

{
  const { sandbox } = buildSandbox();
  loadProduction(sandbox);

  const api = sandbox.window.__handParticles;

  // Fully open pinch (distance > open threshold 0.20) -> target 1.
  api.sendFakeResults(Stubs.buildFakeLandmarks({ pinchDistance: 0.3 }));
  equal(api.getState().sphereSpreadTarget, 1, "open pinch sets explosion target to fully open");

  // Fully closed pinch (distance <= close threshold 0.05) -> target 0.
  api.sendFakeResults(Stubs.buildFakeLandmarks({ pinchDistance: 0.04 }));
  equal(api.getState().sphereSpreadTarget, 0, "closed pinch sets explosion target to zero");

  // Mid pinch (distance 0.125 -> halfway between 0.05 and 0.20).
  api.sendFakeResults(Stubs.buildFakeLandmarks({ pinchDistance: 0.125 }));
  equal(Math.round(api.getState().sphereSpreadTarget * 1000) / 1000, 0.5,
    "mid-range pinch maps to half explosion");

  // No hand -> explosion resets.
  api.sendFakeResults([]);
  equal(api.getState().sphereSpreadTarget, 0, "lost hand resets explosion target");
}

/* ================================================================ GROUP I */

group("I. Wrist movement still drives rotation");

{
  const { sandbox } = buildSandbox();
  loadProduction(sandbox);

  const api = sandbox.window.__handParticles;

  const first = Stubs.buildFakeLandmarks({ wristX: 0.3, wristY: 0.4, pinchDistance: 0.3 });
  const second = Stubs.buildFakeLandmarks({ wristX: 0.4, wristY: 0.2, pinchDistance: 0.3 });

  api.sendFakeResults(first);
  const baseline = api.getState().rotationTargetY;

  api.sendFakeResults(second);
  const state = api.getState();

  // Mirrored wrist: (1 - 0.3) = 0.7 then (1 - 0.4) = 0.6 -> dx = -0.1.
  const expectedY = baseline + (-0.1) * 4.0;
  const expectedX = (0.2 - 0.4) * 4.0;

  equal(Math.round(state.rotationTargetY * 100000) / 100000,
    Math.round(expectedY * 100000) / 100000, "horizontal wrist motion updates Y rotation target");
  equal(Math.round(state.rotationTargetX * 100000) / 100000,
    Math.round(expectedX * 100000) / 100000, "vertical wrist motion updates X rotation target");

  // Lost hand resets wrist history so re-entry does not jump-rotate.
  api.sendFakeResults([]);
  equal(api.getState().lastHandX, null, "wrist history reset when hand disappears");
}

/* ================================================================= SUMMARY */

console.log(`\n${"=".repeat(60)}`);
console.log(`RESULT: ${passed} passed, ${failed} failed`);

if (failed > 0) {
  console.log("\nFailed assertions:");
  failures.forEach(message => console.log(`  - ${message}`));
  process.exit(1);
}

console.log("All acceptance checks passed.");
