"""ProjectState -> RenderResult, with per-stage LRU caches.

Stages and the state each depends on (project id and rotation are part of every key):
  image      (id, rot)
  flow       (id, rot)                      Lab + edge tangent flow
  mask       (id, rot, marks)               background segmentation
  fdog       (id, rot, marks, blur, edge_contrast)
  classes    + threshold
  raster     + background_color             palette composite before touchups (+ its PNG)
  composite  + touchups
  trace      + layer colour, stacked, colours above (if stacked), remove_speckles  (per layer)
`visible` never triggers recomputation. A `marks` blob that does not yield a mask (only one
kind of mark) is keyed as no marks, so it shares the unmasked results.
"""
from __future__ import annotations

import base64
import threading
import time
from collections import OrderedDict
from typing import Callable

import cv2
import numpy as np

from stencil.pipeline import Superseded

from .bgremove import compute_mask, decode_marks, mask_outline_d
from .layers import compose_raster, layer_masks, trace_one, _POOL as _TRACE_POOL
from .store import ProjectState, ProjectStore
from .xdog import classify, edge_tangent_flow, fdog, lab_normalized

__all__ = ["Renderer", "Superseded"]


class _LRU:
    """Small thread-safe LRU."""

    def __init__(self, size: int):
        self.size = size
        self._data: OrderedDict = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key):
        with self._lock:
            if key in self._data:
                self._data.move_to_end(key)
                return self._data[key]
            return None

    def put(self, key, value):
        with self._lock:
            self._data[key] = value
            self._data.move_to_end(key)
            while len(self._data) > self.size:
                self._data.popitem(last=False)
        return value

    def forget(self, project_id: str) -> None:
        with self._lock:
            for k in [k for k in self._data if k[0] == project_id]:
                del self._data[k]


def _png_b64(arr: np.ndarray) -> str:
    if arr.ndim == 3:
        arr = cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
    ok, buf = cv2.imencode(".png", arr, [cv2.IMWRITE_PNG_COMPRESSION, 1])
    if not ok:
        raise RuntimeError("PNG encoding failed")
    return base64.b64encode(buf.tobytes()).decode("ascii")


def _color(c) -> tuple[int, int, int]:
    return (int(c[0]), int(c[1]), int(c[2]))


