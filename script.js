// Guard against the script being executed more than once (HMR, dynamic
// re-injection, ...): re-running it would stack event listeners and create a
// second WebGL renderer on the same canvas.
if (window.__handParticlesInitialized === true) {
  console.warn("hand-particles: script already initialized, skipping duplicate load.");
} else {
  window.__handParticlesInitialized = true;

  /******************************
  * RESPONSIVE WARNING BEHAVIOR *
  ******************************/

  const responsiveWarning = document.getElementById("responsive-warning");
  // Enable/disable responsive warning.
  const responsiveDesign = true;
  // Mobile width limit.
  const threshold = 768;

  // Show or close modal based on screen size.
  function checkResponsiveState() {
    const small = window.innerWidth <= threshold;

    if (!responsiveDesign && small) {
      if (!responsiveWarning.open) {
        responsiveWarning.showModal();
        document.body.classList.add("overflow-hidden");
      }
    } else {
      if (responsiveWarning.open) {
        responsiveWarning.close();
        document.body.classList.remove("overflow-hidden");
      }
    }
  }

  // Initial check.
  checkResponsiveState();


  /***************************
  * THEME / COLOR MANAGEMENT *
  ***************************/

  const themeToggle = document.querySelector('input.theme-controller[value="black"]');

  // Detect if black theme is active.
  function isBlackThemeActive() {
    return Boolean(themeToggle && themeToggle.checked);
  }

  // Single source of truth for every color drawn on screen. Colors are always
  // read at draw time, so the very first frame produced after a theme switch
  // already uses the new palette — nothing is cached per frame.
  const THEME_COLORS = {
    light: {
      particle: 0x000000,
      connector: "#000000ff",
      landmark: "#ffffffff"
    },
    black: {
      particle: 0xffffff,
      connector: "#ffffffff",
      landmark: "#000000ff"
    }
  };

  // Current theme palette (particles, skeleton connectors and landmarks).
  function getThemeColors() {
    return isBlackThemeActive() ? THEME_COLORS.black : THEME_COLORS.light;
  }


  /***************************
  * THREE.JS PARTICLE SPHERE *
  ***************************/

  const threeCanvas = document.getElementById("three-canvas");
  const scene = new THREE.Scene();

  // Perspective camera for 3D rendering.
  const camera3D = new THREE.PerspectiveCamera(
    85,
    window.innerWidth / window.innerHeight,
    0.1,
    2000
  );

  camera3D.position.z = 500;

  // WebGL renderer with transparent background. Created exactly once for the
  // whole page lifetime; resize/visibility handlers only reconfigure it.
  const renderer = new THREE.WebGLRenderer({
    canvas: threeCanvas,
    alpha: true,
    antialias: true
  });

  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setClearColor(0x000000, 0);

  const particleCount = 5000;
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array(particleCount * 3);
  const sphereRadius = 150;

  // Generate evenly distributed particles on a sphere surface.
  for (let particleIndex = 0; particleIndex < particleCount; particleIndex++) {
    const positionIndex = particleIndex * 3;
    const distribution = particleIndex / particleCount;

    const polarAngle = Math.acos(1 - 2 * distribution);
    const azimuthAngle = Math.sqrt(particleCount * Math.PI) * polarAngle;

    positions[positionIndex] = sphereRadius * Math.cos(azimuthAngle) * Math.sin(polarAngle);

    positions[positionIndex + 1] = sphereRadius * Math.sin(azimuthAngle) * Math.sin(polarAngle);

    positions[positionIndex + 2] = sphereRadius * Math.cos(polarAngle);
  }

  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));

  // Store closed positions.
  const closedPositions = positions.slice();

  // Generate exploded positions.
  const explodedPositions = new Float32Array(particleCount * 3);

  for (let i = 0; i < explodedPositions.length; i++) {
    explodedPositions[i] =
      closedPositions[i] + (Math.random() - 0.5) * 600;
  }

  const material = new THREE.PointsMaterial({
    size: 3,
    color: 0x000000,
    transparent: true,
    opacity: 0.85,
    blending: THREE.AdditiveBlending,
    depthWrite: false
  });

  // Create particle system.
  const particles = new THREE.Points(geometry, material);
  scene.add(particles);

  // Update particle color based on active theme.
  function updateParticlesColor() {
    material.color.setHex(getThemeColors().particle);
  }

  // Initial color sync.
  updateParticlesColor();

  // Sphere spread control.
  let sphereSpreadTarget = 0;
  let sphereSpread = 0;

  // Rotation targets driven by hand movement.
  let rotationTargetX = 0;
  let rotationTargetY = 0;

  // Previous hand position.
  let lastHandX = null;
  let lastHandY = null;

  // Rotation tuning constants.
  const ROTATION_STRENGTH = 4.0;
  const ROTATION_DAMPING = 0.18;

  // Render loop bookkeeping. The loop is started/stopped through these helpers
  // so visibility changes can never leave two rAF loops running at once.
  let threeLoopRunning = false;
  let threeFrameId = null;

  // Main Three.js render loop.
  function animateThree() {
    if (!threeLoopRunning) {
      return;
    }

    threeFrameId = requestAnimationFrame(animateThree);

    // Smooth interpolation between closed and exploded sphere.
    sphereSpread += (sphereSpreadTarget - sphereSpread) * 0.1;

    const pos = geometry.attributes.position.array;

    for (let i = 0; i < pos.length; i++) {
      pos[i] = closedPositions[i] + (explodedPositions[i] - closedPositions[i]) * sphereSpread;
    }

    geometry.attributes.position.needsUpdate = true;

    particles.rotation.x += (rotationTargetX - particles.rotation.x) * ROTATION_DAMPING;

    particles.rotation.y += (rotationTargetY - particles.rotation.y) * ROTATION_DAMPING;

    renderer.render(scene, camera3D);
  }

  function startThreeLoop() {
    if (threeLoopRunning) {
      return;
    }

    threeLoopRunning = true;
    threeFrameId = requestAnimationFrame(animateThree);
  }

  function stopThreeLoop() {
    threeLoopRunning = false;

    if (threeFrameId !== null) {
      cancelAnimationFrame(threeFrameId);
      threeFrameId = null;
    }
  }


  /*****************
  * HANDS TRACKING *
  *****************/

  const cameraContainer = document.getElementById("camera-container");
  const video = cameraContainer.querySelector("video");
  const canvas = cameraContainer.querySelector("canvas");
  const context = canvas.getContext("2d");

  // Most recent mirrored hand landmarks. Kept outside onResults so a theme
  // switch can redraw the skeleton synchronously, without waiting for the next
  // hand-tracking result. null means "no hand on screen".
  let lastLandmarks = null;

  // Redraw the camera overlay from lastLandmarks using the CURRENT theme
  // colors. Clearing and redrawing happen in the same synchronous task, so the
  // browser never paints the intermediate cleared frame: no flicker and no
  // stale-color residue.
  function renderHandOverlay() {
    if (!canvas.width || !canvas.height) {
      return;
    }

    context.clearRect(0, 0, canvas.width, canvas.height);

    if (!lastLandmarks) {
      return;
    }

    const colors = getThemeColors();

    // Draw hand skeleton.
    if (typeof drawConnectors === "function") {
      drawConnectors(context, lastLandmarks, HAND_CONNECTIONS, {
        color: colors.connector,
        lineWidth: 2
      });
    }

    // Draw hand landmarks.
    if (typeof drawLandmarks === "function") {
      drawLandmarks(context, lastLandmarks, {
        color: colors.landmark,
        radius: 1
      });
    }
  }

  // Keep the camera overlay backing store in sync. While the camera is active
  // it matches the video resolution; before the first frame (or without a
  // camera at all) it falls back to the container size scaled by the device
  // pixel ratio so the buffer is never blurry or zero-sized.
  function syncCameraCanvas() {
    const pixelRatio = window.devicePixelRatio || 1;

    let width;
    let height;

    if (video.videoWidth && video.videoHeight) {
      width = video.videoWidth;
      height = video.videoHeight;
    } else {
      width = Math.max(1, Math.round((cameraContainer.clientWidth || 1) * pixelRatio));
      height = Math.max(1, Math.round((cameraContainer.clientHeight || 1) * pixelRatio));
    }

    if (canvas.width !== width) {
      canvas.width = width;
    }

    if (canvas.height !== height) {
      canvas.height = height;
    }

    // Repaint so a resize never leaves a stretched or stale overlay.
    renderHandOverlay();
  }

  // Keep the WebGL canvas aligned with the viewport and its pixel ratio.
  function syncThreeSize() {
    const width = window.innerWidth;
    const height = window.innerHeight;

    camera3D.aspect = width / height;
    camera3D.updateProjectionMatrix();
    renderer.setPixelRatio(window.devicePixelRatio || 1);
    renderer.setSize(width, height);
  }

  // Re-sync every canvas and pixel ratio in one place.
  function syncAllSizes() {
    syncThreeSize();
    syncCameraCanvas();
  }

  // Single named resize listener for the whole page.
  function handleViewportResize() {
    checkResponsiveState();
    syncAllSizes();
  }

  window.addEventListener("resize", handleViewportResize);

  // Pause rendering while the tab is hidden and re-sync every canvas (the
  // device pixel ratio may have changed, e.g. window moved to another monitor)
  // before resuming exactly one render loop.
  function handleVisibilityChange() {
    if (document.hidden) {
      stopThreeLoop();
    } else {
      syncAllSizes();
      startThreeLoop();
    }
  }

  document.addEventListener("visibilitychange", handleVisibilityChange);

  // Initial sizing and first (and only) render loop start.
  syncThreeSize();
  syncCameraCanvas();
  startThreeLoop();

  // Mediapipe hands initialization.
  let hands = null;

  if (typeof Hands === "function") {
    hands = new Hands({
      locateFile: file => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`
    });

    hands.setOptions({
      maxNumHands: 1,
      modelComplexity: 1,
      minDetectionConfidence: 0.5,
      minTrackingConfidence: 0.5
    });

    hands.onResults(onResults);
  } else {
    console.warn("hand-particles: MediaPipe Hands unavailable, hand tracking disabled.");
  }

  // Camera initialization and frame loop.
  let camera = null;

  if (typeof Camera === "function" && hands) {
    camera = new Camera(video, {
      onFrame: async () => {
        await hands.send({ image: video });
      },
      width: 640,
      height: 480
    });

    camera.start();
  }

  // Compute pinch value.
  function getPinchValue(landmarks) {
    const thumb = landmarks[4];
    const index = landmarks[8];

    const dx = thumb.x - index.x;
    const dy = thumb.y - index.y;
    const distance = Math.sqrt(dx * dx + dy * dy);

    const closeThreshold = 0.05;
    const openThreshold = 0.20;

    // Hard clamp for full closure.
    if (distance <= closeThreshold) {
      return 0;
    }

    // Normalize open range.
    let value = (distance - closeThreshold) / (openThreshold - closeThreshold);
    value = Math.max(0, Math.min(1, value));

    return value;
  }

  // Handle MediaPipe results for each processed frame.
  function onResults(results) {
    if (!video.videoWidth || !video.videoHeight) {
      return;
    }

    // Make sure the backing store still matches the video before drawing.
    syncCameraCanvas();

    if (results.multiHandLandmarks && results.multiHandLandmarks.length > 0) {
      // Guard against malformed landmark payloads.
      const landmarks = results.multiHandLandmarks[0];

      if (!landmarks || !landmarks[4] || !landmarks[8]) {
        lastLandmarks = null;
        renderHandOverlay();
        return;
      }

      // Mirror landmarks horizontally to match mirrored video.
      const mirroredLandmarks = landmarks.map(point => ({
        x: 1 - point.x,
        y: point.y,
        z: point.z
      }));

      // Update sphere spread from pinch gesture.
      sphereSpreadTarget = getPinchValue(mirroredLandmarks);

      // Use wrist movement to drive rotation.
      const wrist = mirroredLandmarks[0];

      if (lastHandX !== null) {
        const dx = wrist.x - lastHandX;
        const dy = wrist.y - lastHandY;

        rotationTargetY += dx * ROTATION_STRENGTH;
        rotationTargetX += dy * ROTATION_STRENGTH;
      }

      lastHandX = wrist.x;
      lastHandY = wrist.y;

      // Remember the hand so theme switches can repaint it immediately.
      lastLandmarks = mirroredLandmarks;
    } else {
      // Reset interaction when no hand is detected.
      sphereSpreadTarget = 0;
      lastHandX = null;
      lastHandY = null;
      lastLandmarks = null;
    }

    // Colors are resolved from the active theme on every draw.
    renderHandOverlay();
  }

  // Theme switch: update both surfaces immediately. The particle material is
  // updated before the next rAF render, and the skeleton is repainted
  // synchronously even if no new hand-tracking frame arrives.
  function handleThemeChange() {
    updateParticlesColor();
    renderHandOverlay();
  }

  if (themeToggle) {
    themeToggle.addEventListener("change", handleThemeChange);
  }

  // Debug / offline-testing hook. Lets acceptance tests drive the pipeline
  // with fabricated landmarks instead of a real webcam.
  window.__handParticles = {
    isBlackTheme: isBlackThemeActive,
    getColors: getThemeColors,
    material,
    sendFakeResults: landmarks => {
      // An empty array mirrors a real MediaPipe "no hand detected" payload.
      onResults({
        multiHandLandmarks: Array.isArray(landmarks) && landmarks.length === 0
          ? []
          : [landmarks]
      });
    },
    syncAllSizes,
    isThreeLoopRunning: () => threeLoopRunning,
    getState: () => ({
      sphereSpreadTarget,
      sphereSpread,
      rotationTargetX,
      rotationTargetY,
      lastHandX,
      lastHandY,
      lastLandmarks
    })
  };
}
