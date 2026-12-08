import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPT_DIR = Path(__file__).resolve().parents[1] / "see" / "scripts"
sys.path.insert(0, str(SCRIPT_DIR))

import parse_media


class ProviderOrderTests(unittest.TestCase):
    def test_image_and_video_defaults_stay_distinct(self) -> None:
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(
                parse_media.provider_order("auto", {}),
                list(parse_media.DEFAULT_PROVIDER_ORDER),
            )
            self.assertEqual(
                parse_media.video_provider_order("auto", {}),
                list(parse_media.DEFAULT_VIDEO_PROVIDER_ORDER),
            )


class LocalBackendTests(unittest.TestCase):
    def test_macos_uses_system_vision_without_swift(self) -> None:
        image = Path("/tmp/test.png")

        def find_command(name: str) -> str | None:
            return "/usr/bin/osascript" if name == "osascript" else None

        with (
            patch.object(parse_media.sys, "platform", "darwin"),
            patch.object(parse_media.shutil, "which", side_effect=find_command),
            patch.object(
                parse_media,
                "run_json",
                return_value={"backend": "macos-vision", "items": []},
            ) as run_json,
        ):
            result = parse_media.macos_ocr(image)

        self.assertEqual(result["backend"], "macos-vision")
        command = run_json.call_args.args[0]
        self.assertEqual(command[:3], ["/usr/bin/osascript", "-l", "JavaScript"])
        self.assertEqual(Path(command[3]), parse_media.MACOS_OCR_JXA_SCRIPT)

    def test_setup_hints_are_actionable(self) -> None:
        cases = {
            "darwin": "macOS 10.15",
            "win32": "语言选项",
            "linux": "sudo apt install tesseract-ocr",
        }
        for platform, expected in cases.items():
            with self.subTest(platform=platform), patch.object(
                parse_media.sys,
                "platform",
                platform,
            ):
                self.assertIn(expected, parse_media.local_setup_hint())