class Renderer:
    def __init__(self, store: ProjectStore):
        self.store = store
        self._image = _LRU(6)
        self._flow = _LRU(4)
        self._blob = _LRU(16)
        self._mask = _LRU(6)
        self._fdog = _LRU(6)
        self._classes = _LRU(8)
        self._raster = _LRU(8)
        self._composite = _LRU(8)
        self._trace = _LRU(96)
        self._caches = [self._image, self._flow, self._blob, self._mask, self._fdog,
                        self._classes, self._raster, self._composite, self._trace]
        self._locks: dict[str, threading.Lock] = {}
        self._locks_lock = threading.Lock()
        # how often each stage actually computed (tests / diagnostics)
        self.stage_calls = {k: 0 for k in ("image", "flow", "mask", "fdog", "classes",
                                           "raster", "composite", "trace")}

    # ------------------------------------------------------------------ helpers
    def _lock(self, project_id: str) -> threading.Lock:
        with self._locks_lock:
            return self._locks.setdefault(project_id, threading.Lock())

    def forget(self, project_id: str) -> None:
        """Drop cached data of a (deleted) project."""
        for c in self._caches:
            c.forget(project_id)
        with self._locks_lock:
            self._locks.pop(project_id, None)

    def _cached(self, cache: _LRU, stage: str, key, fn):
        hit = cache.get(key)
        if hit is None:
            self.stage_calls[stage] += 1
            hit = cache.put(key, fn())
        return hit

    def _img(self, pid: str, rot: int) -> np.ndarray:
        return self._cached(self._image, "image", (pid, rot), lambda: self.store.image(pid, rot))

    def _blob_arr(self, pid: str, h: str, shape: tuple[int, int]) -> np.ndarray:
        arr = self._blob.get((pid, h))
        if arr is None:
            try:
                arr = self._blob.put((pid, h), self.store.blob_array(pid, h))
            except KeyError:
                self.store.get(pid)  # unknown project -> KeyError (404)
                raise ValueError(f"unknown blob {h!r}") from None
        if arr.shape[:2] != shape:
            raise ValueError("blob size mismatch")
        return arr

    def _mask_stage(self, pid: str, rot: int, marks: str | None, img: np.ndarray):
        """(fg mask or None, outline d)."""
        if marks is None:
            return None, ""
        marks_arr = self._blob_arr(pid, marks, img.shape[:2])

        def compute():
            m = compute_mask(img, decode_marks(marks_arr))
            return (m, mask_outline_d(m)) if m is not None else (False, "")

        m, outline = self._cached(self._mask, "mask", (pid, rot, marks), compute)
        return (None if m is False else m), outline

    # ------------------------------------------------------------------ public
    def mask(self, project_id: str, rotations: int, marks_hash: str | None) -> dict:
        with self._lock(project_id):
            img = self._img(project_id, int(rotations))
            m, outline = self._mask_stage(project_id, int(rotations), marks_hash, img)
        if m is None:
            return {"mask_png": None, "mask_outline_d": ""}
        return {"mask_png": _png_b64(m.astype(np.uint8) * 255), "mask_outline_d": outline}

    def render(self, project_id: str, state: ProjectState,
               should_run: Callable[[], bool] | None = None) -> dict:
        """RenderResult dict. Raises Superseded as soon as `should_run()` is False (checked
        once the project lock is held and again between stages)."""
        def check():
            if should_run is not None and not should_run():
                raise Superseded()

        with self._lock(project_id):
            check()
            return self._render(project_id, state, check)

    def _render(self, pid: str, s: ProjectState, check: Callable[[], None]) -> dict:
        timing: dict[str, float] = {}
        t_all = time.perf_counter()

        def timed(name, fn, *a):
            t0 = time.perf_counter()
            v = fn(*a)
            timing[name] = round((time.perf_counter() - t0) * 1000, 2)
            check()
            return v

        rot = int(s.rotations)
        img = timed("image", self._img, pid, rot)
        h, w = img.shape[:2]
        touch = self._blob_arr(pid, s.touchups, (h, w)) if s.touchups is not None else None

        fg, outline = timed("mask", self._mask_stage, pid, rot, s.marks, img)
        marks_key = s.marks if fg is not None else None

        def flow():
            lab = lab_normalized(img)
            tx, ty = edge_tangent_flow(lab)
            return np.ascontiguousarray(lab[..., 0]), tx, ty

        lum, tx, ty = timed("flow", self._cached, self._flow, "flow", (pid, rot), flow)

        k_fdog = (pid, rot, marks_key, float(s.blur), float(s.edge_contrast))
        field = timed("fdog", self._cached, self._fdog, "fdog", k_fdog,
                      lambda: fdog(lum, tx, ty, s.blur, s.edge_contrast, fg))
        k_cls = k_fdog + (float(s.threshold),)
        classes = timed("classes", self._cached, self._classes, "classes", k_cls,
                        lambda: classify(field, s.threshold, fg))
        bg = _color(s.background_color)
        k_ras = k_cls + (bg,)

        def raster():
            r = compose_raster(classes, bg, None)
            return r, _png_b64(r)

        base, base_png = timed("raster", self._cached, self._raster, "raster", k_ras, raster)
        k_comp = k_ras + (s.touchups,)
        comp = base if touch is None else timed(
            "composite", self._cached, self._composite, "composite", k_comp,
            lambda: compose_raster(classes, bg, touch))

        ds = timed("trace", self._trace_layers, k_comp, comp, s)

        layers = [
            {"color": list(_color(l.color)), "stacked": bool(l.stacked),
             "visible": bool(l.visible), "d": d}
            for l, d in zip(s.layers, ds)
        ]
        timing["total"] = round((time.perf_counter() - t_all) * 1000, 2)
        return {
            "width": int(w), "height": int(h), "layers": layers, "raster_png": base_png,
            "mask_outline_d": outline, "timing_ms": timing,
        }

    def _trace_layers(self, k_comp, comp: np.ndarray, s: ProjectState) -> list[str]:
        colors = [_color(l.color) for l in s.layers]
        turd = int(round(s.remove_speckles))
        keys = []
        for i, l in enumerate(s.layers):
            above = frozenset(colors[i + 1:]) if l.stacked else None
            keys.append(k_comp + (colors[i], above, turd))
        out: list[str | None] = [self._trace.get(k) for k in keys]
        missing = [i for i, d in enumerate(out) if d is None]
        if missing:
            self.stage_calls["trace"] += 1
            masks = layer_masks(comp, s.layers)
            ds = list(_TRACE_POOL.map(lambda i: trace_one(masks[i], s.remove_speckles), missing))
            for i, d in zip(missing, ds):
                out[i] = self._trace.put(keys[i], d)
        return out  # type: ignore[return-value]
