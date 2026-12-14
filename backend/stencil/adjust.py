"""Photo adjustments before separation: quarter turns, mirror, straighten, crop, then tones.

Geometry is one affine map from source pixels to output pixels (continuous coordinates, pixel
(i, j) covers [i, i+1) x [j, j+1)), so anything drawn in source coordinates (background marks,
touch-up strokes) maps onto the processed image exactly, whatever the crop or rotation.

Order, as the user sees it: turn by quarter turns (clockwise), mirror left-right, straighten by
a small angle (clockwise positive; the result is cropped to the largest upright rectangle inside
the turned picture, so no empty corners), then crop (fractions of the straightened picture).
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import cv2
import numpy as np

from .params import Adjust
from .separation import resize_max


def inscribed(w: float, h: float, angle_deg: float) -> tuple[float, float]:
    """Largest-area upright rectangle inside a w x h rectangle rotated by angle_deg."""
    if w <= 0 or h <= 0:
        return 0.0, 0.0
    a = math.radians(angle_deg)
    sin_a, cos_a = abs(math.sin(a)), abs(math.cos(a))
    if sin_a < 1e-12:
        return float(w), float(h)
    long_side, short_side = (w, h) if w >= h else (h, w)
    if short_side <= 2.0 * sin_a * cos_a * long_side or abs(sin_a - cos_a) < 1e-10:
        x = 0.5 * short_side  # half-constrained: two corners touch the longer sides
        wr, hr = (x / sin_a, x / cos_a) if w >= h else (x / cos_a, x / sin_a)
    else:
        cos_2a = cos_a * cos_a - sin_a * sin_a
        wr, hr = (w * cos_a - h * sin_a) / cos_2a, (h * cos_a - w * sin_a) / cos_2a
    return wr, hr


def _t(tx: float, ty: float) -> np.ndarray:
    return np.array([[1, 0, tx], [0, 1, ty], [0, 0, 1]], np.float64)


def _s(sx: float, sy: float) -> np.ndarray:
    return np.array([[sx, 0, 0], [0, sy, 0], [0, 0, 1]], np.float64)


def is_identity_geometry(adj: Adjust) -> bool:
    return adj.rotate == 0 and not adj.mirror and adj.straighten == 0 and adj.crop is None


@dataclass
class Geometry:
    """Source px -> output px (3x3, continuous coords) and the output size."""

    m: np.ndarray
    out_w: int
    out_h: int
    src_w: int
    src_h: int
    plain: bool = False  # no turn, mirror, straighten or crop: only downscaled

    @property
    def scale(self) -> float:
        """Length scale (the map is a similarity up to sub-pixel rounding)."""
        return math.sqrt(abs(np.linalg.det(self.m[:2, :2])))

    def map_points(self, pts: np.ndarray) -> np.ndarray:
        """(N, 2) source px -> output px."""
        pts = np.asarray(pts, np.float64).reshape(-1, 2)
        return pts @ self.m[:2, :2].T + self.m[:2, 2]


def plan_geometry(src_w: int, src_h: int, adj: Adjust, max_px: int) -> Geometry:
    """The map and output size for a src_w x src_h source, long side of the result <= max_px."""
    w, h = float(src_w), float(src_h)
    if is_identity_geometry(adj):
        s = min(1.0, max_px / max(w, h))
        ow, oh = max(1, round(w * s)), max(1, round(h * s))
        return Geometry(_s(ow / w, oh / h), ow, oh, src_w, src_h, plain=True)
    k = (adj.rotate // 90) % 4
    turn = {
        0: np.eye(3),
        1: np.array([[0, -1, h], [1, 0, 0], [0, 0, 1]], np.float64),  # (x, y) -> (h - y, x)
        2: np.array([[-1, 0, w], [0, -1, h], [0, 0, 1]], np.float64),
        3: np.array([[0, 1, 0], [-1, 0, w], [0, 0, 1]], np.float64),  # (x, y) -> (y, w - x)
    }[k]
    w1, h1 = (h, w) if k % 2 else (w, h)
    m = turn
    if adj.mirror:
        m = np.array([[-1, 0, w1], [0, 1, 0], [0, 0, 1]], np.float64) @ m
    wr, hr = inscribed(w1, h1, adj.straighten)
    if adj.straighten:
        a = math.radians(adj.straighten)  # y-down: this matrix turns clockwise on screen
        rot = np.array([[math.cos(a), -math.sin(a), 0], [math.sin(a), math.cos(a), 0],
                        [0, 0, 1]], np.float64)
        m = _t(wr / 2, hr / 2) @ rot @ _t(-w1 / 2, -h1 / 2) @ m
    cx, cy, cw, ch = adj.crop if adj.crop is not None else (0.0, 0.0, 1.0, 1.0)
    cw_px, ch_px = max(cw * wr, 1e-6), max(ch * hr, 1e-6)
    s = min(1.0, max_px / max(cw_px, ch_px))
    ow, oh = max(1, round(cw_px * s)), max(1, round(ch_px * s))
    m = _s(ow / cw_px, oh / ch_px) @ _t(-cx * wr, -cy * hr) @ m
    return Geometry(m, ow, oh, src_w, src_h)


def _cv(m: np.ndarray) -> np.ndarray:
    """Continuous-coordinate affine -> OpenCV's pixel-centre convention (2x3)."""
    return (_t(-0.5, -0.5) @ m @ _t(0.5, 0.5))[:2]


