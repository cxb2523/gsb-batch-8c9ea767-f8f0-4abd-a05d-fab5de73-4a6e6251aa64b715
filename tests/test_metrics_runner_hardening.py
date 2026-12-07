"""Acceptance hardening for the metrics_runner background chain.

Covers the five required acceptance scenarios:
  1. normal backfill writes every builtin metric;
  2. cancel persists at most the completed prefix and never reads later images;
  3. concurrent favorite/note edits survive the locked re-read / id-only writes;
  4. fill_missing never overwrites keys already on disk (even if added mid-run);
  5. a single unreadable / failing image only increments failed.

Plus the image_metrics run-context contract: the runner closes its own context on
complete and cancel, releases the adapter loader cache, and a second consecutive
job gets a fresh context instead of reusing a closed one.

Import/loader setup mirrors tests/test_metrics_runner.py: tests/conftest.py
registers a lock-less manifest_utils stub under the package name, so the real
manifest_utils.py is loaded here and monkeypatched onto mr (the runner's lock is
the real module's lock, which the concurrency editor shares).
"""
import importlib
import importlib.util
import json
import os
import sys
import threading
import time
import types

import numpy as np
import pytest
from PIL import Image

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_PKG = os.path.basename(_ROOT)
mr = importlib.import_module(f"{_PKG}.metrics_runner")
_mu_spec = importlib.util.spec_from_file_location(f"{_PKG}.manifest_utils_harden",
                                                  os.path.join(_ROOT, "manifest_utils.py"))
_mu = importlib.util.module_from_spec(_mu_spec)
_mu.__package__ = _PKG
_mu_spec.loader.exec_module(_mu)
im = importlib.import_module(f"{_PKG}.image_metrics")


def _save(path, value, size=(24, 24)):
    Image.fromarray(np.full((size[1], size[0], 3), int(value), np.uint8)).save(path)


@pytest.fixture
def env(tmp_path, monkeypatch):
    out = tmp_path / "out"
    sdir = out / "benchmarks" / "s1"
    imgdir = sdir / "images"
    imgdir.mkdir(parents=True)
    monkeypatch.setattr(sys.modules["folder_paths"], "get_output_directory",
                        lambda: str(out), raising=False)
    monkeypatch.setattr(mr, "manifest_utils", _mu)
    mr._jobs.clear()
    im._stack.clear()
    yield types.SimpleNamespace(tmp_path=tmp_path, out=out, sdir=sdir, imgdir=imgdir,
                                 mp=sdir / "manifest.json", mu=_mu, mr=mr, im=im)
    mr._jobs.clear()
    im._stack.clear()


def _build(env, n_images=8, values=None, corrupt=(), metrics_by_id=None, extra_items=()):
    items = []
    for i in range(1, n_images + 1):
        name = f"img_{i:02d}.png"
        if i in corrupt:
            (env.imgdir / name).write_bytes(b"NOT-A-REAL-PNG-BYTES" * 8)
        else:
            v = values[i] if values and i in values else (17 + i * 7) % 256
            _save(env.imgdir / name, v)
        it = {"id": i, "filename": name,
              "file": f"/view?filename={name}&type=output&subfolder=benchmarks/s1/images"}
        if metrics_by_id and i in metrics_by_id:
            it["metrics"] = dict(metrics_by_id[i])
        items.append(it)
    items.extend(extra_items)
    env.mp.write_text(json.dumps({"session_name": "s1", "meta": {"keep": True}, "items": items}),
                      encoding="utf-8")
    return items


def _items(env):
    data = json.loads(env.mp.read_text(encoding="utf-8"))
    return {i["id"]: i for i in data["items"]}, data


def _wait(job_id, timeout=30):
    deadline = time.time() + timeout
    st = mr.get_metrics_status(job_id)
    while st["status"] == "running" and time.time() < deadline:
        time.sleep(0.01)
        st = mr.get_metrics_status(job_id)
    job = mr._jobs.get(job_id)
    if job is not None and job.get("thread") is not None:
        job["thread"].join(timeout=10)
    return mr.get_metrics_status(job_id)


