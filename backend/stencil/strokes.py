"""Brush strokes (source-photo px) drawn onto the processed image through the adjust geometry."""
from __future__ import annotations

import hashlib
import json

import cv2
import numpy as np

from .adjust import Geometry
from .params import Stroke

_SHIFT = 4  # sub-pixel drawing precision: 1/16 px


def strokes_key(strokes: list[Stroke]) -> str:
    """Short stable digest for cache keys ("" for none)."""
    if not strokes:
        return ""
    data = json.dumps([s.model_dump() for s in strokes], separators=(",", ":"))
    return hashlib.sha1(data.encode()).hexdigest()


def draw_strokes(canvas: np.ndarray, strokes: list[Stroke], g: Geometry,
                 values: dict[str, int]) -> np.ndarray:
    """Draw each stroke whose kind is in `values` (in order: later strokes win) with that value
    onto `canvas` (output px of `g`); round caps and joins, at least 1 px wide."""
    k = float(1 << _SHIFT)
    for s in strokes:
        if s.kind not in values:
            continue
        v = int(values[s.kind])
        # continuous coords -> OpenCV pixel centres
        pts = g.map_points(np.asarray(s.pts, np.float64)) - 0.5
        ipts = np.round(pts * k).astype(np.int32)
        r = max(0.5, s.r * g.scale)
        ir = max(0, int(round(r * k)))
        thick = max(1, int(round(2 * r)))
        if len(ipts) > 1:
            cv2.polylines(canvas, [ipts.reshape(-1, 1, 2)], False, v, thickness=thick,
                          lineType=cv2.LINE_8, shift=_SHIFT)
        for p in ipts[[0, -1]]:
            cv2.circle(canvas, (int(p[0]), int(p[1])), ir, v, thickness=-1,
                       lineType=cv2.LINE_8, shift=_SHIFT)
    return canvas
