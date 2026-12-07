import bpy
import os
import time
import imbuf
import numpy as np

# Internal imports
from .render_variables import replace_variables, renderkit_variable_ui
from .utility_filecheck import check_existing_and_increment
from .utility_time import seconds_to_readable
from .utility_screenshot import (
	TILE_OVERLAP, effective_ppu, output_size)
from . import utility_panel



###########################################################################
# Capture tuning constants

# Scrollbar/overlay strips sit at the right and bottom edges of the WINDOW
# region; trim them from every capture so they never bleed into the output.
SCROLLBAR_INSET = 18  # in UI pixels (scaled by ui_scale at runtime)



###########################################################################
# Node tree bounding box calculation

def compute_node_bounds(nodes, ui_scale):
	xs = []
	ys = []
	for node in nodes:
		# Frames without children collapse to a point; skip degenerate ones
		if node.bl_idname == 'NodeFrame' and node.dimensions.x < 1.0:
			continue
		loc = node.location_absolute
		# dimensions are post-display bounds (see Blender 5.2 docs); fall back to
		# the node's declared width/height when they are not yet evaluated
		w = (node.dimensions.x / ui_scale) if node.dimensions.x > 1.0 else node.width
		h = (node.dimensions.y / ui_scale) if node.dimensions.y > 1.0 else node.height
		xs.extend((loc.x, loc.x + w))
		ys.extend((loc.y - h, loc.y))
	if not xs:
		return None
	return (min(xs), min(ys), max(xs), max(ys))

def get_target_nodes(node_tree):
	# More than one node selected limits capture to the selection, otherwise capture everything
	selected = [n for n in node_tree.nodes if n.select]
	if len(selected) > 1:
		return selected
	return list(node_tree.nodes)



###########################################################################
# View helpers
# View2D has no absolute setter, but view2d.zoom_border() acts as one: it converts a region-space rectangle into View2D coordinates

def _view_corners(region):
	v2d = region.view2d
	a = v2d.region_to_view(0, 0)
	b = v2d.region_to_view(region.width, region.height)
	return a[0], b[0], a[1], b[1]  # xmin, xmax, ymin, ymax

def _view_ppu(region):
	x0, x1, y0, y1 = _view_corners(region)
	return region.width / (x1 - x0)

def _set_view_rect(window, area, region, xmin, ymin, xmax, ymax):
	v2d = region.view2d
	# Convert the desired VIEW rectangle into region coordinates understood by
	# zoom_border, using the current view as the transform (clip=False so corners
	# outside the region are preserved).
	p0 = v2d.view_to_region(xmin, ymin, clip=False)
	p1 = v2d.view_to_region(xmax, ymax, clip=False)
	with bpy.context.temp_override(window=window, area=area, region=region):
		bpy.ops.view2d.zoom_border(
			'EXEC_DEFAULT',
			xmin=min(p0[0], p1[0]), xmax=max(p0[0], p1[0]),
			ymin=min(p0[1], p1[1]), ymax=max(p0[1], p1[1]),
			wait_for_input=False, zoom_out=False)

def _set_view(window, area, region, ppu, cx, cy):
	# Set the view to a given pixels-per-unit and center. Deriving the rectangle
	# from the current region size keeps the request at the region's aspect ratio
	# (avoiding KEEPASPECT distortion); the resulting ppu is invariant to the
	# region size, so this restores the same view even if the region has resized.
	half_w = (region.width * 0.5) / ppu
	half_h = (region.height * 0.5) / ppu
	_set_view_rect(window, area, region, cx - half_w, cy - half_h, cx + half_w, cy + half_h)

def _find_node_editor(window):
	# The node editor region can be recreated by fullscreen toggles, so always
	# reacquire it by walking the current screen instead of caching the reference.
	screen = getattr(window, "screen", None)
	if not screen:
		return None, None
	area = max(
		(a for a in screen.areas if a.type == 'NODE_EDITOR'),
		key=lambda a: a.width * a.height, default=None)
	if not area:
		return None, None
	region = next((r for r in area.regions if r.type == 'WINDOW'), None)
	return area, region



