"""Mask cleanup for blade cutting. Masks are bool HxW, True = paint (cut-out hole).

All thresholds are in mm / mm² and converted with ``px_per_mm``.
"""
from __future__ import annotations

import cv2
import numpy as np


def _disk(r: int) -> np.ndarray:
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))


def _u8(mask: np.ndarray) -> np.ndarray:
    return mask.astype(np.uint8)


def _radius(px_per_mm: float, size_mm: float) -> int:
    return int(round(size_mm * px_per_mm / 2))


def smooth_mask(mask: np.ndarray, px_per_mm: float, smooth_mm: float) -> np.ndarray:
    """Gaussian blur of the float mask (sigma = smooth_mm*px_per_mm/2), threshold 0.5."""
    mask = mask.astype(bool)
    sigma = smooth_mm * px_per_mm / 2
    if sigma <= 0 or mask.size == 0:
        return mask.copy()
    f = cv2.GaussianBlur(mask.astype(np.float32), (0, 0), sigmaX=sigma, sigmaY=sigma,
                         borderType=cv2.BORDER_REPLICATE)
    return f > 0.5


def _drop_small(mask: np.ndarray, min_area: float, connectivity: int,
                keep_border: bool) -> np.ndarray:
    """Remove True components with area < min_area (optionally keep border-touching ones)."""
    n, labels, stats, _ = cv2.connectedComponentsWithStats(_u8(mask), connectivity=connectivity)
    if n <= 1:
        return mask.copy()
    keep = stats[:, cv2.CC_STAT_AREA] >= min_area
    if keep_border:
        h, w = mask.shape
        x, y = stats[:, cv2.CC_STAT_LEFT], stats[:, cv2.CC_STAT_TOP]
        bw, bh = stats[:, cv2.CC_STAT_WIDTH], stats[:, cv2.CC_STAT_HEIGHT]
        keep |= (x == 0) | (y == 0) | (x + bw == w) | (y + bh == h)
    keep[0] = False
    if keep[1:].all():
        return mask.copy()
    return keep[labels]


def remove_specks(mask: np.ndarray, px_per_mm: float, speck_mm2: float) -> np.ndarray:
    """Drop paint components and fill enclosed card holes with area < speck_mm2.

    Paint uses 8-connectivity; card uses 4-connectivity (the complement topology).
    Card touching the image border is connected to the margin and never filled.
    """
    mask = mask.astype(bool)
    min_area = speck_mm2 * px_per_mm * px_per_mm
    if min_area <= 0 or mask.size == 0:
        return mask.copy()
    paint = _drop_small(mask, min_area, 8, keep_border=False)
    card = _drop_small(~paint, min_area, 4, keep_border=True)
    return ~card


def widen_thin(mask: np.ndarray, px_per_mm: float, min_cut_mm: float) -> np.ndarray:
    """Widen paint features narrower than min_cut_mm. Only adds paint."""
    mask = mask.astype(bool)
    r = _radius(px_per_mm, min_cut_mm)
    if r <= 0 or not mask.any():
        return mask.copy()
    k = _disk(r)
    m = _u8(mask)
    opened = cv2.morphologyEx(m, cv2.MORPH_OPEN, k, borderType=cv2.BORDER_REPLICATE)
    thin = m & (1 - opened)
    if not thin.any():
        return mask.copy()
    grown = cv2.dilate(thin, k, borderType=cv2.BORDER_CONSTANT, borderValue=0)
    return mask | grown.astype(bool)


def remove_thin_walls(mask: np.ndarray, px_per_mm: float, min_wall_mm: float) -> np.ndarray:
    """Cut away card walls thinner than min_wall_mm. Only adds paint.

    The image is padded with card before opening so card touching the border counts
    as connected to the (wide) margin.
    """
    mask = mask.astype(bool)
    r = _radius(px_per_mm, min_wall_mm)
    if r <= 0 or not mask.any() or mask.all():
        return mask.copy()
    pad = r + 1
    card = cv2.copyMakeBorder(_u8(~mask), pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=1)
    opened = cv2.morphologyEx(card, cv2.MORPH_OPEN, _disk(r), borderType=cv2.BORDER_CONSTANT,
                              borderValue=1)
    thin_card = (card & (1 - opened))[pad:-pad, pad:-pad]
    return mask | thin_card.astype(bool)


def cleanup_mask(mask: np.ndarray, px_per_mm: float, smooth_mm: float, min_cut_mm: float,
                 min_wall_mm: float, speck_mm2: float) -> np.ndarray:
    """smooth -> remove_specks -> widen_thin -> remove_thin_walls -> remove_specks."""
    m = smooth_mask(mask, px_per_mm, smooth_mm)
    m = remove_specks(m, px_per_mm, speck_mm2)
    m = widen_thin(m, px_per_mm, min_cut_mm)
    m = remove_thin_walls(m, px_per_mm, min_wall_mm)
    m = remove_specks(m, px_per_mm, speck_mm2)
    return m
