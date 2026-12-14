"""Params -> paint-by-numbers result, with per-stage caching.

Stages and the params each depends on (px_per_mm = detail width / width_mm):
  resize     detail_px
  smooth     + smooth_mm, width_mm
  quantize   + num_colors
  regions    + min_area_mm2, min_width_mm          (cleanup, palette, label anchors)
  vectorize  + border_smoothing                    (shared-border paths)
Style (line width, number size, tint, colour overrides) never reaches the pipeline: the
browser draws the preview from the result, and export draws the same geometry.
"""
from __future__ import annotations

import math
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Callable

import numpy as np

from stencil.separation import resize_max

from .params import Params
from .segment import Segmentation, clean_regions, finish, quantize, smooth_image
from .vectorize import vectorize

_CACHE_SIZE = 3
# Digit metrics of Arial/Helvetica in em: advance width and height of a numeral.
DIGIT_W_EM = 0.556
DIGIT_H_EM = 0.716
LABEL_FILL = 0.9  # a number's bounding box may use this share of the region's inscribed circle
MANY_REGIONS = 2500


class Superseded(Exception):
    """Raised by Pipeline.process when its `should_run` check fails after taking the lock."""


@dataclass
class PaletteEntry:
    number: int
    color: str
    area_pct: float
    regions: int


@dataclass
class Region:
    c: int  # palette index; the printed number is c + 1
    d: str  # fill path, px
    x: float  # centre of the number, px
    y: float
    fit: float  # largest number font size (px) whose box fits inside the region


@dataclass
class Result:
    width_px: int
    height_px: int
    px_per_mm: float
    image_w_mm: float
    image_h_mm: float
    palette: list[PaletteEntry]
    regions: list[Region]
    outline_d: str
    warnings: list[str]
    timing_ms: dict[str, float]


def label_fit(radius_px: float, number: int) -> float:
    """Largest font size (px) at which `number` fits a circle of radius_px around its centre."""
    half_diag = math.hypot(DIGIT_W_EM * len(str(number)) / 2, DIGIT_H_EM / 2)
    return LABEL_FILL * radius_px / half_diag


class _LRU:
    def __init__(self, size: int = _CACHE_SIZE):
        self.size = size
        self.data: OrderedDict = OrderedDict()

    def get(self, key):
        if key in self.data:
            self.data.move_to_end(key)
            return self.data[key]
        return None

    def put(self, key, value):
        self.data[key] = value
        self.data.move_to_end(key)
        while len(self.data) > self.size:
            self.data.popitem(last=False)
        return value


class Pipeline:
    def __init__(self, img: np.ndarray):
        self.img = np.ascontiguousarray(img)
        self._lock = threading.Lock()
        self._caches = {k: _LRU() for k in ("resize", "smooth", "quantize", "regions", "vectorize")}
        # number of times each heavy stage actually ran (for tests / diagnostics)
        self.stage_calls = {k: 0 for k in self._caches}

    def _stage(self, name: str, key, fn: Callable):
        cache = self._caches[name]
        hit = cache.get(key)
        if hit is None:
            self.stage_calls[name] += 1
            hit = cache.put(key, fn())
        return hit

    def process(self, params: Params, should_run: Callable[[], bool] | None = None) -> Result:
        """`should_run` is checked once the pipeline lock is held; if it returns False,
        Superseded is raised without computing."""
        with self._lock:
            if should_run is not None and not should_run():
                raise Superseded()
            return self._process(params)

    def _process(self, p: Params) -> Result:
        timing: dict[str, float] = {}
        t_all = time.perf_counter()

        def timed(name: str, key, fn: Callable):
            t0 = time.perf_counter()
            v = self._stage(name, key, fn)
            timing[name] = round((time.perf_counter() - t0) * 1000, 2)
            return v

        k_resize = (p.detail_px,)
        work = timed("resize", k_resize, lambda: resize_max(self.img, p.detail_px))
        h, w = work.shape[:2]
        ppm = w / p.width_mm

        k_smooth = k_resize + (p.smooth_mm, p.width_mm)
        smooth = timed("smooth", k_smooth, lambda: smooth_image(work, p.smooth_mm * ppm))
        k_quant = k_smooth + (p.num_colors,)
        q = timed("quantize", k_quant, lambda: quantize(smooth, p.num_colors))
        k_regions = k_quant + (p.min_area_mm2, p.min_width_mm)

        def regions() -> Segmentation:
            # floors keep a near-zero setting at a large print size from exploding into
            # single-pixel regions
            min_area = max(6.0, p.min_area_mm2 * ppm * ppm)
            min_radius = max(1.0, p.min_width_mm * ppm / 2) if p.min_width_mm > 0 else 0.0
            cleaned, unresolved = clean_regions(q, min_area, min_radius)
            return finish(work, cleaned, unresolved)

        seg: Segmentation = timed("regions", k_regions, regions)
        n = len(seg.region_color)
        k_vec = k_regions + (p.border_smoothing,)
        vec = timed("vectorize", k_vec, lambda: vectorize(seg.labels, n, p.border_smoothing))

        palette = [
            PaletteEntry(number=i + 1, color=c, area_pct=round(100 * a, 2), regions=int(r))
            for i, (c, a, r) in enumerate(zip(seg.palette, seg.palette_area, seg.palette_regions))
        ]
        regions_out = [
            Region(c=int(c), d=d, x=round(float(x), 2), y=round(float(y), 2),
                   fit=round(label_fit(float(r), int(c) + 1), 2))
            for c, d, (x, y), r in zip(seg.region_color, vec.region_d, seg.label_xy, seg.label_r)
        ]

        warnings: list[str] = []
        distinct = int(np.count_nonzero(np.bincount(q.ravel())))
        if distinct < p.num_colors:
            warnings.append(
                f"The picture has only {distinct} distinct colour(s), so {len(palette)} of "
                f"{p.num_colors} are used."
            )
        elif len(palette) < p.num_colors:
            warnings.append(
                f"{len(palette)} of {p.num_colors} colours are used — the others only covered "
                "areas smaller than the minimum region size."
            )
        if seg.unresolved:
            warnings.append(
                f"{seg.unresolved} region(s) are still smaller or narrower than the minimum — "
                "they may be hard to paint or to fit a number in."
            )
        if n > MANY_REGIONS:
            warnings.append(
                f"{n} regions is a lot to paint. Fewer colours, more smoothing or a larger "
                "minimum region size will simplify the picture."
            )

        timing["total"] = round((time.perf_counter() - t_all) * 1000, 2)
        return Result(
            width_px=int(w), height_px=int(h), px_per_mm=ppm, image_w_mm=float(p.width_mm),
            image_h_mm=h / ppm, palette=palette, regions=regions_out, outline_d=vec.outline_d,
            warnings=warnings, timing_ms=timing,
        )