def apply_geometry(img: np.ndarray, g: Geometry, nearest: bool = False) -> np.ndarray:
    """Warp an image (or a raster in the same frame at any resolution) onto the output."""
    h, w = img.shape[:2]
    if g.plain and (w, h) == (g.src_w, g.src_h) and not nearest:
        # plain downscale: exactly the old resize stage
        return resize_max(img, max(g.out_w, g.out_h))
    m = g.m @ _s(g.src_w / w, g.src_h / h)  # this raster's px -> source px -> output px
    flags = cv2.INTER_NEAREST if nearest else cv2.INTER_LINEAR
    sc = math.sqrt(abs(np.linalg.det(m[:2, :2])))
    if sc < 0.8 and not nearest:
        # shrink first (area averaging) so the warp does not alias
        tw, th = max(1, round(w * sc)), max(1, round(h * sc))
        img = cv2.resize(img, (tw, th), interpolation=cv2.INTER_AREA)
        m = m @ _s(w / tw, h / th)
    return cv2.warpAffine(np.ascontiguousarray(img), _cv(m), (g.out_w, g.out_h), flags=flags,
                          borderMode=cv2.BORDER_REPLICATE)


def tone_lut(adj: Adjust) -> np.ndarray | None:
    """256-entry LUT for brightness, contrast (about mid-grey) and gamma; None if neutral."""
    if adj.brightness == 0 and adj.contrast == 0 and adj.gamma == 1:
        return None
    v = np.arange(256, dtype=np.float64) / 255.0
    v = v + 0.5 * adj.brightness
    v = (v - 0.5) * math.exp(2.0 * adj.contrast) + 0.5
    v = np.clip(v, 0.0, 1.0) ** (1.0 / adj.gamma)
    return np.clip(np.round(v * 255.0), 0, 255).astype(np.uint8)


def apply_tones(img: np.ndarray, adj: Adjust) -> np.ndarray:
    lut = tone_lut(adj)
    return img if lut is None else cv2.LUT(img, lut)


def adjust_image(img: np.ndarray, adj: Adjust, max_px: int,
                 full: bool = False) -> tuple[np.ndarray, Geometry]:
    """Adjusted copy with long side <= max_px; `full` ignores the crop (for editing it)."""
    if full and adj.crop is not None:
        adj = adj.model_copy(update={"crop": None})
    h, w = img.shape[:2]
    g = plan_geometry(w, h, adj, max_px)
    return apply_tones(apply_geometry(img, g), adj), g