class _ColorGate:
    """Patch compute_metrics_numpy so the solid-color image with `value` blocks
    inside the worker until release(); entered is set once the block is reached."""

    def __init__(self, monkeypatch, value):
        self.value = int(value)
        self.entered = threading.Event()
        self.release = threading.Event()
        self._orig = im.compute_metrics_numpy

        def gated(arr, keys=im.BUILTIN_METRICS):
            a = np.asarray(arr)
            if a.ndim == 3 and abs(float(a[..., 0].mean()) - self.value) < 2.0:
                self.entered.set()
                self.release.wait(15)
            return self._orig(arr, keys)

        monkeypatch.setattr(im, "compute_metrics_numpy", gated)


# ---------------------------------------------------------------------------
# 1. Normal backfill
# ---------------------------------------------------------------------------
def test_normal_backfill_writes_all_builtins_and_preserves_structure(env):
    _build(env, n_images=6)
    job_id, err = mr.start_metrics_job("s1")
    assert err is None
    st = _wait(job_id)
    assert st["status"] == "complete"
    assert st["failed"] == 0 and st["total"] == 6

    by, data = _items(env)
    assert data["session_name"] == "s1" and data["meta"] == {"keep": True}
    assert len(data["items"]) == 6
    for i in range(1, 7):
        assert set(by[i]["metrics"]) == set(im.BUILTIN_METRICS)
    # solid gray 17+7i -> luma on the 0..1 scale
    assert by[1]["metrics"]["luma"] == pytest.approx(24 / 255, abs=2e-3)
    assert im._stack == []
    assert not (env.sdir / "manifest.json.metrics.tmp").exists()


def test_skipped_video_sentinel_and_traversal_items(env):
    extra = [
        {"id": 901, "file": "/view?filename=clip.mp4&type=output", "media_type": "video"},
        {"id": 902, "filename": "../../../secret.png"},
        {"id": 903, "file": "/view?filename=..%2F..%2F..%2Fsecret.png"},
        {"id": 904, "florence2_no_detection": True, "filename": "img_01.png"},
        {"id": 905, "filename": "missing.webp"},
    ]
    _build(env, n_images=3, extra_items=extra)
    job_id, err = mr.start_metrics_job("s1")
    assert err is None
    st = _wait(job_id)
    assert st["status"] == "complete" and st["total"] == 3 and st["failed"] == 0
    by, _ = _items(env)
    for sid in (901, 902, 903, 904, 905):
        assert "metrics" not in by[sid]


# ---------------------------------------------------------------------------
# 2. Cancel: bounded writeback, status cancelled, no later image reads
# ---------------------------------------------------------------------------
def test_cancel_keeps_completed_prefix_and_skips_later_images(env, monkeypatch):
    n = 20
    boundary = 5
    boundary_value = 211
    _build(env, n_images=n, values={boundary: boundary_value})
    monkeypatch.setattr(mr, "FLUSH_EVERY", 4)
    gate = _ColorGate(monkeypatch, boundary_value)

    job_id, err = mr.start_metrics_job("s1")
    assert err is None
    try:
        assert gate.entered.wait(10), "worker never reached the boundary image"
        # ids 1..4 were flushed as the first batch (FLUSH_EVERY=4); id 5 is in flight.
        assert mr.cancel_metrics_job(job_id) is True
    finally:
        gate.release.set()

    st = _wait(job_id)
    assert st["status"] == "cancelled"
    assert st["completed"] == boundary and st["total"] == n
    assert mr.cancel_metrics_job(job_id) is False

    by, _ = _items(env)
    # The processed prefix (first batch + the in-flight boundary's residual) is on disk.
    for i in range(1, boundary + 1):
        assert "metrics" in by[i], f"completed item {i} must be persisted after cancel"
    # Everything after the cancel boundary was never read or written.
    for i in range(boundary + 1, n + 1):
        assert "metrics" not in by[i], f"later item {i} must not be written after cancel"
    assert im._stack == []
    assert not (env.sdir / "manifest.json.metrics.tmp").exists()


