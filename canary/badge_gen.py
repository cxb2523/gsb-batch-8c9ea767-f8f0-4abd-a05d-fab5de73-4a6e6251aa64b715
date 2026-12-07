"""Shields.io-style static SVG badge generation.

The badge geometry is computed from the *real* metrics of a probed sans-serif
font at the badge's 11px size. Each text segment gets a measured width plus
horizontal padding, so the SVG ``width``, the ``clipPath`` rectangle and the
two background rectangles all grow with the label/message and no text can
overflow the rounded corners for any label/score combination.

Font probing is strict: if no usable font file can be found/loaded the
pipeline raises :class:`BadgeFontError` instead of silently falling back to
a default bitmap font with wrong metrics.
"""

from __future__ import annotations

import math
import os
import subprocess
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Sequence

from jinja2 import Environment, FileSystemLoader, select_autoescape
from PIL import ImageFont

from canary.score import clamp_score, score_color

_TEMPLATES = Path(__file__).parent / "templates"

#: Badge canvas height in px (matches the original template).
BADGE_HEIGHT = 20
#: Font size of both text runs; kept in sync with the SVG template/CSS.
BADGE_FONT_SIZE = 11
#: Horizontal padding added on each side of the measured advance width inside
#: a segment. The text is centered, so this is the clearance between glyph
#: advance edge and the segment's rounded clip edge.
SEGMENT_PADDING_X = 8
#: Tolerance (px) for floating-point containment checks.
_GEOM_EPS = 0.01

DEFAULT_FONT_STACK = "system-ui,-apple-system,sans-serif"

#: Environment variable used to point metric probing at an explicit font file.
FONT_ENV_VAR = "CANARY_BADGE_FONT"

#: Candidate sans-serif font files, most-preferred first, per platform.
#: On Windows ``system-ui`` resolves to Segoe UI (first entry); on Ubuntu CI
#: DejaVu Sans is present via fonts-dejavu-core.
FONT_CANDIDATES: tuple[str, ...] = (
    r"C:\Windows\Fonts\segoeui.ttf",
    r"C:\Windows\Fonts\segoeuibd.ttf",
    r"C:\Windows\Fonts\arial.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/Library/Fonts/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
    "/usr/local/share/fonts/DejaVuSans.ttf",
)

_SVG_NS = "http://www.w3.org/2000/svg"


class BadgeFontError(RuntimeError):
    """Raised when badge text metrics cannot be obtained from a real font."""


class BadgeSvgError(ValueError):
    """Raised when a rendered badge SVG is unparseable or out of bounds."""


def _env() -> Environment:
    return Environment(
        loader=FileSystemLoader(str(_TEMPLATES)),
        autoescape=select_autoescape(enabled_extensions=("j2",)),
    )


def badge_label(score: int) -> str:
    """Render the score text, always clamped to the valid 0–100 range."""
    return f"{clamp_score(score)}%"


def badge_fill_color(score: int) -> str:
    color = score_color(clamp_score(score))
    return {
        "green": "#4c1",
        "yellow": "#dfb317",
        "red": "#e05d44",
    }[color]


