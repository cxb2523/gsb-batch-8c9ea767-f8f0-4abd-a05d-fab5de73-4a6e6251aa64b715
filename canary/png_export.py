"""Offline PNG export and read-back verification for the canary score chart.

The dashboard template (``canary/templates/dashboard.html.j2``) draws the same
score history in a browser ``<canvas>``. This module renders an identical
deterministic chart with Pillow so the line chart can be exported to a PNG
file, archived and acceptance-checked without a browser or network.

Contract (see task acceptance A1–A5):

* Fixed canvas size ``600x80`` -- identical to the template's
  ``<canvas id="sparkline" width="600" height="80">`` -- regardless of the
  number of points.
* Fixed vertical scale 0–100; at most the latest 50 scores are plotted.
* Five horizontal grid lines, a polyline and radius-3 dots in the same colors
  as the canvas script (grid ``#dee2e6``, line ``#2d6a4f``).
* Empty history -> white background with grid only ("blank grid chart").
* One point -> the dot is horizontally centered (x = 300).
* Out-of-range scores are clamped before coordinate mapping, so no coordinate
  ever leaves the canvas.
* After writing, the PNG is re-opened from disk and its dimensions and pixel
  content are verified. Any mismatch raises / makes the CLI exit non-zero.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import sys
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any, Sequence

from PIL import Image, ImageDraw

from canary.badge_gen import (
    BadgeFontError,
    BadgeSvgError,
    compute_badge_layout as compute_badge_layout,
    generate_badge,
    measure_text_width as measure_text_width,
    probe_badge_font as probe_badge_font,
    render_badge as render_badge,
    validate_badge_svg,
)
from canary.history import read_history
from canary.score import clamp_score

# ---------------------------------------------------------------------------
# Geometry / style constants -- keep in lock-step with dashboard.html.j2.
# ---------------------------------------------------------------------------

CHART_WIDTH = 600
CHART_HEIGHT = 80
CANVAS_WIDTH = CHART_WIDTH
CANVAS_HEIGHT = CHART_HEIGHT
MAX_POINTS = 50

Y_MIN = 0
Y_MAX = 100
PAD = 4
GRID_LINE_COUNT = 4  # JS loops g = 0..4 inclusive -> 5 grid lines

BACKGROUND_COLOR: tuple[int, int, int] = (255, 255, 255)  # #ffffff
GRID_COLOR: tuple[int, int, int] = (222, 226, 230)  # #dee2e6
LINE_COLOR: tuple[int, int, int] = (45, 106, 79)  # #2d6a4f
LINE_WIDTH = 2
DOT_RADIUS = 3

DEFAULT_PNG_NAME = "score-history.png"
DEFAULT_BADGE_NAME = "badge.svg"

_REPO_ROOT = Path(__file__).resolve().parents[1]


class PngExportError(RuntimeError):
    """Base class for PNG synthesis/export failures."""


class PngVerificationError(PngExportError):
    """Raised when a re-opened PNG fails the dimension/pixel contract."""


# ---------------------------------------------------------------------------
# Data extraction and coordinate mapping (mirrors the canvas JS).
# ---------------------------------------------------------------------------


def history_scores(
    history: Sequence[dict[str, Any]], limit: int = MAX_POINTS
) -> list[int]:
    """Return the last ``limit`` scores in chronological order, clamped."""
    if limit == 0:
        return []
    scores = [clamp_score(entry["score"]) for entry in history if "score" in entry]
    return scores[-limit:]


def coerce_scores(data: Any, limit: int = MAX_POINTS) -> list[int]:
    """Accept either a history list of dicts or a plain sequence of scores.

    This keeps the rendering entry convenient for tests that pass raw score
    lists as well as production callers that pass ``read_history()`` output.
    """
    if data is None:
        return []
    if isinstance(data, (str, bytes)):
        raise PngExportError(f"cannot interpret {type(data).__name__} as score data")
    items = list(data)
    if items and isinstance(items[0], dict):
        return history_scores(items, limit=limit)
    scores = [clamp_score(item) for item in items]
    return scores[-limit:] if limit else []


def point_x(index: int, count: int) -> float:
    """X coordinate for point *index* of *count* (single point is centered)."""
    if count <= 1:
        return PAD + (CHART_WIDTH - 2 * PAD) * 0.5
    return PAD + (CHART_WIDTH - 2 * PAD) * (index / (count - 1))


def point_y(score: int | float) -> float:
    """Y coordinate for a score on the fixed 0–100 scale (top = 100)."""
    value = clamp_score(score)
    return PAD + (CHART_HEIGHT - 2 * PAD) * (1 - (value - Y_MIN) / (Y_MAX - Y_MIN))


def chart_points(scores: Sequence[int]) -> list[tuple[int, int]]:
    """Integer pixel coordinates for every plotted point."""
    count = len(scores)
    return [
        (round(point_x(i, count)), round(point_y(score)))
        for i, score in enumerate(scores)
    ]


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------


def draw_chart(scores: Sequence[int]) -> Image.Image:
    """Render the chart (grid + polyline + dots) onto a fresh 600x80 RGB image."""
    image = Image.new("RGB", (CHART_WIDTH, CHART_HEIGHT), BACKGROUND_COLOR)
    draw = ImageDraw.Draw(image)

    # Horizontal grid lines at g = 0..4, identical formula to the canvas script.
    for g in range(GRID_LINE_COUNT + 1):
        gy = round(PAD + (CHART_HEIGHT - 2 * PAD) * (1 - g / GRID_LINE_COUNT))
        draw.line(
            [(PAD, gy), (CHART_WIDTH - PAD, gy)],
            fill=GRID_COLOR,
            width=1,
        )

    points = chart_points(scores)
    if len(points) >= 2:
        draw.line(points, fill=LINE_COLOR, width=LINE_WIDTH, joint="curve")

    # Dots are drawn for every point, including the single-point case where
    # there is no polyline segment.
    for px, py in points:
        draw.ellipse(
            [px - DOT_RADIUS, py - DOT_RADIUS, px + DOT_RADIUS, py + DOT_RADIUS],
            fill=LINE_COLOR,
        )

    return image


# Descriptive alias.
render_chart_image = draw_chart


def render_score_png(scores: Sequence[int], path: str | Path) -> Path:
    """Render a plain score sequence to a PNG at *path* (parent dirs created)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    image = draw_chart(list(scores))
    image.save(path, format="PNG")
    return path


