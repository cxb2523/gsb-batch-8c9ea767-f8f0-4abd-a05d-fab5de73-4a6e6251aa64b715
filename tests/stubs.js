/*
 * Offline stubs for THREE.js and MediaPipe Hands.
 *
 * Loaded by:
 *   - tests/node-runner.js  (headless Node verification, no browser)
 *   - tests/harness.html    (visual verification in a real browser, no camera)
 *
 * The stubs record every relevant call so assertions can verify colors,
 * canvas sizing, renderer lifecycle and listener behavior without a webcam,
 * a GPU or any network request.
 */
(function (root, factory) {
  const api = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  root.HandParticlesStubs = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  /* ---------------- MediaPipe HAND_CONNECTIONS (real topology) ----------- */

  const HAND_CONNECTIONS = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17]
  ];

  /* ---------------- Fake landmark builder --------------------------------
   * Produces 21 normalized landmarks. `pinchDistance` is the normalized
   * distance forced between thumb tip (4) and index tip (8).
   */
  function buildFakeLandmarks(options) {
    const opts = options || {};
    const pinchDistance = typeof opts.pinchDistance === "number" ? opts.pinchDistance : 0.3;
    const wristX = typeof opts.wristX === "number" ? opts.wristX : 0.5;
    const wristY = typeof opts.wristY === "number" ? opts.wristY : 0.5;

    const landmarks = [];

    for (let i = 0; i < 21; i++) {
      landmarks.push({
        x: wristX + (i / 40),
        y: wristY + (i / 60),
        z: 0
      });
    }

    // Wrist anchor.
    landmarks[0] = { x: wristX, y: wristY, z: 0 };

    // Index tip fixed, thumb tip placed exactly pinchDistance away so the
    // production getPinchValue() math is exercised deterministically.
    landmarks[8] = { x: wristX + 0.2, y: wristY + 0.2, z: 0 };
    landmarks[4] = {
      x: landmarks[8].x + pinchDistance,
      y: landmarks[8].y,
      z: 0
    };

    return landmarks;
  }

  /* ---------------- THREE.js stubs --------------------------------------- */

  function createThreeStubs(options) {
    const opts = options || {};
    const instances = [];
    const calls = [];

    class FakeColor {
      constructor(hex) {
        this.hex = hex || 0x000000;
      }

      setHex(hex) {
        this.hex = hex;
        calls.push({ type: "color.setHex", hex });
      }
    }

    class Scene {
      constructor() {
        this.children = [];
      }

      add(object) {
        this.children.push(object);
      }
    }

    class PerspectiveCamera {
      constructor(fov, aspect, near, far) {
        this.fov = fov;
        this.aspect = aspect;
        this.near = near;
        this.far = far;
        this.position = { z: 0 };
        this.projectionUpdates = 0;
      }

      updateProjectionMatrix() {
        this.projectionUpdates += 1;
      }
    }

    class WebGLRenderer {
      constructor(rendererOptions) {
        this.options = rendererOptions;
        this.pixelRatio = null;
        this.width = null;
        this.height = null;
        this.renderCount = 0;
        instances.push(this);
      }

      setPixelRatio(ratio) {
        this.pixelRatio = ratio;
        calls.push({ type: "renderer.setPixelRatio", ratio });
      }

      setSize(width, height) {
        this.width = width;
        this.height = height;
        calls.push({ type: "renderer.setSize", width, height });
      }

      setClearColor() {
        calls.push({ type: "renderer.setClearColor" });
      }

      render(scene) {
        this.renderCount += 1;
        calls.push({ type: "renderer.render" });

        // Optional visual hook used by the browser harness: paint a 2D
        // approximation of the particle points with the CURRENT material
        // color, so particle recoloring is visible without WebGL.
        if (typeof opts.onRender === "function") {
          opts.onRender(scene);
        }
      }
    }

    class BufferAttribute {
      constructor(array, itemSize) {
        this.array = array;
        this.itemSize = itemSize;
        this.needsUpdate = false;
      }
    }

    class BufferGeometry {
      constructor() {
        this.attributes = {};
      }

      setAttribute(name, attribute) {
        this.attributes[name] = attribute;
      }
    }

    class PointsMaterial {
      constructor(materialOptions) {
        this.options = materialOptions;
        this.color = new FakeColor(materialOptions && materialOptions.color);
        this.size = materialOptions.size;
        this.opacity = materialOptions.opacity;
        this.transparent = materialOptions.transparent;
        this.depthWrite = materialOptions.depthWrite;
      }
    }

    class Points {
      constructor(geometry, material) {
        this.geometry = geometry;
        this.material = material;
        this.rotation = { x: 0, y: 0, z: 0 };
      }
    }

    const THREE = {
      Scene,
      PerspectiveCamera,
      WebGLRenderer,
      BufferGeometry,
      BufferAttribute,
      PointsMaterial,
      Points,
      AdditiveBlending: "additive"
    };

    return {
      THREE,
      instances,
      calls
    };
  }

  /* ---------------- MediaPipe stubs -------------------------------------- */

  function createMediaPipeStubs(options) {
    const opts = options || {};
    const calls = [];
    const handsInstances = [];
    const cameraInstances = [];
    let onResultsCallback = null;

    class Hands {
      constructor(handsOptions) {
        this.options = handsOptions;
        this.modelOptions = null;
        handsInstances.push(this);
      }

      setOptions(modelOptions) {
        this.modelOptions = modelOptions;
        calls.push({ type: "hands.setOptions" });
      }

      onResults(callback) {
        onResultsCallback = callback;
        calls.push({ type: "hands.onResults" });
      }

      send(input) {
        calls.push({ type: "hands.send" });
        return Promise.resolve(input);
      }
    }

    class Camera {
      constructor(videoElement, cameraOptions) {
        this.video = videoElement;
        this.options = cameraOptions;
        this.started = false;
        cameraInstances.push(this);
      }

      start() {
        this.started = true;
        calls.push({ type: "camera.start" });
      }
    }

    // Mirrors @mediapipe/drawing_utils but works with any object exposing the
    // CanvasRenderingContext2D API (real browser canvas or the Node spy).
    function drawConnectors(ctx, landmarks, connections, drawOptions) {
      const width = ctx.canvas && ctx.canvas.width ? ctx.canvas.width : 1;
      const height = ctx.canvas && ctx.canvas.height ? ctx.canvas.height : 1;

      ctx.save();
      ctx.strokeStyle = drawOptions.color;
      ctx.lineWidth = drawOptions.lineWidth;
      ctx.beginPath();

      connections.forEach(pair => {
        const from = landmarks[pair[0]];
        const to = landmarks[pair[1]];

        ctx.moveTo(from.x * width, from.y * height);
        ctx.lineTo(to.x * width, to.y * height);
      });

      ctx.stroke();
      ctx.restore();

      calls.push({ type: "drawConnectors", color: drawOptions.color });
    }

    function drawLandmarks(ctx, landmarks, drawOptions) {
      const width = ctx.canvas && ctx.canvas.width ? ctx.canvas.width : 1;
      const height = ctx.canvas && ctx.canvas.height ? ctx.canvas.height : 1;

      ctx.save();
      ctx.fillStyle = drawOptions.color;
      ctx.beginPath();

      landmarks.forEach(point => {
        ctx.moveTo(point.x * width, point.y * height);
        ctx.arc(point.x * width, point.y * height, drawOptions.radius, 0, Math.PI * 2);
      });

      ctx.fill();
      ctx.restore();

      calls.push({ type: "drawLandmarks", color: drawOptions.color });
    }

    return {
      globals: {
        Hands,
        Camera,
        drawConnectors,
        drawLandmarks,
        HAND_CONNECTIONS
      },
      calls,
      handsInstances,
      cameraInstances,
      emitResults(results) {
        if (onResultsCallback) {
          onResultsCallback(results);
        }
      }
    };
  }

  /* ---------------- Node DOM environment --------------------------------- */

  // Minimal recording 2D context: every property/method call is logged so
  // tests can assert draw order and colors.
  function createContextSpy(canvas) {
    const calls = [];

    const spy = {
      canvas,
      calls,
      fillStyle: null,
      strokeStyle: null,
      lineWidth: null
    };

    ["clearRect", "save", "restore", "beginPath", "moveTo", "lineTo",
      "stroke", "fill", "arc"].forEach(method => {
      spy[method] = function (...args) {
        calls.push({ type: method, args });
      };
    });

    return spy;
  }

  function createNodeEnvironment(options) {
    const opts = options || {};
    const windowListeners = {};
    const documentListeners = {};

    function makeElement(tag) {
      const element = {
        tagName: tag,
        style: {},
        children: [],
        checked: false,
        open: false,
        width: 300,
        height: 150,
        clientWidth: 0,
        clientHeight: 0,
        videoWidth: 0,
        videoHeight: 0,
        _listeners: {},

        addEventListener(type, handler) {
          (this._listeners[type] = this._listeners[type] || []).push(handler);
        },

        dispatch(type, event) {
          (this._listeners[type] || []).forEach(handler => handler(event || { type }));
        },

        listenerCount(type) {
          return (this._listeners[type] || []).length;
        },

        showModal() {
          this.open = true;
        },

        close() {
          this.open = false;
        }
      };

      return element;
    }

    // Theme toggle.
    const themeToggle = makeElement("input");

    // Responsive warning dialog.
    const responsiveWarning = makeElement("dialog");

    // Three.js canvas.
    const threeCanvas = makeElement("canvas");

    // Camera container + video + overlay canvas.
    const cameraContainer = makeElement("div");
    cameraContainer.clientWidth = 300;
    cameraContainer.clientHeight = 225;

    const video = makeElement("video");

    if (opts.videoReady !== false) {
      video.videoWidth = 640;
      video.videoHeight = 480;
    }

    const cameraCanvas = makeElement("canvas");
    const contextSpy = createContextSpy(cameraCanvas);

    cameraCanvas.getContext = function () {
      return contextSpy;
    };

    cameraContainer.querySelector = function (selector) {
      if (selector === "video") {
        return video;
      }

      if (selector === "canvas") {
        return cameraCanvas;
      }

      return null;
    };

    const elementsById = {
      "responsive-warning": responsiveWarning,
      "three-canvas": threeCanvas,
      "camera-container": cameraContainer
    };

    const body = {
      classList: {
        _classes: new Set(),
        add(name) {
          this._classes.add(name);
        },
        remove(name) {
          this._classes.delete(name);
        },
        contains(name) {
          return this._classes.has(name);
        }
      }
    };

    // Manual requestAnimationFrame queue so render-loop lifecycle is fully
    // deterministic in headless tests.
    const rafQueue = [];
    let rafId = 0;
    let rafScheduled = 0;

    const documentObject = {
      hidden: false,
      body,

      getElementById(id) {
        return elementsById[id] || null;
      },

      querySelector(selector) {
        if (selector === 'input.theme-controller[value="black"]') {
          return themeToggle;
        }

        return null;
      },

      addEventListener(type, handler) {
        (documentListeners[type] = documentListeners[type] || []).push(handler);
      },

      dispatch(type, event) {
        (documentListeners[type] || []).forEach(handler => handler(event || { type }));
      },

      listenerCount(type) {
        return (documentListeners[type] || []).length;
      }
    };

    const windowObject = {
      innerWidth: opts.innerWidth || 1280,
      innerHeight: opts.innerHeight || 720,
      devicePixelRatio: typeof opts.devicePixelRatio === "number" ? opts.devicePixelRatio : 1,

      addEventListener(type, handler) {
        (windowListeners[type] = windowListeners[type] || []).push(handler);
      },

      dispatch(type, event) {
        (windowListeners[type] || []).forEach(handler => handler(event || { type }));
      },

      listenerCount(type) {
        return (windowListeners[type] || []).length;
      },

      requestAnimationFrame(callback) {
        const id = ++rafId;
        rafQueue.push({ id, callback });
        rafScheduled += 1;
        return id;
      },

      cancelAnimationFrame(id) {
        const index = rafQueue.findIndex(entry => entry.id === id);

        if (index !== -1) {
          rafQueue.splice(index, 1);
        }
      }
    };

    // Run every currently scheduled animation frame exactly once.
    function flushAnimationFrames() {
      const pending = rafQueue.splice(0, rafQueue.length);
      rafScheduled = 0;
      pending.forEach(entry => entry.callback());
      return pending.length;
    }

    function scheduledFrameCount() {
      return rafQueue.length;
    }

    return {
      window: windowObject,
      document: documentObject,
      elements: {
        themeToggle,
        responsiveWarning,
        threeCanvas,
        cameraContainer,
        video,
        cameraCanvas
      },
      contextSpy,
      flushAnimationFrames,
      scheduledFrameCount
    };
  }

  return {
    HAND_CONNECTIONS,
    buildFakeLandmarks,
    createThreeStubs,
    createMediaPipeStubs,
    createNodeEnvironment
  };
});