class SvgPreparationTests(unittest.TestCase):
    SVG_TEXT = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" '
        'viewBox="0 0 120 40">'
        '<rect width="120" height="40" fill="white"/>'
        '<text x="8" y="26" font-size="16" fill="black">Hello SVG</text>'
        "</svg>"
    )

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="see-test-")
        self.tmp_dir = Path(self._tmp.name)
        self.svg = self.tmp_dir / "sample.svg"
        self.svg.write_text(self.SVG_TEXT, encoding="utf-8")
        self.png = self.tmp_dir / "sample.png"
        self.png.write_bytes(b"\x89PNG\r\n\x1a\n")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_non_svg_paths_pass_through_untouched(self) -> None:
        for suffix in (".png", ".jpg", ".webp", ".bmp"):
            with self.subTest(suffix=suffix):
                image = self.tmp_dir / f"image{suffix}"
                image.write_bytes(b"x")
                with patch.object(parse_media.shutil, "which", side_effect=AssertionError("must not probe tools")):
                    prepared, converter = parse_media.prepare_local_image(image, self.tmp_dir, 1)
                self.assertEqual(prepared, image)
                self.assertIsNone(converter)

    def test_imagemagick_is_tried_first(self) -> None:
        def find_command(name: str) -> str | None:
            return "/usr/bin/magick" if name == "magick" else None

        def fake_run(command, **kwargs):
            self.assertEqual(command[0], "/usr/bin/magick")
            Path(command[-1]).write_bytes(b"png-bytes")

        with (
            patch.object(parse_media.sys, "platform", "darwin"),
            patch.object(parse_media.shutil, "which", side_effect=find_command),
            patch.object(parse_media.subprocess, "run", side_effect=fake_run) as run,
        ):
            prepared, converter = parse_media.prepare_local_image(self.svg, self.tmp_dir, 7)

        self.assertEqual(prepared, self.tmp_dir / "converted-7.png")
        self.assertEqual(converter, parse_media.SVG_CONVERTER_IMAGEMAGICK)
        self.assertEqual(run.call_count, 1)

    def test_sips_is_used_only_when_imagemagick_missing_on_macos(self) -> None:
        def find_command(name: str) -> str | None:
            return "/usr/bin/sips" if name == "sips" else None

        def fake_run(command, **kwargs):
            self.assertEqual(command[:2], ["/usr/bin/sips", "-s"])
            Path(command[-1]).write_bytes(b"png-bytes")

        with (
            patch.object(parse_media.sys, "platform", "darwin"),
            patch.object(parse_media.shutil, "which", side_effect=find_command),
            patch.object(parse_media.subprocess, "run", side_effect=fake_run) as run,
        ):
            prepared, converter = parse_media.prepare_local_image(self.svg, self.tmp_dir, 2)

        self.assertEqual(prepared, self.tmp_dir / "converted-2.png")
        self.assertEqual(converter, parse_media.SVG_CONVERTER_SIPS)
        self.assertEqual(run.call_count, 1)

    def test_sips_is_not_considered_off_macos(self) -> None:
        def find_command(name: str) -> str | None:
            return "/usr/bin/sips" if name == "sips" else None

        with (
            patch.object(parse_media.sys, "platform", "win32"),
            patch.object(parse_media.shutil, "which", side_effect=find_command),
            patch.object(parse_media.subprocess, "run") as run,
        ):
            with self.assertRaises(RuntimeError) as caught:
                parse_media.prepare_local_image(self.svg, self.tmp_dir, 1)

        self.assertIn("ImageMagick", str(caught.exception))
        run.assert_not_called()

    def test_failed_imagemagick_falls_through_to_sips(self) -> None:
        def find_command(name: str) -> str | None:
            return {
                "magick": "/usr/bin/magick",
                "sips": "/usr/bin/sips",
            }.get(name)

        calls: list[list[str]] = []

        def fake_run(command, **kwargs):
            calls.append(command)
            if command[0].endswith("magick"):
                raise parse_media.subprocess.CalledProcessError(
                    1, command, output=b"", stderr=b"magick delegate failed"
                )
            Path(command[-1]).write_bytes(b"png-bytes")

        with (
            patch.object(parse_media.sys, "platform", "darwin"),
            patch.object(parse_media.shutil, "which", side_effect=find_command),
            patch.object(parse_media.subprocess, "run", side_effect=fake_run),
        ):
            prepared, converter = parse_media.prepare_local_image(self.svg, self.tmp_dir, 3)

        self.assertEqual(converter, parse_media.SVG_CONVERTER_SIPS)
        self.assertEqual(prepared, self.tmp_dir / "converted-3.png")
        self.assertEqual([call[0] for call in calls], ["/usr/bin/magick", "/usr/bin/sips"])

    def test_no_converter_returns_actionable_error(self) -> None:
        with (
            patch.object(parse_media.sys, "platform", "linux"),
            patch.object(parse_media.shutil, "which", return_value=None),
        ):
            with self.assertRaises(RuntimeError) as caught:
                parse_media.prepare_local_image(self.svg, self.tmp_dir, 1)

        message = str(caught.exception)
        self.assertIn("SVG", message)
        self.assertIn("ImageMagick", message)
        self.assertNotIn("requires ImageMagick", message)

    def test_empty_conversion_output_is_treated_as_failure(self) -> None:
        def find_command(name: str) -> str | None:
            return "/usr/bin/magick" if name == "magick" else None

        with (
            patch.object(parse_media.sys, "platform", "linux"),
            patch.object(parse_media.shutil, "which", side_effect=find_command),
            patch.object(parse_media.subprocess, "run"),
        ):
            with self.assertRaises(RuntimeError) as caught:
                parse_media.prepare_local_image(self.svg, self.tmp_dir, 1)

        self.assertIn("no output file", str(caught.exception))
        self.assertFalse((self.tmp_dir / "converted-1.png").exists())

    def test_hint_survives_outer_error_truncation_with_long_stderr(self) -> None:
        def find_command(name: str) -> str | None:
            return "/usr/bin/magick" if name == "magick" else None

        def fake_run(command, **kwargs):
            raise parse_media.subprocess.CalledProcessError(
                1, command, output=b"", stderr=("delegate failure " * 60).encode()
            )

        with (
            patch.object(parse_media.sys, "platform", "linux"),
            patch.object(parse_media.shutil, "which", side_effect=find_command),
            patch.object(parse_media.subprocess, "run", side_effect=fake_run),
        ):
            with self.assertRaises(RuntimeError) as caught:
                parse_media.prepare_local_image(self.svg, self.tmp_dir, 1)

        # main() wraps every error in safe_error(), which clips to 300 chars.
        clipped = parse_media.safe_error(caught.exception)
        self.assertLessEqual(len(clipped), 300)
        self.assertIn("SVG", clipped)
        self.assertIn("ImageMagick", clipped)
        self.assertIn("apt install imagemagick", clipped)

    def test_parallel_jobs_keep_isolated_indexed_outputs(self) -> None:
        from concurrent.futures import ThreadPoolExecutor

        def find_command(name: str) -> str | None:
            return "/usr/bin/magick" if name == "magick" else None

        def fake_run(command, **kwargs):
            Path(command[-1]).write_bytes(f"png-{command[-1]}".encode())

        def convert(index: int) -> str:
            prepared, converter = parse_media.prepare_local_image(
                self.svg, self.tmp_dir, index
            )
            self.assertEqual(converter, parse_media.SVG_CONVERTER_IMAGEMAGICK)
            return prepared.name

        with (
            patch.object(parse_media.shutil, "which", side_effect=find_command),
            patch.object(parse_media.subprocess, "run", side_effect=fake_run),
        ):
            with ThreadPoolExecutor(max_workers=4) as executor:
                names = sorted(executor.map(convert, range(1, 5)))

        self.assertEqual(names, [f"converted-{i}.png" for i in range(1, 5)])
        for index in range(1, 5):
            produced = self.tmp_dir / f"converted-{index}.png"
            self.assertTrue(produced.is_file())
            self.assertEqual(produced.read_bytes(), f"png-{produced}".encode())


class LocalSvgReportTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="see-test-")
        self.tmp_dir = Path(self._tmp.name)
        self.svg = self.tmp_dir / "sample.svg"
        self.svg.write_text("<svg></svg>", encoding="utf-8")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _fake_ocr(self, converter: str | None, backend: str = "tesseract:eng"):
        def fake_prepare(path: Path, tmp_dir: Path, index: int):
            if converter is None:
                return path, None
            converted = tmp_dir / f"converted-{index}.png"
            converted.write_bytes(b"png")
            return converted, converter

        return fake_prepare, {
            "backend": backend,
            "width": 120,
            "height": 40,
            "items": [{"text": "Hello SVG", "confidence": 0.95}],
        }

    def test_report_records_svg_conversion_and_final_backend(self) -> None:
        fake_prepare, ocr_payload = self._fake_ocr(parse_media.SVG_CONVERTER_SIPS)
        with (
            patch.object(parse_media, "prepare_local_image", side_effect=fake_prepare),
            patch.object(parse_media, "local_ocr", return_value=(ocr_payload, [])),
        ):
            result = parse_media.local_result(self.svg, self.tmp_dir, 1, "auto", "")

        self.assertIn("SVG 转换：macOS sips → 临时 PNG", result.text)
        self.assertIn("本地后端：tesseract:eng", result.text)
        self.assertIn("尺寸：120 × 40", result.text)
        self.assertIn("Hello SVG", result.text)
        self.assertEqual(result.backend, "local:tesseract:eng")
        self.assertEqual(
            result.attempts[0]["detail"], "svg:sips -> tesseract:eng"
        )

    def test_report_for_plain_image_keeps_original_format(self) -> None:
        png = self.tmp_dir / "sample.png"
        png.write_bytes(b"\x89PNG")
        fake_prepare, ocr_payload = self._fake_ocr(None)
        with (
            patch.object(parse_media, "prepare_local_image", side_effect=fake_prepare),
            patch.object(parse_media, "local_ocr", return_value=(ocr_payload, [])),
        ):
            result = parse_media.local_result(png, self.tmp_dir, 1, "auto", "")

        self.assertNotIn("SVG 转换", result.text)
        self.assertIn("本地后端：tesseract:eng", result.text)
        self.assertEqual(result.attempts[0]["detail"], "tesseract:eng")

    def test_conversion_failure_surfaces_actionable_error(self) -> None:
        def fail_prepare(path: Path, tmp_dir: Path, index: int):
            raise RuntimeError(
                "SVG 本地分析需要先转换为 PNG，但所有转换方式均失败。"
                + parse_media.svg_setup_hint()
            )

        with (
            patch.object(parse_media, "prepare_local_image", side_effect=fail_prepare),
            patch.object(parse_media, "local_ocr") as local_ocr,
        ):
            with self.assertRaises(RuntimeError) as caught:
                parse_media.local_result(self.svg, self.tmp_dir, 1, "auto", "")

        self.assertIn("ImageMagick", str(caught.exception))
        local_ocr.assert_not_called()


class RoutingTests(unittest.TestCase):
    def test_cloud_route_passes_svg_through_without_rasterizing(self) -> None:
        svg = Path("/tmp/sample.svg")
        provider = parse_media.Provider(
            name="zenmux",
            api_key="secret",
            base_url="https://example.test/v1",
            model="test-model",
        )
        with (
            patch.object(parse_media, "resolve_provider", return_value=provider),
            patch.object(parse_media, "call_provider", return_value="cloud answer") as call,
            patch.object(parse_media, "prepare_local_image") as prepare,
        ):
            result = parse_media.route_image(
                svg, 1, {"ZENMUX_API_KEY": "secret"}, ["zenmux"], "task",
                Path("/tmp"), "auto", "", "", "",
            )

        self.assertEqual(result.backend, "zenmux")
        self.assertEqual(result.text, "cloud answer")
        prepare.assert_not_called()
        self.assertEqual(call.call_args.args[1], [svg])


if __name__ == "__main__":
    unittest.main()