def _fontconfig_sans() -> Path | None:
    """Resolve the system sans-serif font via fontconfig (Linux fallback)."""
    try:
        proc = subprocess.run(
            ["fc-match", "-f", "%{file}", "sans-serif"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (FileNotFoundError, OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    candidate = proc.stdout.strip()
    if candidate:
        path = Path(candidate)
        if path.is_file():
            return path
    return None


def probe_badge_font(
    candidates: Sequence[str | Path] | None = None,
    *,
    use_fontconfig: bool = True,
) -> Path:
    """Find a loadable sans-serif font file for metric measurement.

    ``candidates`` overrides the default candidate list (the
    :envvar:`CANARY_BADGE_FONT` env var is prepended to the default list).
    Returns the first candidate that exists and can be loaded by Pillow.
    Raises :class:`BadgeFontError` if none works -- callers must not catch
    this and substitute a fallback font.
    """
    if candidates is None:
        env_font = os.environ.get(FONT_ENV_VAR)
        if env_font:
            # An explicit operator override is authoritative: a missing or
            # unloadable configured font is a hard configuration error, not
            # a reason to silently probe a different font (which would make
            # the measured metrics disagree with the configured one).
            env_path = Path(env_font)
            if not env_path.is_file():
                raise BadgeFontError(
                    f"{FONT_ENV_VAR} points to a font file that does not exist: {env_path}"
                )
            try:
                ImageFont.truetype(str(env_path), BADGE_FONT_SIZE)
            except OSError as exc:
                raise BadgeFontError(
                    f"{FONT_ENV_VAR} font {env_path} cannot be loaded: {exc}"
                ) from exc
            return env_path
        cand: list[str | Path] = list(FONT_CANDIDATES)
    else:
        cand = list(candidates)

    for raw in cand:
        path = Path(raw)
        if not path.is_file():
            continue
        try:
            ImageFont.truetype(str(path), BADGE_FONT_SIZE)
        except OSError as exc:
            raise BadgeFontError(
                f"badge font candidate {path} exists but cannot be loaded: {exc}"
            ) from exc
        return path

    if use_fontconfig:
        resolved = _fontconfig_sans()
        if resolved is not None:
            try:
                ImageFont.truetype(str(resolved), BADGE_FONT_SIZE)
            except OSError as exc:
                raise BadgeFontError(
                    f"fontconfig font {resolved} cannot be loaded: {exc}"
                ) from exc
            return resolved

    tried = ", ".join(str(c) for c in cand) or "<no candidates>"
    raise BadgeFontError(
        "No usable sans-serif font found for badge text metrics; refusing to "
        f"degrade to a fallback bitmap font. Set {FONT_ENV_VAR} to a "
        f"TTF/OTF/TTC font file. Candidates tried: {tried}"
    )


# Alias for callers that prefer the verb "probe" naming.
probe_font = probe_badge_font


@lru_cache(maxsize=None)
def _load_font(font_path: str, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(font_path, size)


def load_badge_font(
    font_path: str | Path | None = None,
) -> tuple[Path, ImageFont.FreeTypeFont]:
    """Resolve *font_path* (or auto-probe) and load it at badge size."""
    if font_path is None:
        path = probe_badge_font()
    else:
        path = Path(font_path)
        if not path.is_file():
            raise BadgeFontError(f"badge font file not found: {path}")
    try:
        font = _load_font(str(path), BADGE_FONT_SIZE)
    except OSError as exc:
        raise BadgeFontError(f"cannot load badge font {path}: {exc}") from exc
    return path, font


def measure_text_width(
    text: str,
    font_path: str | Path | None = None,
    size: int = BADGE_FONT_SIZE,
) -> float:
    """Return the typographic advance width of *text* at *size* in px."""
    if font_path is None:
        path, font = load_badge_font()
    else:
        path = Path(font_path)
        if not path.is_file():
            raise BadgeFontError(f"badge font file not found: {path}")
        try:
            font = _load_font(str(path), size)
        except OSError as exc:
            raise BadgeFontError(f"cannot load badge font {path}: {exc}") from exc
    return float(font.getlength(text))


# Short alias used by downstream tooling/tests.
get_text_width = measure_text_width


@dataclass(frozen=True)
class BadgeLayout:
    """Computed geometry for one badge render."""

    label: str
    message: str
    score: int
    font_path: str
    font_size: int
    height: int
    label_text_width: float
    message_text_width: float
    padding_x: int
    left_width: int
    right_width: int
    width: int
    label_x: float
    message_x: float
    text_y: int = 14

    @property
    def divider_x(self) -> int:
        """X coordinate where the grey label segment ends / color begins."""
        return self.left_width


def compute_badge_layout(
    label: str,
    score: int,
    *,
    message: str | None = None,
    font_path: str | Path | None = None,
    padding_x: int = SEGMENT_PADDING_X,
) -> BadgeLayout:
    """Measure both text runs and derive every badge geometry value.

    Segment widths are ``ceil(advance) + 2 * padding_x``; the total width is
    the sum of the two segment widths. Text anchor positions are the segment
    centers, matching the original template's ``text-anchor="middle"``.
    """
    clamped = clamp_score(score)
    rendered_message = badge_label(clamped) if message is None else message
    path, font = load_badge_font(font_path)

    label_advance = float(font.getlength(label))
    message_advance = float(font.getlength(rendered_message))

    left_width = math.ceil(label_advance) + 2 * padding_x
    right_width = math.ceil(message_advance) + 2 * padding_x
    width = left_width + right_width

    return BadgeLayout(
        label=label,
        message=rendered_message,
        score=clamped,
        font_path=str(path),
        font_size=BADGE_FONT_SIZE,
        height=BADGE_HEIGHT,
        label_text_width=label_advance,
        message_text_width=message_advance,
        padding_x=padding_x,
        left_width=left_width,
        right_width=right_width,
        width=width,
        label_x=left_width / 2.0,
        message_x=left_width + right_width / 2.0,
        text_y=14,
    )


def _fmt_coord(value: float | int) -> str:
    """Render an SVG coordinate without redundant ``.0`` noise."""
    if isinstance(value, int):
        return str(value)
    rounded = round(float(value), 3)
    if rounded == int(rounded):
        return str(int(rounded))
    return f"{rounded:.3f}".rstrip("0").rstrip(".")


def render_badge(
    score: int,
    label: str = "canary",
    *,
    font_path: str | Path | None = None,
) -> str:
    """Render the badge SVG string with geometry measured from real fonts."""
    layout = compute_badge_layout(label, score, font_path=font_path)
    template = _env().get_template("badge.svg.j2")
    return str(
        template.render(
            label=label,
            message=layout.message,
            color=badge_fill_color(layout.score),
            width=layout.width,
            height=layout.height,
            left_width=layout.left_width,
            right_width=layout.right_width,
            label_x=_fmt_coord(layout.label_x),
            message_x=_fmt_coord(layout.message_x),
            text_y=layout.text_y,
            font_size=layout.font_size,
            font_family=DEFAULT_FONT_STACK,
        )
    )


def _parse_svg_dimension(value: str | None, default: float) -> float:
    if value is None:
        return default
    text = value.strip()
    if text.endswith("px"):
        text = text[:-2]
    return float(text)


def validate_badge_svg(
    svg_text: str,
    *,
    expected_width: int | float | None = None,
) -> dict[str, Any]:
    """Parse *svg_text* and assert every geometric element stays in range.

    Checks that the document is well-formed SVG, the root ``width``/``height``
    are positive, every rect (including the clipPath rectangle and the two
    background segments) is fully inside the root box, and every anchored
    text x/y coordinate lies inside it. Returns a small report dict. Raises
    :class:`BadgeSvgError` on any violation or parse failure.
    """
    try:
        root = ET.fromstring(svg_text)
    except ET.ParseError as exc:
        raise BadgeSvgError(f"badge SVG is not well-formed XML: {exc}") from exc

    def local(tag: str) -> str:
        return tag.rsplit("}", 1)[-1]

    if local(root.tag) != "svg":
        raise BadgeSvgError(f"expected <svg> root, got <{local(root.tag)}>")

    root_w = _parse_svg_dimension(root.attrib.get("width"), float(BADGE_HEIGHT))
    root_h = _parse_svg_dimension(root.attrib.get("height"), float(BADGE_HEIGHT))
    if root_w <= 0 or root_h <= 0:
        raise BadgeSvgError(f"badge dimensions must be positive, got {root_w}x{root_h}")
    if expected_width is not None and abs(root_w - float(expected_width)) > _GEOM_EPS:
        raise BadgeSvgError(
            f"badge width {root_w} does not match computed width {expected_width}"
        )

    checked = 0
    rects: list[dict[str, float]] = []
    for element in root.iter():
        name = local(element.tag)
        attrib = element.attrib

        if "width" in attrib:
            w = _parse_svg_dimension(attrib.get("width"), 0.0)
            x = _parse_svg_dimension(attrib.get("x"), 0.0)
            if w < -_GEOM_EPS:
                raise BadgeSvgError(f"<{name}> has negative width {w}")
            if x < -_GEOM_EPS or x + w > root_w + _GEOM_EPS:
                raise BadgeSvgError(
                    f"<{name}> rect overflows width {root_w}: x={x}, width={w} "
                    f"(right edge {x + w})"
                )
            if name == "rect":
                rects.append({"x": x, "width": w, "right": x + w})
            checked += 1

        if "height" in attrib:
            h = _parse_svg_dimension(attrib.get("height"), 0.0)
            y = _parse_svg_dimension(attrib.get("y"), 0.0)
            if h < -_GEOM_EPS:
                raise BadgeSvgError(f"<{name}> has negative height {h}")
            if y < -_GEOM_EPS or y + h > root_h + _GEOM_EPS:
                raise BadgeSvgError(
                    f"<{name}> rect overflows height {root_h}: y={y}, height={h} "
                    f"(bottom edge {y + h})"
                )
            checked += 1

        # Text anchors are points; the centered glyph runs are guaranteed by
        # the measured padding, but the anchor itself must be inside the box.
        if name == "text":
            if "x" in attrib:
                tx = _parse_svg_dimension(attrib.get("x"), 0.0)
                if not (-_GEOM_EPS <= tx <= root_w + _GEOM_EPS):
                    raise BadgeSvgError(f"<text> x={tx} outside badge width {root_w}")
            if "y" in attrib:
                ty = _parse_svg_dimension(attrib.get("y"), 0.0)
                if not (-_GEOM_EPS <= ty <= root_h + _GEOM_EPS):
                    raise BadgeSvgError(f"<text> y={ty} outside badge height {root_h}")
            checked += 1

    return {
        "width": root_w,
        "height": root_h,
        "elements_checked": checked,
        "rects": rects,
        "valid": True,
    }


# Descriptive alias for callers/tests that prefer a verb-first name.
validate_svg = validate_badge_svg


def generate_badge(
    history: list[dict[str, Any]],
    path: Path,
    *,
    label: str = "canary",
    font_path: str | Path | None = None,
) -> Path:
    """Write badge SVG from latest history entry (0% if empty).

    The score is clamped to 0–100 and the geometry is measured from a real
    font; a font probe failure propagates as :class:`BadgeFontError`.
    """
    score = int(history[-1]["score"]) if history else 0
    svg = render_badge(score, label=label, font_path=font_path)
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(svg, encoding="utf-8")
    return path