###########################################################################
# Operator

class RENDERKIT_OT_screenshot_render(bpy.types.Operator):
	bl_idname = "renderkit.screenshot_render"
	bl_label = "Render Screenshot"
	bl_options = {'REGISTER'}

	@classmethod
	def poll(cls, context):
		space = context.space_data
		return (space and space.type == 'NODE_EDITOR' and (space.edit_tree or space.node_tree))
	
	def execute(self, context):
		settings = context.scene.renderkit_settings
		self.scene = context.scene
		start_time = time.time()

		# Resolve the node editor context
		area = context.area
		if not area or area.type != 'NODE_EDITOR':
			self.report({'ERROR'}, "Render Kit — Render Screenshot must be run from a node editor")
			return {'CANCELLED'}
		space = area.spaces.active
		node_tree = space.edit_tree if space.edit_tree else space.node_tree
		if not node_tree or not node_tree.nodes:
			self.report({'ERROR'}, "Render Kit — Render Screenshot found no nodes to capture")
			return {'CANCELLED'}
		region0 = next((r for r in area.regions if r.type == 'WINDOW'), None)
		if not region0:
			self.report({'ERROR'}, "Render Kit — Render Screenshot could not find the node editor region")
			return {'CANCELLED'}

		# Relative (//) output paths need a saved .blend; _resolve_output_path below
		# validates the path (variables included) before anything is captured.

		ui_scale = context.preferences.system.ui_scale

		# Bounding box of the target nodes (view units; padding is applied later)
		target_nodes = get_target_nodes(node_tree)
		raw_bounds = compute_node_bounds(target_nodes, ui_scale)
		if raw_bounds is None:
			self.report({'ERROR'}, "Render Kit — Render Screenshot could not measure the node bounds")
			return {'CANCELLED'}

		# Snapshot the settings we need for the output write
		padding = settings.screenshot_padding
		self.file_format = settings.screenshot_format
		self.quality = settings.screenshot_quality
		self.filepath = settings.screenshot_filepath
		self.overwrite = settings.screenshot_overwrite

		# Resolve the output path *before* capturing anything. Variables are expanded
		# first so a missing {{variable}}, an unwritable folder or an impossible path
		# fails fast — while the user's view is still untouched — instead of after a
		# long capture, and so nothing is captured for an output that cannot be saved.
		resolved = self._resolve_output_path()
		if resolved is None:
			self.report({'ERROR'}, self._path_error)
			return {'CANCELLED'}
		self.file_path = resolved

		window = context.window

		# Save the exact view (zoom + center) and overlay so they can be restored after.
		# The view center is kept in view units, so restoring is independent of any
		# region resize that happened while capturing.
		x0, x1, y0, y1 = _view_corners(region0)
		orig_ppu = _view_ppu(region0)
		orig_cx = (x0 + x1) * 0.5
		orig_cy = (y0 + y1) * 0.5
		orig_show_path = getattr(space.overlay, "show_context_path", None)
		orig_show_text = getattr(space.overlay, "show_text_info", None)

		# Save the fullscreen state *before* touching anything. show_fullscreen is
		# True for both Focus Mode (SCREENFULL) and Maximize Area (SCREENMAXIMIZED),
		# so an already-maximized editor is never toggled by the restore step.
		orig_screen = context.screen
		was_fullscreen = bool(orig_screen.show_fullscreen)

		# Padded output resolution. The same helper drives the panel estimate, so
		# the advertised and actual sizes agree even when the editor clamps the zoom.
		requested_ppu = effective_ppu(ui_scale, settings.screenshot_scale)
		out_w, out_h, _ = output_size(raw_bounds, ui_scale, settings.screenshot_scale, padding)

		# Fullscreen/focus mode gives each tile far more framebuffer pixels at the same
		# node-space scale: fewer tiles, fewer seams, often a single capture. Only enter
		# it if the user was not already in a maximized/fullscreen area, so cleanup never
		# toggles a state the user set up themselves.
		#
		# The capture runs synchronously (not via a modal timer): a modal operator cannot
		# reliably force the window to repaint between steps — every tile then reads the
		# same stale framebuffer — and it cannot tear down its own fullscreen screen on
		# exit. Doing it inline lets us drive DRAW_WIN_SWAP and the fullscreen toggle
		# directly, which both work outside the modal handler.
		entered_fullscreen = False
		canvas = None
		capture_error = None
		try:
			if not was_fullscreen:
				with context.temp_override(window=window, area=area):
					result = bpy.ops.screen.screen_full_area(use_hide_panels=True)
				# Also require the screen state to have actually changed: a focus/maximize
				# request that cancels must not make us toggle it back on restore.
				if 'FINISHED' in result and window.screen.show_fullscreen:
					entered_fullscreen = True

			# Reacquire the (now fullscreen) Node Editor region: the fullscreen transition
			# resized the WINDOW region, so the earlier measurement is stale
			area, region = _find_node_editor(window)
			if not area or not region:
				raise RuntimeError("lost the node editor during capture")

			# Hide the breadcrumb/context-path and text-info overlays so they cannot occlude nodes
			space = area.spaces.active
			if orig_show_path is not None:
				space.overlay.show_context_path = False
			if orig_show_text is not None:
				space.overlay.show_text_info = False

			# Calibrate: request the target zoom and read back what Blender allowed. The
			# node editor clamps to a hard ~2.31 ppu ceiling, so measuring the actual
			# value discovers the real capture density without probing.
			bcx = (raw_bounds[0] + raw_bounds[2]) * 0.5
			bcy = (raw_bounds[1] + raw_bounds[3]) * 0.5
			_set_view(window, area, region, requested_ppu, bcx, bcy)
			actual_ppu = _view_ppu(region)
			if actual_ppu <= 0:
				raise RuntimeError("could not calibrate the view")

			# Use the density Blender actually delivered, not the requested one. If the
			# zoom was clamped lower, the same node bounds would otherwise map to fewer
			# pixels than the panel estimate, leaving the canvas partly unfilled.
			ppu = actual_ppu
			# Re-derive the padded rectangle from the measured ppu so the whole panel-
			# advertised extent is captured at the density the framebuffer really has.
			bxmin = bcx - (out_w / ppu) * 0.5
			bymin = bcy - (out_h / ppu) * 0.5

			# The scrollbar/overlay strips at the region's bottom and right edges are
			# trimmed from every capture so they never bleed into the output.
			inset = max(0, int(round(SCROLLBAR_INSET * ui_scale)))

			# Final image accumulator (RGBA, row 0 = bottom, matching both
			# Window.screenshot and ImBuf buffer ordering for a direct copy)
			canvas = np.zeros((out_h, out_w, 4), dtype=np.uint8)

			self._capture_tiles(context, window, area, region, canvas, bxmin, bymin,
				ppu, inset, out_w, out_h)
		except Exception as exc:
			capture_error = str(exc)
			print(str(exc) + " | Error in Render Kit: screenshot capture failed")
		finally:
			capture_error = self._restore_ui(
				context, window, was_fullscreen, entered_fullscreen,
				orig_show_path, orig_show_text, orig_ppu, orig_cx, orig_cy, capture_error)

		if capture_error is not None or canvas is None:
			if capture_error:
				self.report({'ERROR'}, f"Render Kit — Render Screenshot failed during capture: {capture_error}")
			else:
				self.report({'ERROR'}, "Render Kit — Render Screenshot failed during capture (see console)")
			return {'CANCELLED'}

		ok, file_path, message = self._write_output(canvas, out_w, out_h)
		if not ok:
			self.report({'ERROR'}, message)
			return {'CANCELLED'}

		render_time = round(time.time() - start_time, 2)
		self.report({'INFO'}, f"Screenshot saved to {file_path}")
		self.show_completion_popup(context, file_path, out_w, out_h, render_time)
		return {'FINISHED'}

	def _capture_tiles(self, context, window, area, region, canvas, bxmin, bymin,
			ppu, inset, out_w, out_h):
		# Fill the canvas with a coverage mask instead of fixed row/column bands.
		# Every capture is aimed at the next still-unfilled pixel (scanning bottom-up,
		# left-to-right) plus an overlap into pixels that are already filled. Only the
		# pixels that are not filled yet are copied, so:
		#   • overlapping captures can never write the same canvas pixel twice,
		#   • a clamped zoom or a region that resizes mid-capture cannot leave a
		#     seam/gap behind: the next capture simply picks up the first hole, and
		#   • progress is guaranteed (each capture must cover its anchor pixel), so the
		#     loop terminates even when the framebuffer is smaller than planned.
		overlap = max(1, int(TILE_OVERLAP))
		filled = np.zeros((out_h, out_w), dtype=bool)
		filled_count = 0
		total = out_w * out_h
		# Budget above the worst case (one pixel per capture) so a genuinely broken
		# framebuffer fails loudly instead of looping forever.
		tile_budget = total + 16

		while filled_count < total:
			# Next unfilled pixel in bottom-up, left-to-right order.
			unfilled_rows = np.flatnonzero(~filled.all(axis=1))
			if unfilled_rows.size == 0:
				break
			anchor_row = int(unfilled_rows[0])
			anchor_col = int(np.flatnonzero(~filled[anchor_row])[0])

			tile_budget -= 1
			if tile_budget < 0:
				raise RuntimeError("tile capture did not converge")

			area, region = _find_node_editor(window)
			if not area or not region:
				raise RuntimeError("lost the node editor during capture")
			# Re-read the usable capture size for every tile: the region can be
			# resized by a fullscreen transition or a window change mid-capture.
			cap_w = max(1, region.width - inset)
			cap_h = max(1, region.height - inset)
			# Place the capture so the next unfilled pixel sits `overlap` pixels into
			# it (never less than 0 or more than cap-1, which keeps the anchor inside
			# the capture even if the framebuffer is smaller than the overlap).
			dest_col = anchor_col - min(overlap, cap_w - 1)
			dest_row = anchor_row - min(overlap, cap_h - 1)

			tile, off_c, off_r, tw, th = self._capture_tile(
				context, window, area, region, bxmin, bymin, ppu, inset,
				dest_col, dest_row)

			dst_r0 = max(0, off_r)
			dst_r1 = min(out_h, off_r + th)
			dst_c0 = max(0, off_c)
			dst_c1 = min(out_w, off_c + tw)
			if dst_r1 <= dst_r0 or dst_c1 <= dst_c0:
				raise RuntimeError("tile capture produced no pixels")
			if not (dst_r0 <= anchor_row < dst_r1 and dst_c0 <= anchor_col < dst_c1):
				raise RuntimeError("tile capture missed the next unfilled pixel")

			rows = slice(dst_r0, dst_r1)
			cols = slice(dst_c0, dst_c1)
			target = canvas[rows, cols]
			unfilled = ~filled[rows, cols]
			# Copy only pixels not already filled: overlap becomes harmless.
			region_tile = tile[
				dst_r0 - off_r:dst_r1 - off_r,
				dst_c0 - off_c:dst_c1 - off_c]
			target[unfilled] = region_tile[unfilled]
			filled[rows, cols] |= unfilled
			filled_count += int(np.count_nonzero(unfilled))

	def _capture_tile(self, context, window, area, region, bxmin, bymin, ppu, inset,
			dest_col, dest_row):
		# Aim the view so this tile's capture rect (bottom-left) lands at the
		# requested output pixel. Sizes are derived from the *current* region.
		view_xmin = bxmin + dest_col / ppu
		view_ymin = bymin + dest_row / ppu - inset / ppu
		_set_view_rect(window, area, region,
			view_xmin, view_ymin,
			view_xmin + region.width / ppu, view_ymin + region.height / ppu)

		# Force a synchronous draw + buffer swap so the on-screen framebuffer
		# reflects THIS tile's view before we read it. Only a real DRAW_WIN_SWAP
		# repaints deterministically; tagging a redraw does not.
		with context.temp_override(window=window, area=area, region=region):
			bpy.ops.wm.redraw_timer(type='DRAW_WIN_SWAP', iterations=1)

		# Measure where the capture rect actually landed after clamping, then read
		# the framebuffer for exactly that rect (scrollbar strips excluded).
		cap_w = max(1, region.width - inset)
		cap_h = max(1, region.height - inset)
		cvx0, cvy0 = region.view2d.region_to_view(0, inset)
		rx0 = region.x
		ry0 = region.y + inset
		rx1 = region.x + cap_w
		ry1 = region.y + region.height
		tile = np.asarray(window.screenshot(region=((rx0, ry0), (rx1, ry1)), use_alpha=False))
		th, tw = tile.shape[0], tile.shape[1]

		# Convert the measured capture origin into canvas pixels. This uses the real
		# ppu read back from the region, so clamped zoom and resized windows match.
		off_c = int(round((cvx0 - bxmin) * ppu))
		off_r = int(round((cvy0 - bymin) * ppu))
		return tile, off_c, off_r, tw, th

	def _restore_ui(self, context, window, was_fullscreen, entered_fullscreen,
			orig_show_path, orig_show_text, orig_ppu, orig_cx, orig_cy, capture_error):
		# Undo overlay, fullscreen, and view changes; safe regardless of how far the
		# capture progressed. Runs in a finally block so a mid-capture error still
		# cleans up, and because it runs before the output write, a write failure
		# also leaves the UI restored.
		error = capture_error

		# Leave fullscreen/focus mode only if the capture entered it. When the user's
		# editor was already maximized (was_fullscreen), this block is skipped entirely
		# so a pre-existing maximize/focus state is never toggled. `use_hide_panels`
		# must match the entry call: screen_full_area only reverts a matching state,
		# and mismatching it is what previously stranded the editor in fullscreen.
		if entered_fullscreen and not was_fullscreen and window.screen.show_fullscreen:
			area, _region = _find_node_editor(window)
			if area:
				try:
					with context.temp_override(window=window, area=area):
						bpy.ops.screen.screen_full_area(use_hide_panels=True)
				except Exception as exc:
					print(str(exc) + " | Error in Render Kit: screenshot could not exit fullscreen")
					error = error or f"could not exit fullscreen capture mode: {exc}"

		# Restore overlays and the original view in the editor, whether or not the
		# fullscreen exit ran. Overlays are restored on the final (non-fullscreen) space
		# so the values land on the space the user actually keeps.
		area, region = _find_node_editor(window)
		if area:
			space = area.spaces.active
			if orig_show_path is not None:
				try:
					space.overlay.show_context_path = orig_show_path
				except Exception as exc:
					print(str(exc) + " | Error in Render Kit: screenshot could not restore overlay")
					error = error or f"could not restore overlay state: {exc}"
			if orig_show_text is not None:
				try:
					space.overlay.show_text_info = orig_show_text
				except Exception as exc:
					print(str(exc) + " | Error in Render Kit: screenshot could not restore overlay")
					error = error or f"could not restore overlay state: {exc}"

		if area and region and orig_ppu > 0:
			try:
				_set_view(window, area, region, orig_ppu, orig_cx, orig_cy)
			except Exception as exc:
				print(str(exc) + " | Error in Render Kit: screenshot could not restore the view")
				error = error or f"could not restore the node editor view: {exc}"
		elif area is None:
			error = error or "could not find the node editor to restore its state"

		return error

	def _resolve_output_path(self):
		# Resolve variables first, so the overwrite decision is made against the real
		# path rather than a template containing {{...}} tokens. Returns the resolved
		# (possibly serial-incremented) path, or None with a message in self._path_error.
		ext = {'PNG': 'png', 'JPEG': 'jpg', 'TIFF': 'tif'}[self.file_format]
		file_path = replace_variables(self.scene, self.filepath + '.' + ext)
		if self.filepath.startswith('//') and not bpy.data.filepath:
			self._path_error = "Render Kit — Render Screenshot: save the .blend first, or set an absolute output path (relative // paths need a saved file)"
			return None
		try:
			file_path = check_existing_and_increment(file_path, overwrite=self.overwrite)
			absolute_path = bpy.path.abspath(file_path)
		except Exception as exc:
			print(str(exc) + " | Error in Render Kit: failed to resolve screenshot output path")
			self._path_error = f"Render Kit — Render Screenshot could not resolve the output path ('{file_path}')"
			return None
		# // paths expand to an empty string when the .blend is unsaved; reject that
		# rather than writing into the current working directory by accident.
		if not absolute_path or absolute_path.startswith(('//', '{{')):
			self._path_error = f"Render Kit — Render Screenshot could not resolve the output path ('{file_path}')"
			return None
		out_dir = os.path.dirname(absolute_path)
		if not out_dir:
			self._path_error = f"Render Kit — Render Screenshot could not resolve a valid output path ('{file_path}')"
			return None
		return file_path

	def _write_output(self, canvas, out_w, out_h):
		# The path was already resolved (variables + overwrite serial) before capture,
		# so a stale setting changed mid-capture cannot redirect the file.
		file_path = self.file_path
		ext = {'PNG': 'png', 'JPEG': 'jpg', 'TIFF': 'tif'}[self.file_format]
		absolute_path = bpy.path.abspath(file_path)
		out_dir = os.path.dirname(absolute_path)
		if not out_dir:
			return False, file_path, f"Render Kit — Render Screenshot could not resolve a valid output path ('{file_path}')"

		# Write to a temporary file in the destination folder, then move it into place.
		# If anything fails, the temporary file is removed, so a half-written image is
		# never left at the requested output path.
		temp_path = None
		try:
			os.makedirs(out_dir, exist_ok=True)
			base_name = os.path.basename(absolute_path)
			# Keep the real extension on the temporary file so the image writer can
			# select the right format from the path if it does not honour file_type.
			temp_path = os.path.join(out_dir, f".{base_name}.{os.getpid()}.part.{ext}")

			buf = imbuf.new((out_w, out_h), planes=32, buffer_type='BYTE')
			with buf.with_buffer(write=True) as view:
				np.asarray(view)[:] = canvas
			buf.file_type = self.file_format
			if self.file_format == 'JPEG':
				buf.quality = self.quality
			elif self.file_format == 'PNG':
				buf.compress = self.quality
			imbuf.write(buf, filepath=temp_path)

			# Confirm the temp file is a complete, non-empty image before publishing it
			if not os.path.isfile(temp_path) or os.path.getsize(temp_path) <= 0:
				raise RuntimeError("the written image is empty")

			os.replace(temp_path, absolute_path)
			temp_path = None
		except Exception as exc:
			print(str(exc) + " | Error in Render Kit: failed to write screenshot image")
			if temp_path and os.path.exists(temp_path):
				try:
					os.remove(temp_path)
				except OSError:
					pass
			return False, file_path, f"Render Kit — Render Screenshot failed to write '{absolute_path}' (no image was saved)"

		return True, file_path, ""
	
	def show_completion_popup(self, context, filepath, out_w, out_h, render_time):
		def draw(self, context):
			self.layout.label(text=filepath)
			self.layout.label(text=f"{out_w} × {out_h} px")
		context.window_manager.popup_menu(draw, title="Render Screenshot Completed " + seconds_to_readable(render_time), icon='IMAGE_DATA')



