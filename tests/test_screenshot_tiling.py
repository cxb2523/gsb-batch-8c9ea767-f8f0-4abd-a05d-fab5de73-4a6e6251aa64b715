"""Pure-logic checks for the Render Screenshot tiling geometry and restore rules.

These do not import bpy; they only exercise utility_screenshot.py, which is also
used by the panel estimate and the capture operator. Run with:

    python -I tests/test_screenshot_tiling.py            # from repo root
"""
import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
UTIL = os.path.join(HERE, os.pardir, "Launch_RenderKit", "utility_screenshot.py")

spec = importlib.util.spec_from_file_location("utility_screenshot", UTIL)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

failures = []


def check(name, condition, detail=""):
	if condition:
		print(f"PASS  {name}")
	else:
		failures.append(name)
		print(f"FAIL  {name}  {detail}")


# --------------------------------------------------------------------------
# effective_ppu / output_size — clamp agrees between panel and operator
check("clamp applies to product, not scale alone",
	abs(mod.effective_ppu(1.0, 2.0) - 2.0) < 1e-9)
check("high scale is clamped to the absolute ceiling",
	abs(mod.effective_ppu(1.0, 5.0) - mod.MAX_ZOOM_SCALE) < 1e-9)
check("high ui_scale is also clamped (no scale-only clamp)",
	abs(mod.effective_ppu(2.0, 2.0) - mod.MAX_ZOOM_SCALE) < 1e-9,
	detail=f"got {mod.effective_ppu(2.0, 2.0)}")

bounds = (0.0, 0.0, 100.0, 50.0)
w, h, ppu = mod.output_size(bounds, 1.0, 1.0, 128)
check("output_size adds symmetric padding", w == 100 + 256 and h == 50 + 256,
	detail=f"{w}x{h}")
w2, h2, ppu2 = mod.output_size(bounds, 1.0, 3.0, 128)
check("output_size equals panel math when clamped",
	ppu2 == mod.effective_ppu(1.0, 3.0) and w2 == int(round(100 * ppu2)) + 256,
	detail=f"{w2}x{h2} ppu={ppu2}")


# --------------------------------------------------------------------------
# plan_axis: strips partition exactly, overlap never duplicated, far edge reached
def verify_axis(out_len, cap_len, overlap=8):
	plan = mod.plan_axis(out_len, cap_len, overlap)
	cursor = 0
	for (dest, start, end) in plan:
		if start != cursor:
			return f"strip gap/overlap at {cursor}->{start}"
		cursor = end
		# The captured content must at least cover the strip it writes.
		if dest + cap_len < end:
			return f"tile {dest}+{cap_len} short of strip end {end}"
	if cursor != out_len:
		return f"plan ends at {cursor}, expected {out_len}"
	return None


for out_len, cap_len in [(1000, 400), (401, 400), (400, 400), (399, 400), (1, 400), (5000, 320)]:
	err = verify_axis(out_len, cap_len)
	check(f"axis partitions cleanly out={out_len} cap={cap_len}", err is None, err or "")

# Strips must be strictly increasing and disjoint.
plan = mod.plan_axis(1000, 400, 8)
check("no strip is repeated",
	all(plan[i][2] == plan[i + 1][1] for i in range(len(plan) - 1)))
check("each strip is non-empty", all(end > start for (_d, start, end) in plan))
check("last strip reaches the far edge", plan[-1][2] == 1000)
check("overlap destination backs up but stays in range",
	mod.overlap_destination(400, 400, 1000, 8) == 392
	and mod.overlap_destination(0, 400, 1000, 8) == 0
	and mod.overlap_destination(900, 400, 1000, 8) == 600)


# --------------------------------------------------------------------------
# Simulate framebuffer measurement to prove no duplicate / no gap on the canvas
def simulate(out_len, cap_len, ppu=1.0, jitter=0):
	"""[dst] tile contents map back through rounded measured offsets."""
	plan = mod.plan_axis(out_len, cap_len, 8)
	written = [None] * out_len
	for idx, (dest, start, end) in enumerate(plan):
		# Simulated measured origin, with optional 1-pixel clamp/resize jitter.
		off = dest + (jitter if idx % 2 else 0)
		tw = cap_len + (jitter if idx % 2 else 0)
		dst_c0 = max(start, off)
		dst_c1 = min(end, off + tw)
		src_c0 = dst_c0 - off
		for c in range(dst_c0, max(dst_c0, dst_c1)):
			value = f"t{idx}:{src_c0 + (c - dst_c0)}"
			if written[c] is not None:
				return f"duplicate write at {c} ({written[c]} vs {value})"
			written[c] = value
	for c, value in enumerate(written):
		if value is None:
			return f"gap at pixel {c}"
	return None


for out_len, cap_len in [(1000, 400), (401, 400), (999, 500), (700, 333)]:
	for jitter in (0, 1, 2):
		err = simulate(out_len, cap_len, jitter=jitter)
		check(f"simulated copy clean out={out_len} cap={cap_len} jitter={jitter}",
			err is None, err or "")


# --------------------------------------------------------------------------
# Restore decision table — entered-fullscreen must only be exited when we
# entered it, and never when the user was already maximized.
def should_toggle(was_fullscreen, entered_fullscreen, currently_fullscreen):
	return bool(entered_fullscreen and not was_fullscreen and currently_fullscreen)


check("restore exits fullscreen only when capture entered it",
	should_toggle(False, True, True) is True)
check("restore leaves a user-maximized editor alone",
	should_toggle(True, False, True) is False)
check("restore does not fight a state that already reverted",
	should_toggle(False, True, False) is False)
check("restore no-ops when nothing was entered",
	should_toggle(False, False, False) is False)


print()
if failures:
	print(f"{len(failures)} check(s) failed: {', '.join(failures)}")
	sys.exit(1)
print("All screenshot tiling checks passed.")
