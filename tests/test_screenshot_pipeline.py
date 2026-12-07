"""Offline pipeline checks for Render Screenshot using a fake bpy/imbuf world.

Exercises the real operator methods (not a copy of the logic):
  • _capture_tiles  — clamped capture sizes and a region that resizes mid-capture
                      must fill the canvas exactly once (no gap, no duplicate pixel)
  • _restore_ui     — a user-maximized editor is never toggled; an editor the
                      capture maximized is restored; overlays and view come back
  • _write_output   — a failing image writer leaves no file behind and returns error

Run with:
    python -I tests/test_screenshot_pipeline.py
"""
import importlib.util
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_DIR = os.path.join(HERE, os.pardir, "Launch_RenderKit")
failures = []


def check(name, condition, detail=""):
	if condition:
		print(f"PASS  {name}")
	else:
		failures.append(name)
		print(f"FAIL  {name}  {detail}")


# --------------------------------------------------------------------------
# Fake bpy / imbuf -----------------------------------------------------------

class TempOverride:
	def __init__(self, **kw):
		self.kw = kw

	def __enter__(self):
		sys.modules["bpy"]._overrides.append(self.kw)
		return self

	def __exit__(self, *exc):
		sys.modules["bpy"]._overrides.pop()
		return False


class _Current:
	@staticmethod
	def awe():
		return sys.modules["bpy"]._overrides[-1] if sys.modules["bpy"]._overrides else {}


class FakeView2D:
	def __init__(self):
		# bottom-left view coordinate and pixels-per-view-unit
		self.xmin = 0.0
		self.ymin = 0.0
		self.ppu = 1.0
		self.maxzoom = 1e9
		self.minzoom = 1e-6

	def region_to_view(self, rx, ry):
		return (self.xmin + rx / self.ppu, self.ymin + ry / self.ppu)

	def view_to_region(self, vx, vy, clip=True):
		return ((vx - self.xmin) * self.ppu, (vy - self.ymin) * self.ppu)


class FakeRegion:
	def __init__(self, width, height, inset=0):
		self.type = "WINDOW"
		self.width = width
		self.height = height
		self.x = 0
		self.y = 0
		self.inset = inset
		self.view2d = FakeView2D()


class FakeOverlay:
	def __init__(self):
		self.show_context_path = True
		self.show_text_info = True


class FakeSpace:
	def __init__(self):
		self.overlay = FakeOverlay()
		self.edit_tree = object()
		self.node_tree = None


class FakeArea:
	def __init__(self, region):
		self.type = "NODE_EDITOR"
		self.width = region.width
		self.height = region.height
		self.regions = [region]
		self.spaces = types.SimpleNamespace(active=FakeSpace())


class FakeScreen:
	def __init__(self, area):
		self.areas = [area]
		self.show_fullscreen = False


class FakeWindow:
	def __init__(self, screen, tile_value=1):
		self.screen = screen
		self.tile_value = tile_value
		self.screenshot_calls = 0
		self.on_screenshot = None  # optional hook(region) -> mutate before read

	def screenshot(self, region=None, use_alpha=False):
		(x0, y0), (x1, y1) = region
		import numpy as np
		h = y1 - y0
		w = x1 - x0
		self.screenshot_calls += 1
		if self.on_screenshot:
			self.on_screenshot(self.screenshot_calls)
		return np.full((h, w, 4), self.tile_value, dtype=np.uint8)