def render_history_png(history: Sequence[dict[str, Any]], path: str | Path) -> Path:
    """Render the latest <=50 history scores to a PNG file."""
    return render_score_png(history_scores(history), path)


def export_png(data: Any, path: str | Path) -> Path:
    """Flexible export entry: *data* is history dicts or a score sequence."""
    return render_score_png(coerce_scores(data), path)


# Names mirroring the generate_* convention used by badge/dashboard/readme.
generate_png = export_png
export_history_png = render_history_png
render_png = export_png
render_chart_png = export_png
generate_chart_png = export_png
export_chart_png = export_png
save_chart_png = export_png
render_sparkline_png = render_history_png
generate_sparkline_png = render_history_png


def render_chart_png_bytes(data: Any, *, limit: int = MAX_POINTS) -> bytes:
    """Render *data* (history dicts or a score sequence) and return PNG bytes."""
    image = draw_chart(coerce_scores(data, limit=limit))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


# ---------------------------------------------------------------------------
# Read-back verification
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PngCheck:
    """Result of re-opening and inspecting an exported PNG."""

    path: str
    format: str | None
    width: int
    height: int
    pixel_count: int
    white_pixels: int
    grid_pixels: int
    line_pixels: int
    has_background: bool
    has_grid: bool
    has_line: bool

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def inspect_png(path: str | Path) -> PngCheck:
    """Re-open *path* from disk and measure dimensions + key color pixels.

    This deliberately goes through ``Image.open`` again instead of inspecting
    the in-memory image, so a truncated/corrupt/rewritten export is caught.
    """
    path = Path(path)
    if not path.is_file():
        raise PngVerificationError(f"PNG export does not exist: {path}")

    try:
        with Image.open(path) as opened:
            image_format = opened.format
            width, height = opened.size
            rgb = opened.convert("RGB")
    except PngVerificationError:
        raise
    except Exception as exc:  # PIL raises UnidentifiedImageError/OSError etc.
        raise PngVerificationError(f"cannot re-open PNG {path}: {exc}") from exc

    if image_format != "PNG":
        raise PngVerificationError(f"{path} has format {image_format!r}, expected PNG")
    if (width, height) != (CHART_WIDTH, CHART_HEIGHT):
        raise PngVerificationError(
            f"PNG dimensions are {width}x{height}, expected {CHART_WIDTH}x{CHART_HEIGHT}"
        )

    # The synthetic chart uses a handful of flat colors; getcolors gives exact
    # per-color counts without materializing 48k pixel tuples.
    color_counts = rgb.getcolors(maxcolors=CHART_WIDTH * CHART_HEIGHT)
    if color_counts is None:
        raise PngVerificationError(
            f"{path}: unexpected color complexity for a synthetic chart"
        )
    counts: dict[tuple[int, int, int], int] = {
        color: count for count, color in color_counts
    }
    white_n = counts.get(BACKGROUND_COLOR, 0)
    grid_n = counts.get(GRID_COLOR, 0)
    line_n = counts.get(LINE_COLOR, 0)

    return PngCheck(
        path=str(path),
        format=image_format,
        width=width,
        height=height,
        pixel_count=width * height,
        white_pixels=white_n,
        grid_pixels=grid_n,
        line_pixels=line_n,
        has_background=white_n > 0,
        has_grid=grid_n > 0,
        has_line=line_n > 0,
    )


