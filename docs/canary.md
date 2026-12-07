# ASB Canary (asb-canary v0.1)

The **canary** package runs a scheduled, public honesty check against six known
bot-detection sites. Results are appended to `docs/canary/history.jsonl`, and a
static dashboard is regenerated under `docs/canary/` for hosting (e.g.
Cloudflare Pages).

## Run locally

```bash
pip install -e ".[dev]"
playwright install --with-deps chromium
python scripts/canary_run.py
```

Environment variables:

| Variable | Default |
|----------|---------|
| `CANARY_HISTORY_PATH` | `docs/canary/history.jsonl` |
| `CANARY_DASHBOARD_PATH` | `docs/canary/index.html` |
| `CANARY_BADGE_PATH` | `docs/canary/badge.svg` |
| `CANARY_CHART_PATH` | `docs/canary/score-history.png` |
| `CANARY_README_PATH` | `docs/canary/README.md` |
| `CANARY_BADGE_FONT` | auto-probed system sans-serif |

## Image artifacts (badge + PNG chart)

Both image outputs are produced by a deterministic, acceptance-gated
synthesis pipeline in `canary/badge_gen.py` and `canary/png_export.py`:

- **Badge SVG** — the left label and right score are measured with the real
  metrics of a probed sans-serif font at 11px (Pillow `ImageFont`). The SVG
  `width`, the `clipPath` rectangle and the two background segment rectangles
  are derived from those widths plus padding, so any label/score combination
  stays inside the rounded badge. Scores are clamped to 0–100. If no usable
  font can be found or loaded, generation raises `BadgeFontError` instead of
  silently using a fallback font. Every generated SVG is parsed and checked
  that all rect/text geometry lies within `width`/`height`.
- **Score PNG** — `canary.png_export` renders the latest at most 50 scores on
  a fixed 0–100 axis to a fixed **600×80** PNG (the same size/geometry/colors
  as the dashboard `<canvas>`): five grid lines, a polyline and radius-3
  dots. Empty history yields a grid-only chart; a single point is centered at
  x=300; out-of-range scores are clamped before mapping. After writing, the
  PNG is re-opened from disk and its format, dimensions and key pixel colors
  (white background, `#dee2e6` grid, `#2d6a4f` line) are verified.

Regenerate and verify both artifacts from the history without running the
browser canary:

```bash
python scripts/canary_artifacts.py --history docs/canary/history.jsonl --out-dir docs/canary
# or: python -m canary.png_export --history docs/canary/history.jsonl --out-dir docs/canary
```

The command prints a JSON verification report and exits **0** only when the
SVG parses/in-bounds and the PNG passes its read-back checks; any failure
(including font probing) prints an error and exits **1**. `scripts/canary_run.py`
runs the same PNG export + verification as part of every successful publish.

Tests live in `canary/tests/test_png_export.py` and cover normal history,
empty history, the single-point centered case, out-of-range scores, font
probe failure, PNG read-back rejection and CLI exit codes.

## CI

`.github/workflows/canary.yml` runs every four hours and on `workflow_dispatch`.
It commits updated files under `docs/canary/` and opens a GitHub issue when the
score stays below 75% for three consecutive runs.

## Scoring

Per site: `pass`, `soft-detect`, `detected`, or `fail`.

```
score = (passes × 1.0 + soft-detects × 0.5) / 6 × 100
```

## Relation to `tests/detection_runner.py`

`detection_runner.py` is an internal stealth QA suite with different sites and
goals. The canary is a **public, append-only record** with a fixed six-site
catalog and a simple weighted score for the dashboard.