"""Palette raster -> per-layer cut masks -> traced SVG paths (image px)."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from typing import Sequence

import numpy as np

from stencil.trace import trace_mask

_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="cutfile-trace")

BLACK = (0, 0, 0)
WHITE = (255, 255, 255)


def _key(rgb) -> int:
    r, g, b = (int(v) for v in rgb)
    return (r << 16) | (g << 8) | b


def _packed(raster: np.ndarray) -> np.ndarray:
    r = raster.astype(np.int32)
    return (r[..., 0] << 16) | (r[..., 1] << 8) | r[..., 2]


def compose_raster(classes: np.ndarray, background_color: Sequence[int],
                   touchups: np.ndarray | None) -> np.ndarray:
    """Classes (0 black, 1 white, 255 background) -> RGB; opaque touchup pixels override."""
    lut = np.zeros((256, 3), np.uint8)
    lut[0] = BLACK
    lut[1] = WHITE
    lut[255] = [int(v) for v in background_color]
    out = lut[classes]
    if touchups is not None:
        on = touchups[..., 3] == 255
        out[on] = touchups[..., :3][on]
    return out


def layer_masks(raster: np.ndarray, layers) -> list[np.ndarray]:
    """Mask k = pixels of layer k's colour, plus (if stacked) pixels of every layer above."""
    packed = _packed(raster)
    keys = [_key(l.color) for l in layers]
    eq_cache: dict[int, np.ndarray] = {}

    def eq(k: int) -> np.ndarray:
        if k not in eq_cache:
            eq_cache[k] = packed == k
        return eq_cache[k]

    n = len(layers)
    out: list[np.ndarray | None] = [None] * n
    above: np.ndarray | None = None  # union of colours of layers k+1..n-1
    for i in range(n - 1, -1, -1):
        own = eq(keys[i])
        out[i] = (own | above) if (layers[i].stacked and above is not None) else own.copy()
        above = own.copy() if above is None else (above | own)
    return out  # type: ignore[return-value]


def trace_one(mask: np.ndarray, remove_speckles: float) -> str:
    return trace_mask(mask, 1.0, 1.0, turdsize=int(round(remove_speckles)))


def trace_layers(masks: list[np.ndarray], remove_speckles: float) -> list[str]:
    """Trace each mask (in parallel) to SVG path data in image px."""
    return list(_POOL.map(lambda m: trace_one(m, remove_speckles), masks))