def verify_png(
    path: str | Path,
    data: Any = None,
    *,
    require_line: bool | None = None,
) -> PngCheck:
    """Verify an exported PNG against the contract.

    Grid/background pixels must always be present. The line color is required
    when the rendered data contains at least one point; pass
    ``require_line=True/False`` to override (e.g. explicit empty-history
    checks). Any failure raises :class:`PngVerificationError`.
    """
    check = inspect_png(path)

    if not check.has_background:
        raise PngVerificationError(f"{path}: white chart background pixels missing")
    if not check.has_grid:
        raise PngVerificationError(f"{path}: grid color {GRID_COLOR} pixels missing")

    if require_line is None:
        if data is None:
            require_line = True
        else:
            require_line = len(coerce_scores(data)) > 0

    if require_line and not check.has_line:
        raise PngVerificationError(
            f"{path}: line color {LINE_COLOR} pixels missing "
            f"(line_pixels={check.line_pixels})"
        )

    return check


# Descriptive aliases.
validate_png = verify_png
check_png = inspect_png
verify_png_export = verify_png
validate_png_export = verify_png
verify_chart_png = verify_png
inspect_png_export = inspect_png


def export_and_verify(
    history: Sequence[dict[str, Any]],
    png_path: str | Path,
    *,
    require_line: bool | None = None,
) -> PngCheck:
    """Render the PNG then re-open and verify it; return the check report."""
    render_history_png(history, png_path)
    return verify_png(png_path, history, require_line=require_line)


# ---------------------------------------------------------------------------
# End-to-end artifact synthesis (badge SVG + chart PNG) with verification.
# ---------------------------------------------------------------------------