def test_cancel_before_first_image_writes_nothing_and_is_cancelled(env, monkeypatch):
    _build(env, n_images=10)
    # Block the worker inside begin_run (before its first cancel check / image read)
    # so the cancel is guaranteed to land first.
    entered = threading.Event()
    release = threading.Event()
    real_begin = im.begin_run

    def blocking_begin(spec):
        entered.set()
        release.wait(15)
        return real_begin(spec)

    monkeypatch.setattr(im, "begin_run", blocking_begin)
    job_id, err = mr.start_metrics_job("s1")
    assert err is None
    try:
        assert entered.wait(10), "worker never entered the run context"
        assert mr.cancel_metrics_job(job_id) is True
    finally:
        release.set()
    st = _wait(job_id)
    assert st["status"] == "cancelled" and st["completed"] == 0
    by, _ = _items(env)
    written = [i for i, it in by.items() if isinstance(i, int) and 1 <= i <= 10 and "metrics" in it]
    assert written == []
    assert im._stack == []


# ---------------------------------------------------------------------------
# 3. Concurrent edits: locked re-read + id-only metrics update preserves them
# ---------------------------------------------------------------------------
def test_concurrent_favorite_and_note_edits_survive_job(env, monkeypatch):
    n = 16
    _build(env, n_images=n)
    monkeypatch.setattr(mr, "FLUSH_EVERY", 3)
    orig_compute = im.compute_metrics_numpy

    def slow_compute(arr, keys=im.BUILTIN_METRICS):
        time.sleep(0.01)
        return orig_compute(arr, keys)

    monkeypatch.setattr(im, "compute_metrics_numpy", slow_compute)

    lock = _mu._manifest_lock
    recorded_notes = {}
    stop = threading.Event()

    def editor():
        k = 0
        while not stop.is_set():
            tid = (k % n) + 1
            note = f"user-note-{k}-id{tid}"
            with lock:
                with open(env.mp, "r", encoding="utf-8") as f:
                    data = json.load(f)
                for it in data.get("items", []):
                    if it.get("id") == tid:
                        it["favorited"] = True
                        it["note"] = note
                _mu._atomic_write_json(str(env.mp), data)
            recorded_notes[tid] = note
            k += 1
            time.sleep(0.004)

    editor_thread = threading.Thread(target=editor, daemon=True)
    job_id, err = mr.start_metrics_job("s1")
    assert err is None
    editor_thread.start()
    st = _wait(job_id)
    stop.set()
    editor_thread.join(timeout=10)

    assert st["status"] == "complete" and st["failed"] == 0
    by, data = _items(env)
    assert len(data["items"]) == n and data["meta"] == {"keep": True}
    for i in range(1, n + 1):
        assert set(by[i]["metrics"]) == set(im.BUILTIN_METRICS)
        assert by[i].get("favorited") is True
    # Every note the editor landed is preserved by the runner's locked reloads.
    assert len(recorded_notes) == n
    for tid, note in recorded_notes.items():
        assert by[tid].get("note") == note
    assert not (env.sdir / "manifest.json.metrics.tmp").exists()
    assert not (env.sdir / "manifest.json.tmp").exists()


def test_flush_reload_interleaving_keeps_edit_landed_between_flushes(env):
    # Deterministic sibling of the concurrency scenario: an edit lands on disk
    # after the first batch flush and before the second; both writes must merge.
    _build(env, n_images=4)
    mr._flush(str(env.mp), {1: {"luma": 0.11}}, False)
    data = json.loads(env.mp.read_text(encoding="utf-8"))
    for it in data["items"]:
        if it["id"] == 3:
            it["favorited"] = True
            it["note"] = "concurrent"
    env.mp.write_text(json.dumps(data), encoding="utf-8")
    mr._flush(str(env.mp), {3: {"luma": 0.77}}, False)
    by, _ = _items(env)
    assert by[1]["metrics"] == {"luma": 0.11}
    assert by[3]["metrics"] == {"luma": 0.77}
    assert by[3]["favorited"] is True and by[3]["note"] == "concurrent"


