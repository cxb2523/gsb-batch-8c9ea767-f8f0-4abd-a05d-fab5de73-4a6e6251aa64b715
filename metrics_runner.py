"""
Phase 2 of the image-metrics feature: "Compute metrics for this session".

A background job (same shape as upscale_runner: job dict + daemon thread +
status/cancel helpers) that measures the items of an EXISTING session that have
no `metrics` yet. Pure CPU (PIL -> numpy), no VRAM, never touches the GPU.

Reliability contract of the background chain:

* Cancellation is cooperative and checked before every image is read. Once the
  cancel event is set the loop stops scheduling further images; at most the
  results already computed and still unsent are flushed once, and the job ends
  as ``cancelled``. The image in flight when cancel arrives is allowed to
  finish (same convention as upscale_runner's item driver); its result is part
  of the bounded residual flush.
* Every batch write takes ``manifest_utils._manifest_lock`` and RE-READS the
  manifest from disk inside the lock. Only the ``metrics`` field of items whose
  id is in the batch is touched (replaced / key-merged); every other field and
  every concurrent writer's changes are carried through the atomic replace.
* ``fill_missing`` merges only keys the on-disk item does not already have:
  disk keys always win, so a concurrent edit (or an adapter key) is never
  overwritten.
* A single image failing to open/decode/measure only increments ``failed``;
  the rest of the batch keeps running.
* The job opens an ``image_metrics`` run context for its whole lifetime and
  always closes the OWN token in a finally, so the adapter loader cache (and any
  VRAM references it holds) is released on complete / cancel / error. A second
  job for the same session gets a fresh context and can never reuse a closed
  one (end_run is token-scoped and idempotent).

Manifest writes happen under manifest_utils._manifest_lock: the manifest is
RELOADED from disk, the new `metrics` are set by item id, and the file is
replaced atomically, so a stale full copy is never written back and a user's
concurrent favorites/notes survive. A generation run writing the same session
keeps these metrics too: every manifest writer copies an item's on-disk
`metrics` when its in-memory copy has none (manifest_utils, flush_batch_with_vae,
the remote VAE worker).
"""
import json
import os
import re
import threading
import time
import uuid

import numpy as np
from PIL import Image

from . import image_metrics
from . import manifest_utils

_jobs = {}
_jobs_lock = threading.Lock()
FLUSH_EVERY = 25


def _image_path_for(item, images_dir):
    """Resolve the item's image file INSIDE images_dir (None for videos/sentinels/anything else)."""
    if item.get("media_type") == "video" or item.get("florence2_no_detection"):
        return None
    name = item.get("filename")
    if not name:
        m = re.search(r'[?&]filename=([^&]+)', str(item.get("file") or ""))
        name = m.group(1) if m else None
    if not name or name != os.path.basename(name) or "%" in name:
        return None
    if not name.lower().endswith((".webp", ".png", ".jpg", ".jpeg")):
        return None
    root = os.path.realpath(images_dir)
    path = os.path.realpath(os.path.join(root, name))
    if os.path.dirname(path) != root or not os.path.isfile(path):
        return None
    return path


