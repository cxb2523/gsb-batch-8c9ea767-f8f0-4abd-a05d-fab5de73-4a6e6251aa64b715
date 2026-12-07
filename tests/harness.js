/*
 * Visual offline harness for tests/harness.html.
 *
 * Runs BEFORE script.js (both are deferred, document order is respected) and
 * installs the stubs from stubs.js onto the global scope, replacing the CDN
 * copies of THREE.js / MediaPipe that the real index.html loads. The stubs
 * render 2D approximations onto real canvases so theme-driven recoloring is
 * visible without a GPU, a camera or network access.
 */

(function () {
  "use strict";

  const Stubs = window.HandParticlesStubs;
  const particleCanvas = document.getElementById("three-canvas");
  const particleCtx = particleCanvas.getContext("2d");

  function resizeParticleCanvas() {
    const rect = particleCanvas.getBoundingClientRect();

    particleCanvas.width = Math.max(1, Math.round(rect.width * (window.devicePixelRatio || 1)));
    particleCanvas.height = Math.max(1, Math.round(rect.height * (window.devicePixelRatio || 1)));
  }

  resizeParticleCanvas();

  // THREE stub: on every render() call, paint a sampled projection of the
  // particle sphere with the PointsMaterial's CURRENT color.
  const three = Stubs.createThreeStubs({
    onRender: scene => {
      const points = scene.children.find(child => child.geometry);

      if (!points) {
        return;
      }

      resizeParticleCanvas();
      particleCtx.clearRect(0, 0, particleCanvas.width, particleCanvas.height);

      const hex = "#" + points.material.color.hex.toString(16).padStart(6, "0");
      const array = points.geometry.attributes.position.array;
      const rotation = points.rotation;

      particleCtx.fillStyle = hex;

      const centerX = particleCanvas.width / 2;
      const centerY = particleCanvas.height / 2;
      const scale = Math.min(particleCanvas.width, particleCanvas.height) / 900;
      const cosY = Math.cos(rotation.y);
      const sinY = Math.sin(rotation.y);
      const cosX = Math.cos(rotation.x);
      const sinX = Math.sin(rotation.x);

      // Sample 1 of every 4 particles to keep the preview light.
      for (let i = 0; i < array.length; i += 12) {
        const x = array[i];
        const y = array[i + 1];
        const z = array[i + 2];

        // Rotate around Y then X, same object the production code rotates.
        const rx = x * cosY + z * sinY;
        const rz = -x * sinY + z * cosY;
        const ry = y * cosX - rz * sinX;

        particleCtx.fillRect(
          centerX + rx * scale,
          centerY + ry * scale,
          (window.devicePixelRatio || 1) * 2,
          (window.devicePixelRatio || 1) * 2
        );
      }
    }
  });

  window.THREE = three.THREE;

  // MediaPipe stubs drawing onto the real overlay canvas.
  const mediaPipe = Stubs.createMediaPipeStubs();
  Object.assign(window, mediaPipe.globals);

  // Give the fake video stable dimensions so the production overlay sizing
  // path matches a real 640x480 stream. In a real browser these properties
  // are read-only, so redefine them explicitly.
  const video = document.querySelector("#camera-container video");
  Object.defineProperty(video, "videoWidth", { value: 640, configurable: true });
  Object.defineProperty(video, "videoHeight", { value: 480, configurable: true });

  /* ----------------------------- UI wiring ------------------------------ */

  window.addEventListener("DOMContentLoaded", () => {
    const toggle = document.querySelector('input.theme-controller[value="black"]');
    const status = document.getElementById("status");
    const api = () => window.__handParticles;

    function setTheme(black) {
      toggle.checked = black;
      toggle.dispatchEvent(new Event("change"));
      document.body.classList.toggle("black-theme", black);
    }

    toggle.addEventListener("change", () => {
      document.body.classList.toggle("black-theme", toggle.checked);
      renderStatus("theme toggled via real change event");
    });

    document.getElementById("btn-hand-in").addEventListener("click", () => {
      api().sendFakeResults(Stubs.buildFakeLandmarks({ pinchDistance: 0.3 }));
      renderStatus("fake hand injected: open pinch (explosion target → 1)");
    });

    document.getElementById("btn-hand-pinch").addEventListener("click", () => {
      api().sendFakeResults(Stubs.buildFakeLandmarks({ pinchDistance: 0.04 }));
      renderStatus("fake hand injected: closed pinch (explosion target → 0)");
    });

    document.getElementById("btn-hand-out").addEventListener("click", () => {
      api().sendFakeResults([]);
      renderStatus("empty result injected: simulating no hand detected");
    });

    document.getElementById("btn-resize").addEventListener("click", () => {
      window.devicePixelRatio = 2;
      window.innerWidth = Math.max(320, window.innerWidth - 40);
      window.innerHeight = Math.max(240, window.innerHeight - 30);
      window.dispatchEvent(new Event("resize"));
      renderStatus("resize + devicePixelRatio=2 dispatched (single listener expected)");
    });

    document.getElementById("btn-hide").addEventListener("click", () => {
      Object.defineProperty(document, "hidden", { value: true, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      renderStatus("visibilitychange → hidden: render loop should pause");
    });

    document.getElementById("btn-show").addEventListener("click", () => {
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      renderStatus("visibilitychange → visible: sizes re-synced, one loop resumes");
    });

    document.getElementById("btn-check").addEventListener("click", runInlineAssertions);

    /* ----------------------- inline visual assertions ------------------- */

    function line(ok, message) {
      return `<div><span class="${ok ? "ok" : "bad"}">${ok ? "PASS" : "FAIL"}</span> — ${message}</div>`;
    }

    function renderStatus(detail) {
      const colors = api().getColors();
      status.innerHTML = `
        <div>${detail || "ready"}</div>
        <div>active palette: <code>${JSON.stringify(colors)}</code></div>
        <div>render loop running: <code>${api().isThreeLoopRunning()}</code></div>
      `;
    }

    function runInlineAssertions() {
      const results = [];
      const expect = (ok, message) => results.push(line(ok, message));
      const hand = Stubs.buildFakeLandmarks({ pinchDistance: 0.3 });

      // 1. Light baseline.
      setTheme(false);
      api().sendFakeResults(hand);
      expect(api().getColors().particle === 0x000000, "light theme → black particles");
      expect(api().getColors().connector === "#000000ff", "light theme → black skeleton connectors");
      expect(api().getColors().landmark === "#ffffffff", "light theme → white landmark points");

      // 2. Immediate recolor with the hand still on screen, no new frame sent.
      setTheme(true);
      expect(api().material.color.hex === 0xffffff, "particles recolored immediately on toggle");
      expect(api().getColors().connector === "#ffffffff", "connectors recolored immediately on toggle");
      expect(api().getColors().landmark === "#000000ff", "landmarks recolored immediately on toggle");

      // 3. First frame after a switch uses the new palette.
      setTheme(false);
      api().sendFakeResults([]);
      setTheme(true);
      api().sendFakeResults(hand);
      expect(api().getColors().connector === "#ffffffff",
        "first hand frame after a no-hand switch already uses dark connectors");

      // 4. Gesture behavior preserved.
      api().sendFakeResults(Stubs.buildFakeLandmarks({ pinchDistance: 0.04 }));
      expect(api().getState().sphereSpreadTarget === 0, "closed pinch → explosion target 0");
      api().sendFakeResults(Stubs.buildFakeLandmarks({ pinchDistance: 0.3 }));
      expect(api().getState().sphereSpreadTarget === 1, "open pinch → explosion target 1");

      // 5. Single listeners / single renderer.
      expect(three.instances.length === 1, `exactly one renderer (got ${three.instances.length})`);

      status.innerHTML = results.join("");
    }

    renderStatus("ready — use the buttons above; no camera permission is requested");

    // URL presets for headless screenshots: ?dark&hand or ?dark&pinch.
    const params = new URLSearchParams(window.location.search);

    if (params.has("hand") || params.has("pinch")) {
      const distance = params.has("pinch") ? 0.04 : 0.3;
      api().sendFakeResults(Stubs.buildFakeLandmarks({ pinchDistance: distance }));
    }

    if (params.has("dark")) {
      setTheme(true);
    }

    // Headless entry point: harness.html?autorun runs every assertion without
    // a click and exposes the result on window.__harnessResult.
    if (params.has("autorun")) {
      runInlineAssertions();
      const failedCount = status.querySelectorAll(".bad").length;
      window.__harnessResult = {
        failed: failedCount,
        passed: status.querySelectorAll(".ok").length
      };
    }
  });
})();