def make_bpy():
	bpy = types.ModuleType("bpy")
	bpy._overrides = []
	bpy.types = types.SimpleNamespace(
		Operator=type("Operator", (), {
			"report": lambda self, level, msg: None,
		}),
		Panel=type("Panel", (), {}),
	)
	bpy.context = types.SimpleNamespace(
		temp_override=lambda **kw: TempOverride(**kw),
		preferences=types.SimpleNamespace(system=types.SimpleNamespace(ui_scale=1.0)),
	)
	bpy.path = types.SimpleNamespace(abspath=lambda p: os.path.abspath(p))
	bpy.data = types.SimpleNamespace(filepath="")

	# operators ----------------------------------------------------------------
	def zoom_border(exec_context=None, **kwargs):
		xmin = kwargs["xmin"]; xmax = kwargs["xmax"]; ymin = kwargs["ymin"]; ymax = kwargs["ymax"]
		region = _Current.awe().get("region")
		if region is None:
			return {"CANCELLED"}
		v2d = region.view2d
		# Reconstruct the requested view rect from the region-space rect.
		req_xmin = v2d.xmin + xmin / v2d.ppu
		req_xmax = v2d.xmin + xmax / v2d.ppu
		req_ymin = v2d.ymin + ymin / v2d.ppu
		req_ymax = v2d.ymin + ymax / v2d.ppu
		span_x = req_xmax - req_xmin
		if span_x <= 0:
			return {"CANCELLED"}
		requested = region.width / span_x
		actual = min(max(requested, v2d.minzoom), v2d.maxzoom)
		# Keep the requested center, apply clamped density.
		cx = (req_xmin + req_xmax) * 0.5
		cy = (req_ymin + req_ymax) * 0.5
		v2d.ppu = actual
		v2d.xmin = cx - (region.width * 0.5) / actual
		v2d.ymin = cy - (region.height * 0.5) / actual
		return {"FINISHED"}

	def redraw_timer(type="DRAW_WIN_SWAP", iterations=1):
		return {"FINISHED"}

	def screen_full_area(use_hide_panels=False):
		win = _Current.awe().get("window")
		screen = win.screen if win else None
		if screen is None:
			return {"CANCELLED"}
		screen.show_fullscreen = not screen.show_fullscreen
		return {"FINISHED"}

	bpy.ops = types.SimpleNamespace(
		view2d=types.SimpleNamespace(zoom_border=staticmethod(zoom_border)),
		wm=types.SimpleNamespace(redraw_timer=staticmethod(redraw_timer)),
		screen=types.SimpleNamespace(screen_full_area=staticmethod(screen_full_area)),
	)
	return bpy


def make_imbuf():
	imbuf = types.ModuleType("imbuf")

	class Buf:
		def __init__(self, size, planes, buffer_type):
			import numpy as np
			self._arr = np.zeros((size[1], size[0], 4), dtype=np.uint8)
			self.file_type = None
			self.quality = None
			self.compress = None

		def with_buffer(self, write=False):
			arr = self._arr

			class CM:
				def __enter__(self):
					return arr

				def __exit__(self, *exc):
					return False
			return CM()

	imbuf._fail_write = False

	def new(size, planes=32, buffer_type="BYTE"):
		return Buf(size, planes, buffer_type)

	def write(buf, filepath):
		if imbuf._fail_write:
			raise RuntimeError("simulated disk failure")
		with open(filepath, "wb") as handle:
			handle.write(b"\x89PNG-fake")

	imbuf.new = new
	imbuf.write = write
	return imbuf


def load_operator_module(bpy, imbuf):
	"""Load render_screenshot under a synthetic package with stubbed siblings."""
	import numpy  # noqa: F401  (real numpy is used by the operator)
	sys.modules["bpy"] = bpy
	sys.modules["imbuf"] = imbuf

	pkg = types.ModuleType("rk")
	pkg.__path__ = [PKG_DIR]
	sys.modules["rk"] = pkg

	stub = types.ModuleType("rk.render_variables")
	stub.replace_variables = lambda scene, s, **kw: s
	stub.renderkit_variable_ui = lambda *a, **k: None
	sys.modules["rk.render_variables"] = stub

	stub = types.ModuleType("rk.utility_filecheck")
	stub.check_existing_and_increment = lambda p, overwrite=False: p
	sys.modules["rk.utility_filecheck"] = stub

	stub = types.ModuleType("rk.utility_time")
	stub.seconds_to_readable = lambda s: str(s)
	sys.modules["rk.utility_time"] = stub

	stub = types.ModuleType("rk.utility_panel")
	stub.register_panels = lambda *a: None
	stub.unregister_panels = lambda *a: None
	sys.modules["rk.utility_panel"] = stub

	# Real geometry helper
	spec = importlib.util.spec_from_file_location(
		"rk.utility_screenshot", os.path.join(PKG_DIR, "utility_screenshot.py"))
	util = importlib.util.module_from_spec(spec)
	sys.modules["rk.utility_screenshot"] = util
	spec.loader.exec_module(util)

	spec = importlib.util.spec_from_file_location(
		"rk.render_screenshot", os.path.join(PKG_DIR, "render_screenshot.py"))
	module = importlib.util.module_from_spec(spec)
	sys.modules["rk.render_screenshot"] = module
	spec.loader.exec_module(module)
	return module, util