def start_metrics_job(session_name, overwrite=False, keys=None, fill_missing=False):
    """Start the job. Returns (job_id, error). session_name must already be sanitized by the caller."""
    import folder_paths
    benchmarks_dir = os.path.realpath(os.path.join(folder_paths.get_output_directory(), "benchmarks"))
    session_dir = os.path.realpath(os.path.join(benchmarks_dir, session_name))
    if os.path.dirname(session_dir) != benchmarks_dir:
        return None, "Invalid session"
    manifest_path = os.path.join(session_dir, "manifest.json")
    images_dir = os.path.join(session_dir, "images")
    if not os.path.exists(manifest_path):
        return None, "Manifest not found"

    spec = image_metrics.normalize_spec({"enabled": True, "builtins": list(keys or image_metrics.BUILTIN_METRICS)})
    if not spec:
        return None, "No valid metric names"

    with manifest_utils._manifest_lock:
        with open(manifest_path, "r", encoding="utf-8") as f:
            items = json.load(f).get("items", [])
    if overwrite:
        targets = [it["id"] for it in items if "id" in it and _image_path_for(it, images_dir)]
    elif fill_missing:
        # Opt-in: items that have SOME metrics but lack a requested key (e.g. Sobel on older sessions)
        targets = [it["id"] for it in items if "id" in it
                   and any(k not in (it.get("metrics") or {}) for k in spec["builtins"])
                   and _image_path_for(it, images_dir)]
    else:
        targets = [it["id"] for it in items if "id" in it and not it.get("metrics")
                   and _image_path_for(it, images_dir)]
    if not targets:
        return None, "Nothing to compute (every image already has metrics, or there are no images)"

    with _jobs_lock:
        for j in _jobs.values():
            if j["status"] == "running" and j["session"] == session_name:
                return None, "A metrics job is already running for this session"

        job_id = f"metrics_{uuid.uuid4().hex[:12]}"
        job = {"id": job_id, "session": session_name, "status": "running", "completed": 0, "total": len(targets),
               "failed": 0, "error": None, "cancel": threading.Event(), "thread": None}
        _jobs[job_id] = job
        thread = threading.Thread(target=_run_metrics_thread,
                                  args=(job, targets, spec["builtins"], overwrite, manifest_path,
                                        images_dir, session_name, fill_missing),
                                  daemon=True)
        job["thread"] = thread
        thread.start()
    return job_id, None


def get_metrics_status(job_id):
    job = _jobs.get(job_id)
    if not job:
        return {"status": "not_found"}
    return {k: job[k] for k in ("status", "completed", "total", "failed", "error")}


def cancel_metrics_job(job_id):
    job = _jobs.get(job_id)
    if job and job["status"] == "running":
        job["cancel"].set()
        return True
    return False


def _atomic_replace_manifest(manifest_path, data):
    """Atomically write `data` as JSON next to the manifest.

    Uses the runner's own temp name and retries ``os.replace`` on Windows
    PermissionError (a reader may have the file open), matching
    manifest_utils._atomic_write_json. Caller holds manifest_utils._manifest_lock.
    """
    tmp = manifest_path + ".metrics.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=4)
    for _ in range(5):
        try:
            os.replace(tmp, manifest_path)
            return
        except PermissionError:  # Windows: a reader has the manifest open
            time.sleep(0.04)
    # The destination stays locked by another process: fall back to an in-place
    # write so the batch is not stranded, then remove the temp file.
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=4)
    try:
        os.remove(tmp)
    except OSError:
        pass


def _flush(manifest_path, results, overwrite, merge=False):
    """Merge `results` ({id: metrics}) into the manifest on disk under the lock; atomic replace.

    The disk manifest is re-read INSIDE the lock on every call, so a batch never
    writes from a stale full copy. Only ``metrics`` is updated, by item id:

    * merge=True (fill_missing): add only keys the item on disk does not have
      (disk wins; pre-existing adapter keys and concurrently added keys survive).
    * overwrite=True: replace the item's metrics with the computed set.
    * default: set metrics only when the on-disk item still has none.
    """
    if not results:
        return
    with manifest_utils._manifest_lock:
        with open(manifest_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict) or not isinstance(data.get("items"), list):
            raise ValueError(f"manifest {manifest_path} is not a JSON object with an items list")
        for it in data["items"]:
            if not isinstance(it, dict):
                continue
            m = results.get(it.get("id"))
            if not m:
                continue
            if merge:
                cur = it.get("metrics")
                cur = cur if isinstance(cur, dict) else {}
                it["metrics"] = {**cur, **{k: v for k, v in m.items() if k not in cur}}
            elif overwrite or not it.get("metrics"):
                it["metrics"] = dict(m)
        _atomic_replace_manifest(manifest_path, data)


def _flush_pending(manifest_path, pending, overwrite, fill_missing):
    """Flush one pending batch. Returns True on success.

    On failure the batch is left in `pending` (the caller retries it at the next
    threshold or at the final flush), so computed results are never silently
    dropped by a transient manifest write error.
    """
    try:
        _flush(manifest_path, pending, overwrite, fill_missing)
        return True
    except Exception as e:
        print(f"[GridTester] ⚠️ metrics batch flush failed (will retry): {e}")
        return False


