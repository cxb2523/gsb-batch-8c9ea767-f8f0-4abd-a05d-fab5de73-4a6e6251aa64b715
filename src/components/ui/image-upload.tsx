"use client";

import { AddFileRow } from "@/components/ui/add-file-row";
import { ImagePlus, Sparkles, WandSparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Spinner } from "@/components/ui/button";
import {
  CameraCapture,
  CameraIcon,
  cameraAvailable,
} from "@/components/ui/camera-capture";
import { ImageCreateBar } from "@/components/ui/image-create";
import { ImageEditBar } from "@/components/ui/image-edit";
import { api, ApiError } from "@/lib/client";
import {
  chainEdited,
  chainForValue,
  chainLost,
  EMPTY_CHAIN,
  fallbackValue,
  inputMediaUrl,
  type VersionChain,
} from "@/lib/image-refs";

interface UploadResponse {
  ref: string;
  name: string;
  subfolder: string;
  type: string;
}

/** Stay under Vercel's 4.5 MB function request-body limit, with headroom. */
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_EDGE = 2560;

interface Prepared {
  blob: Blob;
  name: string;
  /** Set when the file was rescaled, so the UI can say so rather than do it silently. */
  note?: string;
}

/**
 * Shrinks oversized images in the browser instead of letting the upload fail.
 *
 * Vercel rejects request bodies over 4.5 MB with a 413 before the handler runs,
 * and a phone photo clears that easily. Downscaling loses nothing in practice:
 * the workflow's ImageScaleToTotalPixels rescales to roughly 1 MP anyway, so a
 * 12 MP original is discarded server-side regardless.
 *
 * Re-encodes as JPEG because alpha is meaningless for a video's first frame.
 */
async function prepareForUpload(file: File): Promise<Prepared> {
  if (file.size <= MAX_UPLOAD_BYTES) return { blob: file, name: file.name };

  const bitmap = await createImageBitmap(file);
  const originalMb = (file.size / 1024 / 1024).toFixed(1);

  try {
    let edge = MAX_EDGE;
    let quality = 0.9;

    // Shrink until it fits. Two or three passes at most in practice.
    for (let attempt = 0; attempt < 5; attempt++) {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) break;
      context.drawImage(bitmap, 0, 0, width, height);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", quality),
      );
      if (!blob) break;

      if (blob.size <= MAX_UPLOAD_BYTES) {
        const name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
        return {
          blob,
          name,
          note: `Resized from ${originalMb} MB to ${width}×${height} (${(blob.size / 1024 / 1024).toFixed(1)} MB) to fit the upload limit.`,
        };
      }

      edge = Math.round(edge * 0.75);
      quality = Math.max(0.6, quality - 0.1);
    }
  } finally {
    bitmap.close();
  }

  throw new Error(
    `That image is ${originalMb} MB and could not be shrunk below the ${MAX_UPLOAD_BYTES / 1024 / 1024} MB upload limit. Try exporting it smaller.`,
  );
}

function CreateIcon() {
  return <Sparkles className="size-3.5" aria-hidden="true" />;
}

function WandIcon() {
  return (
    <WandSparkles className="size-3.5" aria-hidden="true" />
  );
}

/**
 * Uploads to ComfyUI's input directory as soon as a file is chosen, then holds
 * the returned reference as the param value. Uploading on selection rather
 * than at submit time means a bad file is caught immediately instead of
 * failing a generation the user has already committed to.
 */
