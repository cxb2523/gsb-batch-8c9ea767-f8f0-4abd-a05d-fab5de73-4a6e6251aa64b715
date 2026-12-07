"""Acceptance tests for the canary badge geometry pipeline and PNG export.

Covers the task's required scenarios:

* normal history -> 600x80 PNG with grid + line pixels and a valid dynamic
  SVG badge whose elements stay inside ``width``;
* empty history -> blank grid PNG (grid only);
* single point -> dot horizontally centered;
* out-of-range scores (-5 / 150 / ...) -> clamped to 0/100, no out-of-bounds
  coordinates in either artifact;
* font probe failure -> explicit ``BadgeFontError`` (no silent fallback);
* PNG read-back verification rejects wrong size / corrupt files;
* the ``python -m canary.png_export`` CLI exits 0 on success and non-zero on
  verification/font failure.
"""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from canary.badge_gen import (
    BadgeFontError,
    BadgeSvgError,
    compute_badge_layout,
    probe_badge_font,
    render_badge,
    validate_badge_svg,
)
from canary.png_export import (
    CHART_HEIGHT,
    CHART_WIDTH,
    GRID_COLOR,
    LINE_COLOR,
    PngVerificationError,
    chart_points,
    coerce_scores,
    export_and_verify,
    history_scores,
    inspect_png,
    main as png_main,
    render_history_png,
    render_score_png,
    verify_png,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SVG_NS = "{http://www.w3.org/2000/svg}"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _history(*scores: int) -> list[dict[str, Any]]:
    return [
        {"ts": f"2026-06-0{i + 1}T00:00:00Z", "score": score}
        for i, score in enumerate(scores)
    ]


def _color_pixels(path: Path, color: tuple[int, int, int]) -> list[tuple[int, int]]:
    with Image.open(path) as im:
        rgb = im.convert("RGB")
        return [
            (x, y)
            for y in range(rgb.height)
            for x in range(rgb.width)
            if rgb.getpixel((x, y)) == color
        ]


def _parse_svg(svg: str) -> ET.Element:
    root = ET.fromstring(svg)
    assert root.tag == f"{SVG_NS}svg"
    return root


def _assert_all_rects_within_width(root: ET.Element) -> None:
    width = float(root.attrib["width"])
    height = float(root.attrib["height"])
    for elem in root.iter():
        name = elem.tag.replace(SVG_NS, "")
        if "width" in elem.attrib:
            w = float(elem.attrib["width"])
            x = float(elem.attrib.get("x", "0"))
            assert x >= 0, f"{name} x={x} negative"
            assert x + w <= width + 1e-6, (
                f"{name} rect right edge {x + w} > width {width}"
            )
        if "height" in elem.attrib:
            h = float(elem.attrib["height"])
            y = float(elem.attrib.get("y", "0"))
            assert y >= 0
            assert y + h <= height + 1e-6, f"{name} bottom {y + h} > height {height}"


# ---------------------------------------------------------------------------
# Font probing
# ---------------------------------------------------------------------------


def test_default_font_probe_succeeds() -> None:
    font_path = probe_badge_font()
    assert font_path.is_file()


def test_font_probe_failure_is_explicit(tmp_path: Path) -> None:
    missing = tmp_path / "no-such-font.ttf"
    with pytest.raises(BadgeFontError, match="No usable sans-serif font"):
        probe_badge_font(candidates=[missing], use_fontconfig=False)


def test_render_with_missing_font_raises_explicitly(tmp_path: Path) -> None:
    with pytest.raises(BadgeFontError):
        render_badge(90, font_path=tmp_path / "missing-font.ttf")


def test_explicit_font_env_override_failure_is_hard_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("CANARY_BADGE_FONT", str(tmp_path / "broken-env-font.ttf"))
    with pytest.raises(BadgeFontError, match="CANARY_BADGE_FONT"):
        probe_badge_font()
    with pytest.raises(BadgeFontError):
        render_badge(90)


# ---------------------------------------------------------------------------
# Badge dynamic geometry (A1 / A5)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("score", [0, 33, 75, 92, 100])
def test_render_badge_is_parseable_and_contained(score: int) -> None:
    svg = render_badge(score)
    root = _parse_svg(svg)
    _assert_all_rects_within_width(root)
    report = validate_badge_svg(svg)
    assert report["valid"] is True
    assert report["width"] == float(root.attrib["width"])


def test_long_label_with_100_percent_grows_width_and_stays_in_bounds() -> None:
    long_label = "a-very-long-canary-label-for-acceptance"
    short_svg = render_badge(100, label="canary")
    long_svg = render_badge(100, label=long_label)

    short_root = _parse_svg(short_svg)
    long_root = _parse_svg(long_svg)
    short_width = float(short_root.attrib["width"])
    long_width = float(long_root.attrib["width"])

    # The hardcoded 88px is gone: widths are measured and grow with content.
    assert long_width > 200
    assert long_width > short_width + 50
    assert float(long_root.attrib["height"]) == 20

    _assert_all_rects_within_width(long_root)
    report = validate_badge_svg(long_svg, expected_width=long_width)
    assert report["valid"]

    # clipPath rectangle and both segment blocks all use the dynamic geometry.
    clip_rect = next(
        e
        for e in long_root.iter()
        if e.tag == f"{SVG_NS}rect" and e.attrib.get("fill") == "#fff"
    )
    assert float(clip_rect.attrib["width"]) == long_width

    rects = [e for e in long_root.iter() if e.tag == f"{SVG_NS}rect"]
    bg_rects = [
        r
        for r in rects
        if r.attrib.get("fill") in ("#555", "#4c1", "#dfb317", "#e05d44")
    ]
    assert len(bg_rects) == 2
    left, right = bg_rects
    assert float(left.attrib["width"]) + float(right.attrib["width"]) == long_width
    assert float(right.attrib["x"]) == float(left.attrib["width"])

    # The label text anchor is the center of the left segment.
    texts = [e for e in long_root.iter() if e.tag == f"{SVG_NS}text"]
    label_text, message_text = texts
    assert label_text.text == long_label
    assert message_text.text == "100%"
    assert float(label_text.attrib["x"]) == float(left.attrib["width"]) / 2


def test_badge_width_matches_font_metrics_layout() -> None:
    layout = compute_badge_layout("canary", 92)
    svg = render_badge(92)
    root = _parse_svg(svg)
    assert float(root.attrib["width"]) == layout.width
    assert layout.left_width > layout.label_text_width
    assert layout.right_width > layout.message_text_width


@pytest.mark.parametrize(
    "raw,expected", [(-5, "0%"), (-100, "0%"), (150, "100%"), (999, "100%")]
)
def test_badge_clamps_out_of_range_scores(raw: int, expected: str) -> None:
    svg = render_badge(raw)
    assert expected in svg
    assert f">{raw}<" not in svg
    root = _parse_svg(svg)
    _assert_all_rects_within_width(root)
    validate_badge_svg(svg)


def test_badge_escapes_xml_special_chars_in_label() -> None:
    weird = "x<y> & z"
    svg = render_badge(80, label=weird)
    root = _parse_svg(svg)  # must be well-formed despite <, >, &
    texts = [e for e in root.iter() if e.tag == f"{SVG_NS}text"]
    assert texts[0].text == weird
    _assert_all_rects_within_width(root)


def test_validate_badge_svg_rejects_overflow() -> None:
    bad = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20">'
        '<rect width="90" height="20" fill="#555"/></svg>'
    )
    with pytest.raises(BadgeSvgError, match="overflows"):
        validate_badge_svg(bad)