def _send_progress(job, session_name):
    try:
        from server import PromptServer
        PromptServer.instance.send_sync("ultimate_grid.metrics_progress", {
            "session_name": session_name, "job_id": job["id"], "status": job["status"],
            "completed": job["completed"], "total": job["total"],
        })
    except Exception:
        pass


def _run_metrics_thread(job, target_ids, keys, overwrite, manifest_path, images_dir, session_name, fill_missing=False):
    cancel = job["cancel"]
    pending = {}
    ctx_token = None
    terminal = None
    terminal_error = None
    try:
        # One run context per job, closed with its own token in the finally below.
        # The runner is builtins-only today, but the context owns the adapter
        # loader cache regardless: closing it releases loaded adapter outputs and
        # any VRAM references before the terminal status is published.
        ctx_token = image_metrics.begin_run({"enabled": True, "builtins": list(keys)})

        # Snapshot the items once for path resolution and fill_missing key needs.
        # The WRITE path re-reads the manifest under the lock anyway.
        with manifest_utils._manifest_lock:
            with open(manifest_path, "r", encoding="utf-8") as f:
                manifest = json.load(f)
        by_id = {it.get("id"): it for it in manifest.get("items", []) if isinstance(it, dict)}

        flush_failed = False
        for tid in target_ids:
            # Cancel boundary #1: never read the next image once the signal is set.
            if cancel.is_set():
                break
            it = by_id.get(tid)
            path = _image_path_for(it, images_dir) if it is not None else None
            try:
                if path is None:
                    raise ValueError("no image file")
                with Image.open(path) as im:
                    arr = np.asarray(im.convert("RGB"))
                need = [k for k in keys if k not in (it.get("metrics") or {})] if fill_missing else list(keys)
                m = image_metrics.compute_metrics_numpy(arr, need) if need else {}
                if m:
                    pending[tid] = m
                else:
                    # A measurable image always yields its requested finite keys;
                    # an empty result (e.g. non-finite pixels) counts as skipped.
                    job["failed"] += 1
            except Exception as e:
                # One bad image (corrupt file, decode error, metric failure) must
                # not abort the rest of the batch or lose earlier results.
                job["failed"] += 1
                print(f"[GridTester] ⚠️ metrics skipped for item {tid}: {e}")
            job["completed"] += 1

            if len(pending) >= FLUSH_EVERY:
                if _flush_pending(manifest_path, pending, overwrite, fill_missing):
                    pending.clear()
                else:
                    flush_failed = True
                _send_progress(job, session_name)

            # Cancel boundary #2: if the signal landed while this image was
            # processed or while the batch was written, do not start the next one.
            if cancel.is_set():
                break

        # Residual flush: results finished but not yet written. After cancel this
        # is the bounded set allowed by the cancel contract; on a healthy disk it
        # persists every computed result (so a mid-run failure of the thread
        # itself cannot strand the batch in memory).
        if pending:
            if _flush_pending(manifest_path, pending, overwrite, fill_missing):
                pending.clear()
            else:
                flush_failed = True

        if cancel.is_set():
            terminal = "cancelled"
        elif flush_failed:
            terminal = "error"
            terminal_error = "one or more manifest writes failed; some computed metrics were not saved"
        else:
            terminal = "complete"
        print(f"[GridTester] 📏 metrics job {terminal}: {job['completed']}/{job['total']} images, {job['failed']} skipped")
    except Exception as e:
        terminal = "error"
        terminal_error = str(e)
        print(f"[GridTester] ❌ metrics job failed: {e}")
    finally:
        # Release the run context (loader_cache.clear() + adapter VRAM release)
        # BEFORE publishing the terminal status, so a status poller / a second
        # job can never observe this job's closed context or reuse its cache.
        if ctx_token is not None:
            try:
                image_metrics.end_run(ctx_token)
            except Exception as e:
                print(f"[GridTester] ⚠️ metrics run-context cleanup failed: {e}")
            ctx_token = None
        job["status"] = terminal or "error"
        if terminal_error:
            job["error"] = terminal_error
        _send_progress(job, session_name)
