# Hand Particles

## Description

Hand Particles is an experimental web-based creative coding project that combines real-time hand tracking with a dynamic 3D particle system.

The project renders a spherical cloud of particles using Three.js, which reacts directly to hand gestures captured via the user’s webcam. By pinching fingers and moving the hand in space, the user can control both the explosion intensity and the rotation of the particle sphere.

The idea behind this project comes from an Instagram trend showcasing Gemini’s ability to generate interactive particle systems driven by hand movement. Inspired by this concept, the goal was to recreate a similar experience manually, as a developer, in order to fully understand the underlying technologies rather than relying on AI-generated results.

This project is primarily an exploration and learning experience, focused on real-time interaction, gesture recognition, and 3D visual feedback in the browser.

## Objectives

- Explore real-time hand tracking in the browser.
- Learn and integrate MediaPipe Hands for gesture recognition.
- Create an interactive particle system using Three.js.
- Link hand gestures to meaningful 3D transformations.
- Experiment with creative coding concepts and interaction design.

## Tech Stack

![HTML5 badge](https://img.shields.io/badge/HTML5-e34f26?logo=html5&logoColor=white&style=for-the-badge)
![Tailwind CSS badge](https://img.shields.io/badge/TAILWIND&nbsp;CSS-06b6d4?logo=tailwindcss&logoColor=white&style=for-the-badge)
![DaisyUI badge](https://img.shields.io/badge/DAISYUI-1ad1a5?logo=daisyui&logoColor=white&style=for-the-badge)
![JavaScript badge](https://img.shields.io/badge/JAVASCRIPT-f7df1e?logo=javascript&logoColor=black&style=for-the-badge)
![MediaPipe badge](https://img.shields.io/badge/MEDIAPIPE-0097a7?logo=mediapipe&logoColor=white&style=for-the-badge)
![Three.js badge](https://img.shields.io/badge/THREE.JS-000000?logo=threedotjs&logoColor=white&style=for-the-badge)

## File Description

| **FILE**     | **DESCRIPTION**                                                               |
| :----------: | ----------------------------------------------------------------------------- |
| `assets`     | Contains the resources required for the repository.                           |
| `index.html` | HTML structure and UI layout of the project.                                  |
| `style.css`  | Global styles, DaisyUI configuration, and visual tweaks.                      |
| `script.js`  | Core logic: Three.js scene, particle system, hand tracking, and interactions. |
| `README.md`  | The README file you are currently reading 😉.                                 |

## Installation & Usage

### Installation

1. Clone this repository:
    - Open your preferred Terminal.
    - Navigate to the directory where you want to clone the repository.
    - Run the following command:

```
git clone https://github.com/fchavonet/creative_coding-hand_particles.git
```

2. Open the cloned repository.

### Usage

1. Open the `index.html` file in your web browser.

2. Allow camera access when prompted (required for hand tracking).

3. Interact with the experience:
    - Use a pinch gesture (thumb + index) to control the particle explosion.
    - Move your hand to rotate the particle sphere in 3D space.

You can also test the project online by clicking [here](https://fchavonet.github.io/creative_coding-hand_particles/).

<p align="center">
    <picture>
        <source media="(prefers-color-scheme: light)" srcset="./assets/images/screenshots/desktop_page_screenshot-light.webp">
        <source media="(prefers-color-scheme: dark)" srcset="./assets/images/screenshots/desktop_page_screenshot-dark.webp">
        <img width="100%" src="./assets/images/screenshots/desktop_page_screenshot-light.webp" alt="Screenshot">
    </picture>
</p>

## What's Next?

- Improve gesture precision and smoothing.
- Add configurable interaction parameters.

## Testing Without a Camera

The theme-linking behavior (particle colors and the hand-skeleton connectors /
landmarks) can be verified entirely offline, with fabricated landmarks instead
of a webcam. Everything lives under `tests/` and never requests camera
permission or accesses the network.

### 1. Headless Node suite (recommended)

`tests/node-runner.js` loads the production `script.js` inside a `vm` sandbox
fed with stubbed THREE.js / MediaPipe / DOM objects, then drives it with fake
landmark payloads and synthetic theme, resize and visibility events.

```
node tests/node-runner.js
```

It covers, among other checks:

- particle material color updates synchronously when the theme toggle changes;
- the displayed skeleton is repainted with the new colors immediately, without
  waiting for the next hand-tracking frame (clear → connectors → landmarks
  happen in one synchronous task, so no stale color or flicker can be shown);
- toggling the theme before the camera ever produces a frame, or while no hand
  is detected, still makes the very first hand result use the new palette;
- resize keeps the WebGL renderer and the camera overlay sized and pixel-ratio
  consistent, and repeated resizes never stack listeners or create a second
  renderer;
- `visibilitychange` pauses and resumes exactly one render loop and re-syncs
  sizes on resume;
- pinch still drives the explosion target and wrist movement still drives
  rotation.

### 2. Visual browser harness

Serve the repository with any static server and open
`tests/harness.html` (for example `python -m http.server` from the project
root, then visit `http://localhost:8000/tests/harness.html`).

The harness loads the unmodified `script.js` with local stubs replacing the
CDN libraries. Buttons let you inject an open/closed fake hand, simulate a
"no hand" frame, resize / DPR changes and tab visibility changes, and toggle
the theme. The particle sphere and the camera overlay are drawn on real
canvases with the active theme colors, so recoloring is directly visible.

`tests/harness.html?autorun` runs the inline assertions automatically (useful
for headless browser runs), while `?dark`, `?hand` and `?pinch` preset the
theme and hand state for screenshots. Reference screenshots are stored as
`tests/screenshot-light-hand.png` and `tests/screenshot-dark-hand.png`.

## Thanks

- A big thank you to my friends Pierre and Yoann, always available to test and provide feedback on my projects.

## Author(s)

**Fabien CHAVONET**
- [GitHub](https://github.com/fchavonet)
- [itch.io](https://fchavonet.itch.io/)
- [LinkedIn](https://www.linkedin.com/in/fchavonet/)
- [Portfolio](https://www.fchavonet.dev)