def test_validate_badge_svg_rejects_malformed_xml() -> None:
    with pytest.raises(BadgeSvgError, match="well-formed"):
        validate_badge_svg("<svg><rect></svg>")


def test_generate_badge_writes_dynamic_file(tmp_path: Path) -> None:
    path = tmp_path / "badge.svg"
    from canary.badge_gen import generate_badge

    generate_badge(_history(150), path, label="extremely-long-label-name-xyz")
    content = path.read_text(encoding="utf-8")
    root = _parse_svg(content)
    assert float(root.attrib["width"]) > 150
    assert "100%" in content
    validate_badge_svg(content)


# ---------------------------------------------------------------------------
# PNG rendering: normal / empty / single / boundary / cap (A2, A3, A4)
# ---------------------------------------------------------------------------


def test_normal_history_png_dimensions_and_pixels(tmp_path: Path) -> None:
    history = _history(0, 25, 50, 75, 92)
    out = tmp_path / "chart.png"
    returned = render_history_png(history, out)
    assert returned == out
    assert out.is_file()

    # Re-open from disk exactly as the acceptance flow requires.
    with Image.open(out) as im:
        assert im.format == "PNG"
        assert im.size == (CHART_WIDTH, CHART_HEIGHT)

    check = verify_png(out, history)
    assert check.width == 600 and check.height == 80
    assert check.has_background and check.has_grid and check.has_line
    assert check.grid_pixels > 100
    assert check.line_pixels > 20

    grid_pts = _color_pixels(out, GRID_COLOR)
    line_pts = _color_pixels(out, LINE_COLOR)
    assert grid_pts and line_pts
    # Grid lines span the plot width around y = 4..76.
    grid_ys = {y for _, y in grid_pts}
    assert {4, 22, 40, 58, 76} <= grid_ys