# ---------------------------------------------------------------------------
# 4. fill_missing: disk keys win, including keys added mid-run
# ---------------------------------------------------------------------------
def test_fill_missing_keeps_existing_disk_keys_and_adds_others(env, monkeypatch):
    boundary = 3
    boundary_value = 177
    _build(env, n_images=6, values={boundary: boundary_value},
           metrics_by_id={boundary: {"luma": 1.0}})
    gate = _ColorGate(monkeypatch, boundary_value)

    job_id, err = mr.start_metrics_job("s1", fill_missing=True)
    assert err is None
    try:
        assert gate.entered.wait(10)
        # A concurrent user/edit (or another writer) adds sobel to the boundary
        # item while the worker is still measuring it.
        with _mu._manifest_lock:
            data = json.loads(env.mp.read_text(encoding="utf-8"))
            for it in data["items"]:
                if it.get("id") == boundary:
                    it["metrics"]["sobel"] = 7.77
            _mu._atomic_write_json(str(env.mp), data)
    finally:
        gate.release.set()

    st = _wait(job_id)
    assert st["status"] == "complete" and st["failed"] == 0
    by, _ = _items(env)
    m = by[boundary]["metrics"]
    assert m["luma"] == 1.0                    # pre-existing key untouched
    assert m["sobel"] == 7.77                  # disk-added key wins over computed
    for k in im.BUILTIN_METRICS:
        assert k in m                          # the rest of the requested keys were added
    for i in (1, 2, 4, 5, 6):
        assert set(by[i]["metrics"]) == set(im.BUILTIN_METRICS)


def test_fill_missing_static_does_not_overwrite_any_existing_key(env):
    old_six = ("sharpness", "entropy", "colorfulness", "contrast", "luma", "saturation")
    old = {k: 1.5 for k in old_six}
    old["aesthetic"] = 6.5
    _build(env, n_images=2, metrics_by_id={2: old})
    job_id, err = mr.start_metrics_job("s1", fill_missing=True)
    assert err is None
    assert _wait(job_id)["status"] == "complete"
    by, _ = _items(env)
    m = by[2]["metrics"]
    for k in old_six:
        assert m[k] == 1.5
    assert m["aesthetic"] == 6.5 and "sobel" in m
    assert set(by[1]["metrics"]) == set(im.BUILTIN_METRICS)


# ---------------------------------------------------------------------------
# 5. Single image failure isolation
# ---------------------------------------------------------------------------
def test_corrupt_image_counts_failed_and_others_continue(env):
    _build(env, n_images=6, corrupt={3})
    job_id, err = mr.start_metrics_job("s1")
    assert err is None
    st = _wait(job_id)
    assert st["status"] == "complete"
    assert st["total"] == 6 and st["failed"] == 1
    by, _ = _items(env)
    assert "metrics" not in by[3]
    for i in (1, 2, 4, 5, 6):
        assert set(by[i]["metrics"]) == set(im.BUILTIN_METRICS)


def test_compute_exception_for_one_image_does_not_stop_batch(env, monkeypatch):
    n = 5
    boom_id = 4
    boom_value = 201
    _build(env, n_images=n, values={boom_id: boom_value})
    orig = im.compute_metrics_numpy

    def flaky(arr, keys=im.BUILTIN_METRICS):
        a = np.asarray(arr)
        if a.ndim == 3 and abs(float(a[..., 0].mean()) - boom_value) < 2:
            raise RuntimeError("simulated metric failure")
        return orig(arr, keys)

    monkeypatch.setattr(im, "compute_metrics_numpy", flaky)
    job_id, err = mr.start_metrics_job("s1")
    assert err is None
    st = _wait(job_id)
    assert st["status"] == "complete" and st["failed"] == 1
    by, _ = _items(env)
    assert "metrics" not in by[boom_id]
    for i in (1, 2, 3, 5):
        assert set(by[i]["metrics"]) == set(im.BUILTIN_METRICS)


