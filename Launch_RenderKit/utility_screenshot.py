###########################################################################
# Screenshot capture geometry
# •Pure helpers shared by the sidebar estimate and the capture operator
# •No bpy access, so the layout rules can be tested outside of Blender

# Blender clamps the node editor's View2D zoom to a fixed ceiling
# (space_node.cc sets v2d.maxzoom = 2.31). That ceiling is in UI pixels per
# node unit, independent of the system ui_scale, so the usable capture density
# is min(ui_scale * scale, 2.31).
MAX_ZOOM_SCALE = 2.31

# Capture tiles overlap slightly so antialiased noodles, grid lines, and text
# never develop a sub-pixel seam at a tile boundary. Only each tile's exclusive
# strip is written to the canvas, so the overlap is never duplicated.
TILE_OVERLAP = 8


def effective_ppu(ui_scale, scale):
	# Capture density actually achievable. Compose ui_scale and scale *before*
	# the clamp, matching how View2D stores the absolute zoom level.
	ui_scale = max(float(ui_scale), 1e-6)
	scale = max(float(scale), 0.0)
	return min(ui_scale * scale, MAX_ZOOM_SCALE)


def output_size(bounds, ui_scale, scale, padding):
	# Padded output resolution for the given node bounds. Both the panel
	# estimate and the operator call this, so the advertised size and the actual
	# capture agree even when the requested zoom is clamped by the editor.
	ppu = effective_ppu(ui_scale, scale)
	padding = max(0, int(padding))
	span_x = max(0.0, bounds[2] - bounds[0])
	span_y = max(0.0, bounds[3] - bounds[1])
	width = max(1, int(round(span_x * ppu + 2 * padding)))
	height = max(1, int(round(span_y * ppu + 2 * padding)))
	return width, height, ppu


def overlap_destination(cursor, capture_length, output_length, overlap=TILE_OVERLAP):
	"""Canvas start for a tile whose exclusive strip begins at `cursor`.

	The capture backs up by `overlap` pixels so its content overlaps pixels that
	were already written, and its far edge is kept inside the output so the last
	row/column can always be reached. A capture larger than the output starts at 0.
	"""
	cursor = max(0, int(cursor))
	capture_length = max(1, int(capture_length))
	output_length = max(1, int(output_length))
	overlap = max(0, int(overlap))
	# Never back up so far that the capture's far edge falls short of the cursor,
	# and never push the capture past the output's far edge.
	earliest = cursor - overlap
	latest = output_length - capture_length
	destination = min(earliest, latest)
	return max(0, destination)


def next_cursor(cursor, capture_length, output_length, overlap=TILE_OVERLAP):
	"""Exclusive canvas end of the strip a capture anchored at `cursor` fills.

	The capture starts at overlap_destination() and extends capture_length pixels,
	so the pixels it newly covers run from `cursor` up to (destination + capture).
	Clamped to the output and guaranteed to advance at least one pixel.
	"""
	cursor = max(0, int(cursor))
	output_length = max(1, int(output_length))
	capture_length = max(1, int(capture_length))
	destination = overlap_destination(cursor, capture_length, output_length, overlap)
	end = min(output_length, destination + capture_length)
	return max(end, min(output_length, cursor + 1))


def plan_axis(output_length, capture_length, overlap=TILE_OVERLAP):
	"Full nominal plan for one axis as (destination, strip_start, strip_end) tuples."
	output_length = max(1, int(output_length))
	capture_length = max(1, int(capture_length))
	tiles = []
	cursor = 0
	guard = 0
	while cursor < output_length:
		guard += 1
		if guard > output_length + 2:
			raise RuntimeError("tile plan did not converge")
		destination = overlap_destination(cursor, capture_length, output_length, overlap)
		end = next_cursor(cursor, capture_length, output_length, overlap)
		tiles.append((destination, cursor, end))
		cursor = end
	return tiles