def test_empty_history_produces_blank_grid_png(tmp_path: Path) -> None:
    out = tmp_path / "empty.png"
    render_history_png([], out)

    with Image.open(out) as im:
        assert im.format == "PNG"
        assert im.size == (600, 80)

    check = inspect_png(out)
    assert check.has_background
    assert check.has_grid
    assert check.line_pixels == 0
    assert not check.has_line

    # Context-aware verification accepts the intentional line-less chart.
    assert verify_png(out, []).has_grid
    check2 = verify_png(out, require_line=False)
    assert check2.has_grid and not check2.has_line

    # But a generic verify with data=None still demands the line color.
    with pytest.raises(PngVerificationError, match="line color"):
        verify_png(out)


def test_single_point_is_horizontally_centered(tmp_path: Path) -> None:
    out = tmp_path / "single.png"
    render_history_png(_history(80), out)

    with Image.open(out) as im:
        assert im.size == (600, 80)

    check = verify_png(out, _history(80))
    assert check.has_line
    line_pts = _color_pixels(out, LINE_COLOR)
    assert line_pts, "single point must draw a dot in line color"
    xs = [x for x, _ in line_pts]
    ys = [y for _, y in line_pts]
    # Dot radius 3 centered at x=300 -> all pixels within [297, 303].
    assert min(xs) >= 296 and max(xs) <= 304
    assert abs(sum(xs) / len(xs) - 300) <= 1.5
    # score 80 -> y = 4 + 72*(1-0.8) = 18.4 -> rounded 18.
    assert abs(sum(ys) / len(ys) - 18) <= 2.5
    assert max(ys) <= 22 and min(ys) >= 14


@pytest.mark.parametrize("raw_scores", [(-5,), (150,), (-5, 150), (-100, 200, 0, 100)])
def test_out_of_range_scores_are_clamped_without_out_of_bounds_coords(
    tmp_path: Path, raw_scores: tuple[int, ...]
) -> None:
    history = _history(*raw_scores)
    scores = history_scores(history)
    assert all(0 <= s <= 100 for s in scores)

    points = chart_points(scores)
    for x, y in points:
        assert 0 <= x < CHART_WIDTH
        assert 0 <= y < CHART_HEIGHT

    out = tmp_path / "bounds.png"
    check = export_and_verify(history, out)
    assert check.width == 600 and check.height == 80
    assert check.has_grid and check.has_line

    # Extreme clamped values land exactly on the top/bottom grid rows.
    line_pts = _color_pixels(out, LINE_COLOR)
    ys = {y for _, y in line_pts}
    if any(s >= 100 for s in scores):
        assert min(ys) <= 6  # top dot/line reaches the y=4 grid row
    if any(s <= 0 for s in scores):
        assert max(ys) >= 74  # bottom reaches the y=76 grid row


def test_only_last_50_points_are_plotted() -> None:
    history = _history(*range(60))
    scores = history_scores(history)
    assert len(scores) == 50
    assert scores[0] == 10 and scores[-1] == 59

    assert len(coerce_scores([1, 2, 3])) == 3
    assert coerce_scores(None) == []
    assert coerce_scores(_history(1, 2)) == [1, 2]


def test_png_size_is_independent_of_point_count(tmp_path: Path) -> None:
    empty = tmp_path / "empty.png"
    fifty = tmp_path / "fifty.png"
    render_score_png([], empty)
    render_score_png(list(range(50)), fifty)
    with Image.open(empty) as a, Image.open(fifty) as b:
        assert a.size == b.size == (600, 80)


def test_verify_png_rejects_wrong_dimensions(tmp_path: Path) -> None:
    bad = tmp_path / "bad-size.png"
    Image.new("RGB", (10, 10), (255, 0, 0)).save(bad, format="PNG")
    with pytest.raises(PngVerificationError, match="600x80"):
        verify_png(bad)


def test_verify_png_rejects_corrupt_file(tmp_path: Path) -> None:
    corrupt = tmp_path / "corrupt.png"
    corrupt.write_text("this is not a png", encoding="utf-8")
    with pytest.raises(PngVerificationError, match="re-open"):
        inspect_png(corrupt)


