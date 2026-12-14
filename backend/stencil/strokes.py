"""Brush strokes (source-photo px) drawn onto the processed image through the adjust geometry."""
from __future__ import annotations

import hashlib
import json

import cv2
import numpy as np

from .adjust import Geometry
from .params import Stroke

_SHIFT = 4  # sub-pixel drawing precision: 1/16 px


def strokes_key(strokes) -> str:
    """Short stable digest of strokes (or edits) for cache keys ("" for none)."""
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


def apply_edits(masks: list[np.ndarray], edits, g: Geometry) -> list[np.ndarray]:
    """Layer masks (True = cut) after the hand edits, in order. Unedited layers are returned
    as they are; edited ones are copies."""
    out = list(masks)
    copied: set[int] = set()
    h, w = masks[0].shape if masks else (0, 0)
    for e in edits:
        k = e.layer
        if k >= len(out):
            continue
        if k not in copied:
            out[k] = out[k].copy()
            copied.add(k)
        m = out[k]
        s = e.stroke
        if s.kind == "flip":
            x, y = g.map_points(np.asarray(s.pts[:1], np.float64))[0]
            xi, yi = int(np.floor(x)), int(np.floor(y))
            if not (0 <= xi < w and 0 <= yi < h):
                continue
            region = m if m[yi, xi] else ~m
            _, lab = cv2.connectedComponents(region.astype(np.uint8), connectivity=4)
            comp = lab == lab[yi, xi]
            if not m[yi, xi] and (comp[0].any() or comp[-1].any() or comp[:, 0].any()
                                  or comp[:, -1].any()):
                continue  # card on the edge holds the sheet together
            m[comp] = ~m[yi, xi]
        else:
            canvas = np.zeros((h, w), np.uint8)
            draw_strokes(canvas, [s], g, {s.kind: 1})
            m[canvas > 0] = s.kind == "cut"
    return out