# --------------------------------------------------------------------------
# Tracking canvas: a numpy array plus a per-pixel write counter. The operator
# reads sub-arrays (`canvas[rows, cols]`) and writes into them, so return a
# small proxy that records which pixels were actually assigned.
class CanvasProxy:
	def __init__(self, data, writes, rows, cols):
		self.data = data
		self.writes = writes
		self.rows = rows
		self.cols = cols

	def __getitem__(self, mask):
		return self.data[self.rows, self.cols][mask]

	def __setitem__(self, mask, value):
		# Need the 2-D footprint of the boolean mask to count writes.
		import numpy as np
		sub = self.data[self.rows, self.cols]
		if isinstance(mask, np.ndarray) and mask.dtype == bool:
			written = np.zeros(mask.shape, dtype=bool)
			written[mask] = True
		else:
			written = np.ones(sub.shape[:2], dtype=bool)
		self.writes[self.rows, self.cols] += written.astype(np.int32)
		self.data[self.rows, self.cols][mask] = value


class TrackingCanvas:
	def __init__(self, out_w, out_h):
		import numpy as np
		self.data = np.zeros((out_h, out_w, 4), dtype=np.uint8)
		self.writes = np.zeros((out_h, out_w), dtype=np.int32)

	def __getitem__(self, key):
		if isinstance(key, tuple) and len(key) == 2 \
				and isinstance(key[0], slice) and isinstance(key[1], slice):
			return CanvasProxy(self.data, self.writes, key[0], key[1])
		return self.data[key]

	def __setitem__(self, key, value):
		rows, cols = key
		self.writes[rows, cols] += 1
		self.data[key] = value


def run_tiling(module, out_w, out_h, region_w, region_h, inset, resize_after=None, resize_to=None):
	bpy = sys.modules["bpy"]
	region = FakeRegion(region_w, region_h)
	area = FakeArea(region)
	screen = FakeScreen(area)
	window = FakeWindow(screen)

	def hook(call_index):
		if resize_after and call_index == resize_after and resize_to:
			region.width, region.height = resize_to
			area.width, area.height = resize_to
	window.on_screenshot = hook

	context = types.SimpleNamespace(
		temp_override=lambda **kw: TempOverride(**kw),
	)
	operator = object.__new__(module.RENDERKIT_OT_screenshot_render)
	canvas = TrackingCanvas(out_w, out_h)
	ppu = 1.0
	bxmin, bymin = 0.0, 0.0
	operator._capture_tiles(context, window, area, region, canvas, bxmin, bymin,
		ppu, inset, out_w, out_h)
	return canvas


def test_tiling():
	module = sys.modules["rk.render_screenshot"]
	cases = [
		# out_w, out_h, region_w, region_h, inset
		(500, 260, 220, 180, 10),
		(64, 64, 200, 200, 10),     # output smaller than one capture
		(101, 77, 90, 60, 8),
		(1000, 700, 150, 120, 10),  # many tiles
		(200, 150, 40, 30, 5),      # capture much smaller than output
		(1000, 3, 60, 60, 10),      # single-pixel-height rows
		(3, 1000, 60, 60, 10),      # single-pixel-width columns
		(7, 7, 7, 7, 0),            # one exact capture, no inset
	]
	for case in cases:
		out_w, out_h, rw, rh, inset = case
		canvas = run_tiling(module, out_w, out_h, rw, rh, inset)
		written = canvas.writes
		check(f"tiling covers every pixel once {case}",
			(written == 1).all(), detail=f"min={written.min()} max={written.max()}")

	# Region grows/shrinks mid-capture — coverage must still be exact.
	for resize in [(120, 90), (260, 240), (70, 50)]:
		canvas = run_tiling(module, 600, 400, 180, 140, 10,
			resize_after=3, resize_to=resize)
		written = canvas.writes
		check(f"tiling survives mid-capture resize to {resize}",
			(written >= 1).all() and (written == 1).sum() == written.size,
			detail=f"min={written.min()} max={written.max()}")

	# Whole canvas must be the tile value (1) — no zero holes left by skipped strips.
	canvas = run_tiling(module, 500, 260, 220, 180, 10)
	check("no unwritten (zero) pixels remain", (canvas.data[..., 0] == 1).all())


