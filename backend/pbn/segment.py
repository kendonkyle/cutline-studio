"""Colour reduction and region cleanup. Pure functions on numpy arrays (pixels, not mm).

  smooth_image    edge-preserving smoothing: flattens texture so colours form paintable areas
  quantize        k-means in CIE Lab -> per-pixel colour index
  clean_regions   merge regions too small to paint or too narrow to hold a number
  finish          final region map, palette (lightest first), label positions
"""
from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np
from scipy import ndimage
from skimage.measure import label as _sk_label

_KMEANS_MAX_SAMPLES = 120_000
_ASSIGN_CHUNK = 262_144
# Area thresholds per cleanup round, as fractions of the minimum area: specks go first, so
# mid-sized regions are judged after the noise around them has been absorbed.
_AREA_SCHEDULE = (0.125, 0.5, 1.0)
MAX_ROUNDS = 8
# Protrusions are trimmed at this fraction of the minimum radius: whole regions must be fully
# wide enough for a number, but a slightly thinner arm of a big region (an eye outline, a
# stripe) is still paintable and worth keeping.
TRIM_FRACTION = 0.6


@dataclass
class Segmentation:
    labels: np.ndarray  # HxW int32 region id, 0..n-1
    region_color: np.ndarray  # (n,) palette index per region
    palette: list[str]  # "#rrggbb", lightest first; number = index + 1
    palette_area: list[float]  # fraction of the image per palette colour
    palette_regions: list[int]  # number of regions per palette colour
    label_xy: np.ndarray  # (n, 2) float px: the point of each region farthest from its border
    label_r: np.ndarray  # (n,) float px: distance from that point to the border
    unresolved: int  # regions still below the size limits when cleanup stopped


def smooth_image(img: np.ndarray, radius_px: float) -> np.ndarray:
    """Edge-preserving smoothing: mean-shift style flattening via repeated bilateral filtering.

    Removes texture (grass, fur, skin pores) while keeping the edges between areas, so the
    colour reduction produces areas rather than speckle."""
    if radius_px <= 0:
        return img
    out = img
    # bilateral cost grows with d^2; d <= 15 keeps it interactive, more passes widen the reach
    d = int(min(15, max(3, round(radius_px)) | 1))
    passes = max(1, int(round(radius_px / d * 2)))
    for _ in range(min(passes, 4)):
        out = cv2.bilateralFilter(out, d, sigmaColor=22, sigmaSpace=max(1.0, radius_px))
    if radius_px >= 1.5:
        out = cv2.medianBlur(out, 3 if radius_px < 4 else 5)
    return out


def to_lab(img: np.ndarray) -> np.ndarray:
    """uint8 RGB -> float32 CIE Lab (L 0..100, a/b about -128..127)."""
    return cv2.cvtColor(img.astype(np.float32) / 255.0, cv2.COLOR_RGB2Lab)


def quantize(img: np.ndarray, k: int) -> np.ndarray:
    """Per-pixel colour index (uint8, HxW) from k-means in Lab. Deterministic."""
    h, w = img.shape[:2]
    lab = to_lab(img).reshape(-1, 3)
    total = lab.shape[0]
    if total > _KMEANS_MAX_SAMPLES:
        idx = np.random.default_rng(0).choice(total, _KMEANS_MAX_SAMPLES, replace=False)
        sample = lab[idx]
    else:
        sample = lab
    uniq = np.unique(np.round(sample, 3), axis=0)
    if uniq.shape[0] <= k:
        centers = uniq.astype(np.float32)
    else:
        cv2.setRNGSeed(0)
        criteria = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.1)
        _, _, centers = cv2.kmeans(np.ascontiguousarray(sample), k, None, criteria, 2,
                                   cv2.KMEANS_PP_CENTERS)
    out = np.empty(total, np.uint8)
    c2 = (centers * centers).sum(1)[None, :]
    for s in range(0, total, _ASSIGN_CHUNK):
        part = lab[s:s + _ASSIGN_CHUNK]
        out[s:s + _ASSIGN_CHUNK] = (c2 - 2.0 * (part @ centers.T)).argmin(1)
    return out.reshape(h, w)


def label_regions(q: np.ndarray) -> tuple[np.ndarray, int]:
    """4-connected regions of equal value: (HxW int32 ids 0..n-1, n)."""
    lab = _sk_label(q.astype(np.int32) + 1, background=0, connectivity=1)
    return (lab - 1).astype(np.int32, copy=False), int(lab.max())


def _boundary(lab: np.ndarray) -> np.ndarray:
    """Pixels with a 4-neighbour in another region, or on the image edge."""
    b = np.zeros(lab.shape, bool)
    dx = lab[:, 1:] != lab[:, :-1]
    dy = lab[1:, :] != lab[:-1, :]
    b[:, 1:] |= dx
    b[:, :-1] |= dx
    b[1:, :] |= dy
    b[:-1, :] |= dy
    b[0, :] = b[-1, :] = True
    b[:, 0] = b[:, -1] = True
    return b


def _inside_distance(lab: np.ndarray) -> np.ndarray:
    """Per pixel: distance from its centre to its region's edge (px)."""
    interior = (~_boundary(lab)).view(np.uint8)
    # distance to the nearest boundary pixel centre; that pixel's outer edge is 0.5 px further
    return cv2.distanceTransform(interior, cv2.DIST_L2, cv2.DIST_MASK_PRECISE) + 0.5