# ---------------------------------------------------------------------------
# 6. image_metrics run-context lifecycle / no closed-context reuse
# ---------------------------------------------------------------------------
def _install_context_spy(monkeypatch):
    real_begin = im.begin_run
    real_end = im.end_run
    ctxs, end_tokens, specs = [], [], []

    def spy_begin(spec):
        ctx = real_begin(spec)
        ctxs.append(ctx)
        # Pretend an adapter's loaded outputs live in the run cache.
        ctx.loader_cache["fake_adapter"] = {0: object()}
        specs.append(spec)
        return ctx

    def spy_end(token=None):
        end_tokens.append(token)
        return real_end(token)

    monkeypatch.setattr(im, "begin_run", spy_begin)
    monkeypatch.setattr(im, "end_run", spy_end)
    return types.SimpleNamespace(ctxs=ctxs, end_tokens=end_tokens, specs=specs)


def test_context_released_after_complete_and_fresh_on_second_job(env, monkeypatch):
    spy = _install_context_spy(monkeypatch)
    _build(env, n_images=6)

    jid1, err = mr.start_metrics_job("s1")
    assert err is None
    assert _wait(jid1)["status"] == "complete"
    mr._jobs[jid1]["thread"].join(5)

    assert len(spy.ctxs) == 1 and len(spy.end_tokens) == 1
    ctx1 = spy.ctxs[0]
    assert spy.end_tokens[0] is ctx1
    assert ctx1.closed is True and ctx1.loader_cache == {}
    assert spy.specs[0]["builtins"] == list(im.BUILTIN_METRICS)
    assert im._stack == []

    # Same session, second consecutive backfill (overwrite: everything is measured now).
    jid2, err = mr.start_metrics_job("s1", overwrite=True)
    assert err is None
    assert _wait(jid2)["status"] == "complete"
    mr._jobs[jid2]["thread"].join(5)

    assert len(spy.ctxs) == 2
    ctx2 = spy.ctxs[1]
    assert ctx2 is not ctx1                 # never reuses the closed first context
    assert spy.end_tokens[1] is ctx2
    assert ctx2.closed is True and ctx2.loader_cache == {}
    assert im._stack == []


def test_context_released_after_cancel_and_second_job_uses_fresh_context(env, monkeypatch):
    spy = _install_context_spy(monkeypatch)
    n = 12
    boundary = 4
    boundary_value = 193
    _build(env, n_images=n, values={boundary: boundary_value})
    gate = _ColorGate(monkeypatch, boundary_value)

    jid1, err = mr.start_metrics_job("s1")
    assert err is None
    try:
        assert gate.entered.wait(10)
        assert mr.cancel_metrics_job(jid1) is True
    finally:
        gate.release.set()
    assert _wait(jid1)["status"] == "cancelled"
    mr._jobs[jid1]["thread"].join(5)

    assert len(spy.ctxs) == 1
    ctx1 = spy.ctxs[0]
    assert ctx1.closed is True and ctx1.loader_cache == {}
    assert spy.end_tokens[0] is ctx1 and im._stack == []

    # The cancelled prefix measured ids 1..4; a default-mode restart targets the
    # remaining items and must open a brand-new context.
    jid2, err = mr.start_metrics_job("s1")
    assert err is None
    st2 = _wait(jid2)
    assert st2["status"] == "complete" and st2["total"] == n - boundary
    mr._jobs[jid2]["thread"].join(5)

    assert len(spy.ctxs) == 2 and spy.ctxs[1] is not ctx1
    assert spy.ctxs[1].closed is True and spy.ctxs[1].loader_cache == {}
    assert spy.end_tokens[1] is spy.ctxs[1]
    assert im._stack == []
    by, _ = _items(env)
    for i in range(1, n + 1):
        assert "metrics" in by[i]            # prefix from job 1 + rest from job 2