# ---------------------------------------------------------------------------
# End-to-end CLI / process exit codes (A4)
# ---------------------------------------------------------------------------


def _write_history(path: Path, scores: list[int]) -> Path:
    lines = [
        json.dumps({"ts": f"2026-06-0{i + 1}T00:00:00Z", "score": s})
        for i, s in enumerate(scores)
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def test_cli_main_success_writes_and_verifies(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    hist = _write_history(tmp_path / "history.jsonl", [90, 88, 92, 75])
    out_dir = tmp_path / "artifacts"
    code = png_main(["--history", str(hist), "--out-dir", str(out_dir)])
    assert code == 0
    report = json.loads(capsys.readouterr().out)
    assert report["ok"] is True
    assert report["plotted_points"] == 4
    assert (out_dir / "badge.svg").is_file()
    assert (out_dir / "score-history.png").is_file()
    assert report["png"]["width"] == 600
    assert report["png"]["height"] == 80
    assert report["png"]["has_line"] is True
    assert report["badge"]["valid"] is True


def test_cli_main_empty_history_succeeds(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    hist = _write_history(tmp_path / "empty.jsonl", [])
    out_dir = tmp_path / "empty-art"
    code = png_main(["--history", str(hist), "--out-dir", str(out_dir)])
    assert code == 0
    report = json.loads(capsys.readouterr().out)
    assert report["plotted_points"] == 0
    assert report["png"]["has_grid"] is True
    assert report["png"]["has_line"] is False


def test_cli_main_font_failure_returns_nonzero(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    hist = _write_history(tmp_path / "history.jsonl", [90])
    out_dir = tmp_path / "artifacts"
    missing_font = tmp_path / "no-font.ttf"
    code = png_main(
        [
            "--history",
            str(hist),
            "--out-dir",
            str(out_dir),
            "--font",
            str(missing_font),
        ]
    )
    assert code == 1
    err = capsys.readouterr().err
    assert "FAILED" in err and "BadgeFontError" in err


def test_cli_subprocess_exit_codes(tmp_path: Path) -> None:
    hist = _write_history(tmp_path / "history.jsonl", [80, 85])
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO_ROOT) + os.pathsep + env.get("PYTHONPATH", "")

    ok = subprocess.run(
        [
            sys.executable,
            "-m",
            "canary.png_export",
            "--history",
            str(hist),
            "--out-dir",
            str(tmp_path / "ok"),
        ],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert ok.returncode == 0, ok.stderr
    assert (tmp_path / "ok" / "score-history.png").is_file()

    bad = subprocess.run(
        [
            sys.executable,
            "-m",
            "canary.png_export",
            "--history",
            str(hist),
            "--out-dir",
            str(tmp_path / "bad"),
            "--font",
            str(tmp_path / "missing.ttf"),
        ],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert bad.returncode != 0
    assert "BadgeFontError" in bad.stderr


# ---------------------------------------------------------------------------
# API compatibility surface (alternate entry points / byte output)
# ---------------------------------------------------------------------------


def test_byte_render_is_valid_png_with_contract_size() -> None:
    from canary.png_export import render_chart_png_bytes

    data = render_chart_png_bytes(_history(10, 50, 90))
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    with Image.open(io.BytesIO(data)) as im:
        assert im.format == "PNG"
        assert im.size == (600, 80)


@pytest.mark.parametrize(
    "entry_name",
    [
        "export_png",
        "generate_png",
        "render_png",
        "render_chart_png",
        "generate_chart_png",
    ],
)
def test_path_entry_aliases_accept_history(tmp_path: Path, entry_name: str) -> None:
    import canary.png_export as mod

    entry = getattr(mod, entry_name)
    out = tmp_path / f"{entry_name}.png"
    entry(_history(70, 80), out)
    check = inspect_png(out)
    assert check.width == 600 and check.height == 80 and check.has_line


def test_dashboard_gen_reexports_png_entry(tmp_path: Path) -> None:
    from canary.dashboard_gen import (
        generate_sparkline_png,
        render_sparkline_png,
    )

    out = tmp_path / "spark.png"
    render_sparkline_png(_history(55), out)
    assert inspect_png(out).has_line
    out2 = tmp_path / "spark2.png"
    generate_sparkline_png(_history(55), out2)
    assert inspect_png(out2).has_line


def test_png_export_module_reexports_badge_api() -> None:
    from canary.png_export import (
        BadgeFontError as ReExportedFontError,
        render_badge as re_exported_render_badge,
    )

    assert ReExportedFontError is BadgeFontError
    assert "92%" in re_exported_render_badge(92)