def inscribed_radius(lab: np.ndarray, n: int) -> np.ndarray:
    """(n,) radius of the largest disc (centred on a pixel) inside each region."""
    dist = _inside_distance(lab)
    return np.asarray(ndimage.maximum(dist, labels=lab + 1, index=np.arange(1, n + 1)), np.float64)


def thin_pixels(lab: np.ndarray, radius_px: float) -> np.ndarray:
    """Pixels not covered by any disc of radius_px that fits inside their region (morphological
    opening of every region at once): thin protrusions, necks and whole narrow regions.

    A disc centred on pixel c with inside-distance >= r lies within c's region, so every pixel
    it covers belongs to that same region; one global distance transform covers all regions."""
    if radius_px <= 0:
        return np.zeros(lab.shape, bool)
    centres = _inside_distance(lab) >= radius_px
    if not centres.any():
        return np.ones(lab.shape, bool)
    to_centre = cv2.distanceTransform((~centres).view(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    return to_centre >= radius_px


def _fill_nearest(q: np.ndarray, hole: np.ndarray) -> np.ndarray:
    """Give every hole pixel the value of the nearest non-hole pixel."""
    _, nearest = cv2.distanceTransformWithLabels(hole.view(np.uint8), cv2.DIST_L2, 5,
                                                 labelType=cv2.DIST_LABEL_PIXEL)
    keep = ~hole
    lut = np.zeros(int(nearest.max()) + 1, q.dtype)
    lut[nearest[keep]] = q[keep]
    return lut[nearest]


def clean_regions(q: np.ndarray, min_area_px: float, min_radius_px: float) -> tuple[np.ndarray, int]:
    """Merge regions smaller than min_area_px or narrower than 2*min_radius_px into their
    neighbours, and trim thin protrusions (whiskers, necks) off the rest. Each removed pixel
    takes the colour of the nearest kept pixel, so a thin strip is split between the areas on
    either side. Returns (cleaned q, number of regions still below the limits)."""
    q = q.copy()
    for rnd in range(MAX_ROUNDS):
        lab, n = label_regions(q)
        final = rnd >= len(_AREA_SCHEDULE) - 1
        area = np.bincount(lab.ravel(), minlength=n)
        bad = area < min_area_px * _AREA_SCHEDULE[min(rnd, len(_AREA_SCHEDULE) - 1)]
        trim = rnd in (1, 2) and min_radius_px > 0
        if rnd >= 1 and min_radius_px > 0:
            bad |= inscribed_radius(lab, n) < min_radius_px
        if bad.all():
            bad[int(np.argmax(area))] = False
        hole = bad[lab]
        if trim:
            thin = thin_pixels(lab, min_radius_px * TRIM_FRACTION)
            if thin.all():  # nothing is wide enough: keep the widest region whole
                thin &= lab != int(np.argmax(inscribed_radius(lab, n)))
            hole |= thin
        if not hole.any():
            if final:
                return q, 0
            continue
        q = _fill_nearest(q, hole)
    lab, n = label_regions(q)
    area = np.bincount(lab.ravel(), minlength=n)
    bad = area < min_area_px
    if min_radius_px > 0:
        bad |= inscribed_radius(lab, n) < min_radius_px
    return q, int(bad.sum()) if n > 1 else 0


def finish(img: np.ndarray, q: np.ndarray, unresolved: int = 0) -> Segmentation:
    """Final regions, palette (mean image colour per used index, ordered lightest first) and
    label anchors (pole of inaccessibility on the pixel grid)."""
    lab, n = label_regions(q)
    flat = lab.ravel()
    some_pixel = np.empty(n, np.int64)  # any pixel of each region: they all share one colour
    some_pixel[flat] = np.arange(flat.size)
    region_q = q.ravel()[some_pixel]

    used = np.unique(region_q)
    qflat = q.ravel()
    counts = np.bincount(qflat, minlength=256)[used].astype(np.float64)
    rgb = img.reshape(-1, 3)
    means = np.stack([np.bincount(qflat, weights=rgb[:, c], minlength=256)[used] for c in range(3)], 1)
    means = np.clip(np.round(means / counts[:, None]), 0, 255).astype(np.uint8)
    lightness = to_lab(means[None, :, :])[0, :, 0]
    order = np.argsort(-lightness, kind="stable")  # lightest first
    remap = np.zeros(256, np.int32)
    remap[used[order]] = np.arange(used.size)
    region_color = remap[region_q]

    palette = [f"#{r:02x}{g:02x}{b:02x}" for r, g, b in means[order].tolist()]
    palette_area = (counts[order] / flat.size).tolist()
    palette_regions = np.bincount(region_color, minlength=used.size).tolist()

    dist = _inside_distance(lab)
    idx = np.arange(1, n + 1)
    pos = np.asarray(ndimage.maximum_position(dist, labels=lab + 1, index=idx), np.float64).reshape(n, 2)
    radius = np.asarray(ndimage.maximum(dist, labels=lab + 1, index=idx), np.float64).reshape(n)
    label_xy = pos[:, ::-1] + 0.5  # (row, col) of the pixel -> (x, y) of its centre

    return Segmentation(
        labels=lab, region_color=region_color, palette=palette, palette_area=palette_area,
        palette_regions=palette_regions, label_xy=label_xy, label_r=radius, unresolved=unresolved,
    )