###########################################################################
# UI rendering classes

class RENDERKIT_PT_screenshot_render(bpy.types.Panel):
	bl_label = "Render Screenshot"
	bl_idname = "RENDERKIT_PT_screenshot_render"
	bl_space_type = 'NODE_EDITOR'
	bl_region_type = 'UI'
	bl_category = 'Node'
	bl_order = 41
	bl_options = {'DEFAULT_CLOSED'}
	category_preference = "screenshot_category"
	
	@classmethod
	def poll(cls, context):
		prefs = context.preferences.addons[__package__].preferences
		space = context.space_data
		return (prefs.screenshot_enable and space and space.type == 'NODE_EDITOR' and (space.edit_tree or space.node_tree))
	
	def draw(self, context):
		settings = context.scene.renderkit_settings
		space = context.space_data
		layout = self.layout
		
		node_tree = space.edit_tree if space.edit_tree else space.node_tree
		
		# Predicted output resolution. Uses the same helper the operator uses, so the
		# estimate matches the actual file even when the editor clamps the zoom.
		ui_scale = context.preferences.system.ui_scale
		target_nodes = get_target_nodes(node_tree) if node_tree else []
		bounds = compute_node_bounds(target_nodes, ui_scale) if target_nodes else None
		operator_text = "Save Image"
		if bounds:
			w, h, _ppu = output_size(bounds, ui_scale, settings.screenshot_scale, settings.screenshot_padding)
			scope = "selection" if len([n for n in node_tree.nodes if n.select]) > 1 else "full tree"
			operator_text = f"Save Image  ({w}×{h}px)"