export function ImageUpload({
  id,
  label,
  value,
  onChange,
  disabled,
  describedBy,
  compact = false,
}: {
  id: string;
  /** The param's own label, echoed in the camera modal's header. */
  label?: string;
  /** See `ImageParam.compact`. */
  compact?: boolean;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  describedBy?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  /**
   * Resolved in an effect rather than at render: it reads `navigator`, which
   * does not exist on the server, and a control that appeared only after
   * hydration would be a mismatch.
   */
  const [canUseCamera, setCanUseCamera] = useState(false);
  useEffect(() => setCanUseCamera(cameraAvailable()), []);
  /**
   * Read off the loaded image. Worth showing here because in this workflow the
   * output video inherits the image's dimensions.
   */
  const [dimensions, setDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);

  /**
   * The pictures this slot has held through editing: the one that was
   * uploaded, then each edit in the order it was made. Clicking one puts it
   * back, which is the whole of undo and redo. Anything that changes the slot
   * from outside — a new upload, Remove, a remembered value — starts it over.
   *
   * One value rather than a list, an original and a set of gone marks that
   * have to agree: the order is the real one edits were made in (see
   * `pushVersion`), `origin` is the uploaded picture by reference so Compare
   * and the "orig" tag survive a repeat moving along the strip, and `lost`
   * records what the server no longer has.
   */
  const [chain, setChain] = useState<VersionChain>(() =>
    value ? { versions: [value], origin: value, lost: {} } : EMPTY_CHAIN,
  );
  const [editOpen, setEditOpen] = useState(false);
  /** The description box that makes a picture for this slot. See image-create.tsx. */
  const [createOpen, setCreateOpen] = useState(false);
  /** Opened by asking, when compact. See the audio control, which does the same. */
  const [expanded, setExpanded] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  /** Held down on Compare: the original is showing in place of the edit. */
  const [comparing, setComparing] = useState(false);

  useEffect(() => {
    setChain((current) => chainForValue(current, value));
    if (!value) setEditOpen(false);
  }, [value]);

  // The result goes last whichever version it was made from — it is the latest
  // thing made — and a reference already in the strip moves there rather than
  // being dropped as a duplicate.
  const edited = useCallback(
    (ref: string) => {
      setChain((current) => chainEdited(current, ref));
      onChange(ref);
    },
    [onChange],
  );

  /**
   * A version the server no longer has. It stays in the strip, marked and
   * unclickable, so the chain still reads as what was made. Silent: a stale
   * thumbnail is a quiet fact, not something to interrupt the slot with.
   */
  const markLost = useCallback(
    (ref: string) => {
      setChain((current) => chainLost(current, ref));
    },
    [],
  );

  /**
   * The picture on show could not be loaded: the file is gone from ComfyUI's
   * input directory. Mark it, move off it to the latest version still there
   * rather than empty the slot and take the strip with it, and say why.
   */
  const lostCurrent = useCallback(() => {
    if (!value) return;
    const next = chainLost(chain, value);
    setChain(next);
    const fallback = fallbackValue(next);
    if (fallback !== value) onChange(fallback);
    setError(
      "That picture is no longer on the ComfyUI server. Choose another version or upload it again.",
    );
  }, [chain, onChange, value]);

  const upload = async (file: File) => {
    setUploading(true);
    setError(null);
    setNote(null);
    setDimensions(null);
    try {
      const prepared = await prepareForUpload(file);

      const form = new FormData();
      form.append("file", prepared.blob, prepared.name);
      // api() deliberately leaves the Content-Type off FormData so the browser
      // can set the multipart boundary itself.
      const result = await api<UploadResponse>("/api/upload", {
        method: "POST",
        body: form,
      });

      onChange(result.ref);
      // A fresh upload is the start of a new chain, not one more picture in
      // the old one: the versions under it belong to the picture it replaced.
      setChain({ versions: [result.ref], origin: result.ref, lost: {} });
      if (prepared.note) setNote(prepared.note);
    } catch (cause) {
      setError(
        cause instanceof ApiError
          ? cause.message
          : cause instanceof Error
            ? cause.message
            : "Could not upload that image.",
      );
    } finally {
      setUploading(false);
    }
  };

  const pick = (files: FileList | null) => {
    const file = files?.[0];
    if (file) void upload(file);
  };

  // ComfyUI can serve the file straight back from its input directory, so the
  // preview is the actual uploaded image rather than a local object URL. The
  // original is tracked separately from the strip's order so that Compare and
  // the "orig" tag keep meaning the uploaded picture even after an edit that
  // reused an earlier reference moved it along the strip.
  const original = chain.origin;
  const versions = chain.versions;
  const showingOriginal = comparing && !!original && original !== value;
  const previewUrl = value
    ? inputMediaUrl(showingOriginal ? original : value)
    : null;

  // `relative` for the same reason as the audio picker: it contains the
  // `sr-only` file input, which is absolutely positioned.
  return (
    <div className="relative flex min-w-0 flex-col gap-2">
      <input
        ref={inputRef}
        id={id}
        type="file"
        accept="image/*"
        className="sr-only"
        disabled={disabled || uploading || editBusy}
        aria-describedby={describedBy}
        onChange={(event) => pick(event.target.files)}
      />

      {compact && !previewUrl && !expanded ? (
        <AddFileRow
          label={uploading ? "Uploading…" : "Add a picture"}
          icon={<ImagePlus className="size-4 text-fg-subtle" aria-hidden="true" />}
          disabled={disabled || uploading}
          onOpen={() => setExpanded(true)}
          onFiles={pick}
        />
      ) : (
      <div
        onDragOver={(event) => {
          event.preventDefault();
          if (!disabled && !uploading && !editBusy) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (!disabled && !uploading && !editBusy) pick(event.dataTransfer.files);
        }}
        className={`relative overflow-hidden rounded-lg border transition-colors
          ${previewUrl ? "border-solid" : "border-dashed"}
          ${
            dragging
              ? "border-accent bg-accent-subtle/30"
              : previewUrl
                ? "border-border-default bg-bg-subtle"
                : "border-border-strong bg-bg-subtle"
          } ${disabled ? "opacity-50" : ""}`}
      >
        {previewUrl ? (
          <div className="relative">
            {/* Not next/image: this is proxied through our own route, and the
                dimensions are unknown until ComfyUI has the file.

                Sized by its own aspect ratio rather than w-full: forcing full
                width caps a portrait image at max-height and pads the rest with
                background, which reads as the image not fitting its container. */}
            <div className="relative">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={previewUrl}
              alt={showingOriginal ? "The original picture" : "Selected first frame"}
              onLoad={(event) => {
                if (showingOriginal) return;
                setDimensions({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                });
              }}
              /*
                A remembered reference can outlive the file — ComfyUI's input
                directory gets cleared, or the box is rebuilt. Catching it here
                turns a wasted generation ("Value not in list") into an
                obvious prompt to re-upload.
              */
              onError={() => {
                // The original gone while comparing is not the slot's picture
                // gone: let go of Compare and leave the slot as it is.
                if (showingOriginal) {
                  setComparing(false);
                  return;
                }
                // The shown version's file is gone: mark it and fall back to
                // the latest one still there, rather than empty the slot.
                setDimensions(null);
                lostCurrent();
              }}
              className={`mx-auto block h-auto max-h-64 w-auto max-w-full object-contain
                transition-opacity ${editBusy ? "opacity-60" : ""}`}
            />
            {!editOpen && !createOpen && !disabled && !uploading ? (
              <Button
                variant="secondary"
                size="xs"
                icon={<WandIcon />}
                className="absolute right-2 top-2 shadow-sm"
                title="Change something in this picture"
                onClick={() => {
                  setCreateOpen(false);
                  setEditOpen(true);
                }}
              >
                Edit
              </Button>
            ) : null}
            {original && original !== value ? (
              // Held rather than toggled: letting go is the way back, so the
              // edit can never be left looking like the original by accident.
              <Button
                variant="secondary"
                size="xs"
                className="absolute bottom-2 left-2 touch-none shadow-sm"
                title="Hold to see the original"
                onPointerDown={() => setComparing(true)}
                onPointerUp={() => setComparing(false)}
                onPointerLeave={() => setComparing(false)}
                onPointerCancel={() => setComparing(false)}
                onContextMenu={(event) => event.preventDefault()}
              >
                {showingOriginal ? "Original" : "Hold to compare"}
              </Button>
            ) : null}
            </div>

            {editOpen && value ? (
              <ImageEditBar
                id={`${id}-edit`}
                source={value}
                versions={versions.map((ref) => ({
                  ref,
                  original: ref === original,
                  lost: Boolean(chain.lost[ref]),
                }))}
                onEdited={edited}
                onPickVersion={onChange}
                onBusyChange={setEditBusy}
                onClose={() => setEditOpen(false)}
              />
            ) : null}

            {versions.length > 1 ? (
              <div
                className="flex gap-1.5 overflow-x-auto border-t border-border-default px-3 py-2"
                role="group"
                aria-label="Versions of this picture"
              >
                {versions.map((ref, index) => {
                  const isOriginal = ref === original;
                  const isLost = Boolean(chain.lost[ref]);
                  // Numbered by its place among the edits, not its raw index:
                  // the original is not always first (a repeat of an earlier
                  // reference moves it along), and "Edit 0" would read wrong.
                  const before = versions
                    .slice(0, index)
                    .filter((other) => other !== original).length;
                  const label = isOriginal ? "Original" : `Edit ${before + 1}`;
                  return (
                    <button
                      key={ref}
                      type="button"
                      disabled={editBusy || isLost}
                      aria-pressed={ref === value}
                      aria-label={isLost ? `${label}, no longer on the server` : label}
                      title={
                        isLost
                          ? `${label} — no longer on the ComfyUI server`
                          : label
                      }
                      onClick={() => onChange(ref)}
                      className={`relative size-12 shrink-0 overflow-hidden rounded border
                        transition-colors disabled:opacity-50 ${
                          ref === value && !isLost
                            ? "border-accent ring-2 ring-accent/30"
                            : isLost
                              ? "border-danger/40"
                              : "border-border-default hover:border-border-strong"
                        }`}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={inputMediaUrl(ref)}
                        alt=""
                        className="size-full object-cover"
                        onError={() => {
                          // Failing here is the cheap way to learn a version
                          // is gone: it costs a thumbnail, not a generation.
                          // Only that one is marked; clicking it is refused.
                          markLost(ref);
                        }}
                      />
                      {isOriginal ? (
                        <span className="absolute inset-x-0 bottom-0 bg-black/55 text-center text-[9px] leading-3 text-white">
                          orig
                        </span>
                      ) : null}
                      {isLost ? (
                        <span className="absolute inset-0 grid place-items-center bg-black/60 text-[10px] text-white">
                          gone
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
            <div className="flex items-center gap-2 border-t border-border-default px-3 py-2">
              {/* min-w-0 is what actually lets `truncate` work: a flex item
                  defaults to min-width:auto and would otherwise refuse to
                  shrink below the filename, pushing the buttons out. */}
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-muted">
                {value}
              </span>
              {dimensions ? (
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-fg-subtle">
                  {dimensions.width}×{dimensions.height}
                </span>
              ) : null}
              <div className="ml-auto flex shrink-0 gap-2">
                {/* Icon-only here, captioned in the empty state below. Three
                    labelled buttons in a 320px column squeeze the filename
                    beside them down to nothing, and the filename is the part
                    that says which image this is. */}
                <Button
                  variant="quiet"
                  size="xs"
                  icon={<CreateIcon />}
                  aria-label="Create a new picture from a description"
                  title="Create a new picture from a description"
                  disabled={disabled || uploading || editBusy || createOpen}
                  onClick={() => {
                    setEditOpen(false);
                    setCreateOpen(true);
                  }}
                />
                {canUseCamera ? (
                  <Button
                    variant="quiet"
                    size="xs"
                    icon={<CameraIcon />}
                    aria-label="Replace with a photo"
                    title="Replace with a photo"
                    disabled={disabled || uploading || editBusy}
                    onClick={() => setCameraOpen(true)}
                  />
                ) : null}
                <Button
                  variant="quiet"
                  size="xs"
                  disabled={disabled || uploading || editBusy}
                  onClick={() => inputRef.current?.click()}
                >
                  Replace
                </Button>
                <Button
                  variant="quiet-danger"
                  size="xs"
                  disabled={disabled || uploading || editBusy}
                  onClick={() => {
                    onChange("");
                    setError(null);
                    setNote(null);
                    setDimensions(null);
                  }}
                >
                  Remove
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <>
            <button
              type="button"
              disabled={disabled || uploading || editBusy}
              onClick={() => inputRef.current?.click()}
              className="flex w-full flex-col items-center justify-center gap-2 px-4 py-8
                text-center transition-colors hover:bg-surface-hover disabled:pointer-events-none"
            >
              {uploading ? (
                <>
                  <Spinner className="size-5 text-fg-muted" />
                  <span className="text-[13px] text-fg-muted">Uploading…</span>
                </>
              ) : (
                <>
                  <ImagePlus className="size-7 text-fg-subtle stroke-[1.5]" aria-hidden="true" />
                  <span className="text-[13px] font-medium text-fg">
                    Drop an image or click to choose
                  </span>
                  <span className="text-[12px] text-fg-subtle">
                    PNG, JPEG or WebP — anything oversized is resized to fit
                  </span>
                </>
              )}
            </button>

            {createOpen ? null : (
              <div
                className="flex justify-center gap-2 border-t border-border-default
                  px-3 py-2"
              >
                <Button
                  variant="quiet"
                  size="xs"
                  icon={<CreateIcon />}
                  title="Make a picture from a description"
                  disabled={disabled || uploading || editBusy}
                  onClick={() => setCreateOpen(true)}
                >
                  Create one
                </Button>
                {canUseCamera ? (
                  <Button
                    variant="quiet"
                    size="xs"
                    icon={<CameraIcon />}
                    disabled={disabled || uploading || editBusy}
                    onClick={() => setCameraOpen(true)}
                  >
                    Take a photo
                  </Button>
                ) : null}
              </div>
            )}
          </>
        )}
        {/* One place for both states, after the branch rather than in it, so
            the bar is the same instance when the first picture lands in an
            empty slot — and still has the description for another take. */}
        {createOpen ? (
          <div className="border-t border-border-default">
            <ImageCreateBar
              id={`${id}-create`}
              onCreated={edited}
              onBusyChange={setEditBusy}
              onClose={() => setCreateOpen(false)}
            />
          </div>
        ) : null}
      </div>
      )}

      <CameraCapture
        open={cameraOpen}
        onClose={() => setCameraOpen(false)}
        subtitle={label}
        // Straight into the same handler a file picked off disk goes through,
        // so the size guard, the upload and the preview are all one path.
        onCapture={(file) => void upload(file)}
      />

      {error ? (
        <p className="text-[12px] leading-snug text-danger">{error}</p>
      ) : note ? (
        <p className="text-[12px] leading-snug text-fg-subtle">{note}</p>
      ) : null}
    </div>
  );
}
