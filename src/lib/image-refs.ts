"use client";

import { withToken } from "@/lib/client";

/**
 * Pictures in ComfyUI's input directory, and the little history a slot keeps
 * of them — the helpers the picture control and the Edit bar share.
 *
 * Both live here rather than inside the control because the Edit bar needs the
 * same answers: a reference has to turn into a URL before anything can be
 * looked at, and it has to be checked still to exist before a run is queued
 * from it. An inline copy of either is a second place to get them wrong.
 */

/** The three parts of a media URL for a reference in an input slot. */
function refQuery(ref: string, type: string): URLSearchParams {
  const name = ref.split("/").pop() ?? ref;
  return new URLSearchParams({
    filename: name,
    // Everything before the last slash is the subfolder ComfyUI filed it under.
    subfolder: ref.includes("/") ? ref.slice(0, ref.lastIndexOf("/")) : "",
    type,
  });
}

/** A reference in ComfyUI's input directory, as a URL an <img> can load. */
export function inputMediaUrl(ref: string, type: string = "input"): string {
  return withToken(`/api/media?${refQuery(ref, type)}`);
}

/**
 * Whether the file a reference names is still loadable, as a three-way answer
 * the caller can tell apart:
 *
 * - `ok` — the server served it; a run against it will find it.
 * - `missing` — ComfyUI says there is no such file. A 404 from /api/media is
 *   the same answer the workflow's LoadImage would eventually give, only
 *   sooner and without a queue wait.
 * - `unknown` — the check itself failed (app unreachable, a 5xx, a network
 *   hiccup). Not the same as missing: it says nothing about the file.
 *
 * A reference is only a name in ComfyUI's input directory, and that directory
 * is not ours to keep — a rebuilt box, a reinstall, or the user deleting a
 * file all leave a slot pointing at something gone. Queueing against one buys
 * a prompt that fails at LoadImage, half a minute later and past a queue wait.
 *
 * HEAD first: the question is existence, and the server's HEAD answers it off
 * the file's metadata without moving a byte down the tunnel. An install that
 * refuses HEAD is not a missing file, though, so a non-404 failure asks once
 * more by ranged GET — a byte or none — before it is called `unknown`. Either
 * way `no-store`, because /api/media otherwise answers a picture immutably and
 * a cached 200 would outlive the file it was cached for.
 */
export type InputRefStatus = "ok" | "missing" | "unknown";

/** The one request behind a probe: HEAD, or a ranged GET when HEAD is refused. */
async function probe(
  ref: string,
  allowBody: boolean,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(inputMediaUrl(ref), {
    method: allowBody ? "GET" : "HEAD",
    // A partial read when it has to read at all: existence is the whole answer.
    headers: allowBody ? { Range: "bytes=0-0" } : undefined,
    cache: "no-store",
    signal,
  });
}

export async function inputRefStatus(
  ref: string,
  options: { signal?: AbortSignal } = {},
): Promise<InputRefStatus> {
  try {
    const head = await probe(ref, false, options.signal);
    if (head.ok) return "ok";
    if (head.status === 404) return "missing";

    // Not a definite answer yet: some installs or proxies refuse HEAD. Ask
    // once more by GET before calling it unknown. The one byte it may serve is
    // dropped rather than read — the question was answered by the status line.
    const get = await probe(ref, true, options.signal);
    await get.body?.cancel().catch(() => undefined);
    if (get.ok) return "ok";
    if (get.status === 404) return "missing";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * A slot's pictures through editing, as one value rather than three that have
 * to agree.
 *
 * The order is the real order they were made in — the upload, then each edit —
 * and a reference that comes back is moved to the end rather than added twice,
 * so a result that names a picture already in the chain still lands in the
 * latest position. `origin` is the uploaded picture by reference (see
 * `pushVersion` for why position cannot stand in for it), and `lost` records
 * the references ComfyUI no longer has, whether that was noticed by a
 * thumbnail or by the slot's own preview.
 */
export interface VersionChain {
  /** References in the order they were made. */
  versions: string[];
  /** The uploaded picture, by reference; null once there is none. */
  origin: string | null;
  /** References known to be gone from the ComfyUI server. */
  lost: Record<string, boolean>;
}

export const EMPTY_CHAIN: VersionChain = {
  versions: [],
  origin: null,
  lost: {},
};

/** The references that are not known to be gone. */
export function usableVersions(chain: VersionChain): string[] {
  return chain.versions.filter((ref) => !chain.lost[ref]);
}

/**
 * The picture to show when the one being shown has gone: the latest that is
 * still there, or "" when none of them are.
 */
export function fallbackValue(chain: VersionChain): string {
  const usable = usableVersions(chain);
  return usable[usable.length - 1] ?? "";
}

/**
 * The chain a slot holds for `value`, with `current` being what it had.
 *
 * A value the chain already contains is one of its own pictures coming back —
 * an edit's write-back, or a version picked from the strip — and the chain is
 * kept as it is. A value it does not contain was set from outside: a fresh
 * upload, a remembered value, Remove — and starts the chain over, so the
 * versions no longer describe a picture the slot no longer holds.
 */
export function chainForValue(
  current: VersionChain,
  value: string,
): VersionChain {
  if (!value) return EMPTY_CHAIN;
  // A value the chain already knows is one of its own pictures coming back —
  // the original may be the one marked gone, and it must not be revived just
  // because the picture on show is an edit of it.
  if (current.versions.includes(value)) return current;
  return { versions: [value], origin: value, lost: {} };
}

/**
 * The chain after an edit was written back to the slot.
 *
 * The result goes last whichever version it was made from (it is the latest
 * thing made), a reference already in the strip moves there instead of being
 * duplicated, and a result previously marked gone is usable again — it is by
 * definition back, since the server just made it.
 */
export function chainEdited(current: VersionChain, ref: string): VersionChain {
  if (!ref) return current;
  const lost = { ...current.lost };
  delete lost[ref];
  return {
    versions: pushVersion(current.versions, ref),
    // An empty chain's first picture is its original. On a chain that already
    // has one, `origin` is left as it was — including when it is null because
    // the uploaded picture is gone, which an edit must not silently refill.
    origin: current.origin ?? (current.versions.length === 0 ? ref : null),
    lost,
  };
}

/**
 * The chain after the server could not serve `ref`.
 *
 * The reference stays in `versions` — the strip is the record of what was
 * made, in order, and a gap in it would misnumber every edit after it — but it
 * is marked gone and cannot be chosen. Only when the *original* is the one
 * lost does `origin` move, and then to null: Compare must not relabel an edit
 * as the original merely because the original went missing.
 */
export function chainLost(current: VersionChain, ref: string): VersionChain {
  if (!current.versions.includes(ref)) return current;
  const lost = { ...current.lost, [ref]: true };
  const origin =
    current.origin && !lost[current.origin] ? current.origin : null;
  return { versions: current.versions, origin, lost };
}

/**
 * The pictures a slot has held, with a reference that comes back moved to the
 * end rather than added twice.
 *
 * Order is what the strip's undo and redo mean, so a new result always goes
 * last whichever version it was made from: going back to an earlier picture
 * and editing it again does not pretend the new picture came earlier than it
 * did. Deduping by reference while keeping the *new* entry — rather than
 * dropping it as a repeat — keeps a result that happens to name an existing
 * picture: it is the latest thing made, so it belongs in the latest position.
 */
export function pushVersion(versions: string[], ref: string): string[] {
  if (!ref) return versions;
  return [...versions.filter((version) => version !== ref), ref];
}