# --------------------------------------------------------------------------
def test_restore():
	module = sys.modules["rk.render_screenshot"]
	operator = object.__new__(module.RENDERKIT_OT_screenshot_render)
	bpy = sys.modules["bpy"]

	# Case 1: user already maximized — must stay maximized.
	region = FakeRegion(200, 150)
	area = FakeArea(region)
	screen = FakeScreen(area)
	screen.show_fullscreen = True
	window = FakeWindow(screen)
	context = types.SimpleNamespace(temp_override=lambda **kw: TempOverride(**kw))
	operator._restore_ui(context, window, was_fullscreen=True, entered_fullscreen=False,
		orig_show_path=True, orig_show_text=True, orig_ppu=1.0, orig_cx=50.0, orig_cy=40.0,
		capture_error=None)
	check("already-maximized editor stays maximized", screen.show_fullscreen is True)

	# Case 2: capture entered fullscreen — must exit, restore overlays and view.
	region = FakeRegion(200, 150)
	area = FakeArea(region)
	screen = FakeScreen(area)
	window = FakeWindow(screen)
	screen.show_fullscreen = True  # state after the capture maximized it
	context = types.SimpleNamespace(temp_override=lambda **kw: TempOverride(**kw))
	# Simulate overlays hidden by the capture
	area.spaces.active.overlay.show_context_path = False
	area.spaces.active.overlay.show_text_info = False
	operator._restore_ui(context, window, was_fullscreen=False, entered_fullscreen=True,
		orig_show_path=True, orig_show_text=True, orig_ppu=1.0, orig_cx=50.0, orig_cy=40.0,
		capture_error=None)
	check("capture-entered fullscreen is exited", screen.show_fullscreen is False)
	check("overlay context path restored", area.spaces.active.overlay.show_context_path is True)
	check("overlay text info restored", area.spaces.active.overlay.show_text_info is True)
	# View center should be back at the saved center
	half = (region.width * 0.5) / region.view2d.ppu
	check("view center restored",
		abs((region.view2d.xmin + half) - 50.0) < 0.5)

	# Case 3: capture raised a new error while restoring — message preserved.
	region = FakeRegion(200, 150)
	area = FakeArea(region)
	screen = FakeScreen(area)
	window = FakeWindow(screen)
	context = types.SimpleNamespace(temp_override=lambda **kw: TempOverride(**kw))
	err = operator._restore_ui(context, window, was_fullscreen=True, entered_fullscreen=False,
		orig_show_path=True, orig_show_text=True, orig_ppu=1.0, orig_cx=0.0, orig_cy=0.0,
		capture_error="boom")
	check("existing capture error is preserved", err == "boom")


# --------------------------------------------------------------------------
def test_write_atomicity():
	module = sys.modules["rk.render_screenshot"]
	imbuf = sys.modules["imbuf"]
	operator = object.__new__(module.RENDERKIT_OT_screenshot_render)
	operator.file_format = "PNG"
	operator.quality = 90
	import numpy as np

	workdir = os.path.join(HERE, "_tmp_out")
	os.makedirs(workdir, exist_ok=True)
	final = os.path.join(workdir, "shot.png")
	if os.path.exists(final):
		os.remove(final)
	operator.file_path = final
	canvas = np.zeros((10, 10, 4), dtype=np.uint8)

	# Success path: file exists and no .part leftovers.
	imbuf._fail_write = False
	ok, path, msg = operator._write_output(canvas, 10, 10)
	check("successful write returns ok", ok and os.path.isfile(final))
	check("no temp part file remains", not any(n.endswith(".part.png") or ".part" in n
		for n in os.listdir(workdir)))

	# Failure path: no image left, error reported, temp cleaned.
	if os.path.exists(final):
		os.remove(final)
	imbuf._fail_write = True
	ok, path, msg = operator._write_output(canvas, 10, 10)
	check("failed write returns error", not ok and isinstance(msg, str) and len(msg) > 0)
	check("failed write leaves no final image", not os.path.isfile(final))
	check("failed write leaves no temp file",
		not any(".part" in n for n in os.listdir(workdir)))
	imbuf._fail_write = False

	try:
		os.remove(final)
	except OSError:
		pass


def main():
	bpy = make_bpy()
	imbuf = make_imbuf()
	load_operator_module(bpy, imbuf)
	test_tiling()
	test_restore()
	test_write_atomicity()
	print()
	if failures:
		print(f"{len(failures)} check(s) failed: {', '.join(failures)}")
		sys.exit(1)
	print("All screenshot pipeline checks passed.")


if __name__ == "__main__":
	main()