def synthesize_artifacts(
    history: Sequence[dict[str, Any]],
    out_dir: str | Path,
    *,
    badge_name: str = DEFAULT_BADGE_NAME,
    png_name: str = DEFAULT_PNG_NAME,
    label: str = "canary",
    font_path: str | Path | None = None,
) -> dict[str, Any]:
    """Generate and verify both image artifacts in *out_dir*.

    Returns a JSON-serializable report. Raises the appropriate
    :class:`~canary.badge_gen.BadgeFontError` /
    :class:`~canary.badge_gen.BadgeSvgError` /
    :class:`PngVerificationError` on any failure.
    """
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    badge_path = out_dir / badge_name
    png_path = out_dir / png_name

    generate_badge(history, badge_path, label=label, font_path=font_path)
    badge_report = validate_badge_svg(badge_path.read_text(encoding="utf-8"))

    png_check = export_and_verify(history, png_path)

    return {
        "ok": True,
        "out_dir": str(out_dir),
        "badge": {"path": str(badge_path), **badge_report},
        "png": png_check.to_dict(),
        "point_count": len(history_scores(history)),
    }


# ---------------------------------------------------------------------------
# CLI: reproducible, acceptance-gated synthesis. Exit code is non-zero when
# any artifact cannot be produced or fails verification.
# ---------------------------------------------------------------------------


def _default_history_path() -> Path:
    return Path(
        os.environ.get(
            "CANARY_HISTORY_PATH", _REPO_ROOT / "docs" / "canary" / "history.jsonl"
        )
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="canary.png_export",
        description="Render the canary SVG badge and 600x80 score PNG from "
        "history JSONL, then re-open and verify both artifacts.",
    )
    parser.add_argument(
        "--history",
        default=str(_default_history_path()),
        help="Canary history JSONL path (default: $CANARY_HISTORY_PATH or "
        "docs/canary/history.jsonl).",
    )
    parser.add_argument(
        "--out-dir",
        default=os.environ.get(
            "CANARY_ARTIFACT_DIR", str(_REPO_ROOT / "docs" / "canary")
        ),
        help="Directory for badge.svg and score-history.png.",
    )
    parser.add_argument(
        "--badge",
        default=os.environ.get("CANARY_BADGE_PATH"),
        help="Explicit badge SVG output path (overrides --out-dir/badge.svg).",
    )
    parser.add_argument(
        "--png",
        "--chart",
        "--output",
        dest="png",
        default=os.environ.get("CANARY_CHART_PATH"),
        help="Explicit PNG output path (overrides --out-dir/score-history.png).",
    )
    parser.add_argument("--label", default="canary", help="Badge left segment label.")
    parser.add_argument(
        "--font",
        default=None,
        help="TTF/OTF/TTC font file for badge metric probing "
        f"(default: auto-probe; ${os.environ.get('FONT_ENV_VAR', 'CANARY_BADGE_FONT')} "
        "is also honored).",
    )
    parser.add_argument(
        "--history-limit",
        type=int,
        default=MAX_POINTS,
        help=f"Maximum number of latest points to plot (default {MAX_POINTS}).",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    try:
        history_path = Path(args.history)
        history = read_history(history_path) if history_path.exists() else []

        out_dir = Path(args.out_dir)
        badge_path = Path(args.badge) if args.badge else out_dir / DEFAULT_BADGE_NAME
        png_path = Path(args.png) if args.png else out_dir / DEFAULT_PNG_NAME

        # Generate + validate the badge (font probe failure is explicit).
        generate_badge(history, badge_path, label=args.label, font_path=args.font)
        badge_report = validate_badge_svg(badge_path.read_text(encoding="utf-8"))

        # Generate the PNG with the requested point limit, then re-open verify.
        scores = history_scores(history, limit=args.history_limit)
        render_score_png(scores, png_path)
        png_check = verify_png(png_path, scores)

        report = {
            "ok": True,
            "history": str(history_path),
            "history_entries": len(history),
            "plotted_points": len(scores),
            "badge": {"path": str(badge_path), **badge_report},
            "png": png_check.to_dict(),
        }
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0
    except (BadgeFontError, BadgeSvgError, PngExportError, OSError, ValueError) as exc:
        print(
            f"canary artifact synthesis FAILED: {type(exc).__name__}: {exc}",
            file=sys.stderr,
        )
        return 1
    except Exception as exc:  # noqa: BLE001 - CLI boundary: any failure -> non-zero
        print(
            f"canary artifact synthesis FAILED unexpectedly: "
            f"{type(exc).__name__}: {exc}",
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())