#			layout.label(text=f"Estimated: {w}×{h}px ({scope})", icon='IMAGE_DATA')
		
		# Render screenshot button
#		layout.operator(RENDERKIT_OT_screenshot_render.bl_idname, icon='IMAGE_DATA')
		row = layout.row()
		row.enabled = bounds is not None
		row.operator(RENDERKIT_OT_screenshot_render.bl_idname, text=operator_text, icon='IMAGE_PLANE') # IMAGE_DATA IMAGE_BACKGROUND IMAGE_PLANE FILE_IMAGE
		
		# Additional settings
		header, panel = layout.panel("screenshot_render_subpanel", default_closed=True)
		header.label(text="Settings")
		if panel:
			# Settings
			grid = panel.grid_flow(row_major=True, columns=2, even_columns=True, even_rows=True, align=True)
			grid.prop(settings, "screenshot_scale")
			grid.prop(settings, "screenshot_padding")
			panel.separator()
			
			# Output filepath and variable UI
			renderkit_variable_ui(panel, context, paths=settings.screenshot_filepath, postrender=False, noderender=False)
			panel.prop(settings, "screenshot_filepath", text='')
			panel.separator()
			
			# Format
			col = panel.column(align=True)
			row = col.row()
			row.prop(settings, "screenshot_format", expand=True)
			if settings.screenshot_format in {'PNG', 'JPEG'}:
				col.prop(settings, "screenshot_quality")
			
			# Overwrite
			panel.prop(settings, "screenshot_overwrite")



# Class Registration

classes = [RENDERKIT_OT_screenshot_render]

# Registered from the tab category set in the extension preferences
panels = [RENDERKIT_PT_screenshot_render]

def register():
	# Register classes
	for cls in classes:
		bpy.utils.register_class(cls)
	
	# Register panels
	utility_panel.register_panels(panels)

def unregister():
	# Deregister panels
	utility_panel.unregister_panels(panels)
	
	# Deregister classes
	for cls in reversed(classes):
		bpy.utils.unregister_class(cls)
