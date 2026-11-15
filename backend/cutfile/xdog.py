"""Flow-based extended difference of Gaussians (FDoG / XDoG) line art.

Every step is vectorised over the whole image: per sample offset one `cv2.remap` call
(INTER_LINEAR, BORDER_REPLICATE) and weighted accumulation in numpy. No per-pixel loops.
"""
from __future__ import annotations

import math
import os
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

# LIC (along-edge smoothing) never takes more than this many steps per side.
_MAX_LIC_STEPS = 16
_WORKERS = max(1, min(8, os.cpu_count() or 1))
_POOL = ThreadPoolExecutor(max_workers=_WORKERS, thread_name_prefix="xdog")


def lab_normalized(img: np.ndarray) -> np.ndarray:
    """RGB uint8 -> float32 (L/100, 0.5+0.5*a/127, 0.5+0.5*b/127)."""
    lab = cv2.cvtColor(np.ascontiguousarray(img).astype(np.float32) / 255.0, cv2.COLOR_RGB2Lab)
    out = np.empty_like(lab)
    out[..., 0] = lab[..., 0] / 100.0
    out[..., 1] = 0.5 + 0.5 * lab[..., 1] / 127.0
    out[..., 2] = 0.5 + 0.5 * lab[..., 2] / 127.0
    return out


def edge_tangent_flow(lab: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Unit tangent field (tx, ty) along edges, from the smoothed structure tensor."""
    h, w = lab.shape[:2]
    gx = cv2.Sobel(lab, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(lab, cv2.CV_32F, 0, 1, ksize=3)
    e = (gx * gx).sum(axis=2)
    f = (gx * gy).sum(axis=2)
    g = (gy * gy).sum(axis=2)
    sigma_c = 0.005 * math.sqrt(w * h)
    if sigma_c > 1e-3:
        e = cv2.GaussianBlur(e, (0, 0), sigma_c, borderType=cv2.BORDER_REPLICATE)
        f = cv2.GaussianBlur(f, (0, 0), sigma_c, borderType=cv2.BORDER_REPLICATE)
        g = cv2.GaussianBlur(g, (0, 0), sigma_c, borderType=cv2.BORDER_REPLICATE)
    e = e.astype(np.float64)
    f = f.astype(np.float64)
    g = g.astype(np.float64)
    lam1 = 0.5 * (e + g + np.sqrt((g - e) ** 2 + 4.0 * f * f))
    # Minor eigenvector: (E - λ1, F), or equivalently (F, G - λ1). Use whichever is longer
    # for numerical robustness (they are parallel up to sign; sign is irrelevant).
    ax, ay = e - lam1, f
    bx, by = f, g - lam1
    la = ax * ax + ay * ay
    lb = bx * bx + by * by
    use_b = lb > la
    vx = np.where(use_b, bx, ax)
    vy = np.where(use_b, by, ay)
    n = np.sqrt(np.maximum(la, lb))
    zero = n <= 1e-12
    n[zero] = 1.0
    tx = (vx / n).astype(np.float32)
    ty = (vy / n).astype(np.float32)
    tx[zero] = 0.0
    ty[zero] = 1.0
    return tx, ty


def _row_chunks(h: int) -> list[tuple[int, int]]:
    n = max(1, min(_WORKERS * 2, h // 48))
    edges = np.linspace(0, h, n + 1).round().astype(int)
    return [(int(a), int(b)) for a, b in zip(edges[:-1], edges[1:]) if b > a]


def _by_rows(fn, h: int) -> np.ndarray:
    """Run fn(r0, r1) -> rows [r0, r1) of the result on row strips in parallel threads
    (cv2.remap and large numpy ops release the GIL)."""
    chunks = _row_chunks(h)
    if len(chunks) == 1:
        return fn(0, h)
    return np.concatenate(list(_POOL.map(lambda c: fn(*c), chunks)), axis=0)


def _grid(r0: int, r1: int, w: int) -> tuple[np.ndarray, np.ndarray]:
    xs = np.arange(w, dtype=np.float32)
    ys = np.arange(r0, r1, dtype=np.float32)
    return (np.repeat(xs[None, :], r1 - r0, axis=0),
            np.repeat(ys[:, None], w, axis=1))


def _remap(src: np.ndarray, mx: np.ndarray, my: np.ndarray) -> np.ndarray:
    return cv2.remap(src, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def _dog_across(lum: np.ndarray, tx: np.ndarray, ty: np.ndarray, blur: float, p: float,
                fg: np.ndarray | None) -> np.ndarray:
    """Difference of Gaussians sampled along the gradient direction n = (ty, -tx)."""
    h, w = lum.shape
    sig_e = float(blur)
    sig_r = max(1.2, 1.6 * float(blur))
    reach = 2.0 * sig_r
    inv2e = 1.0 / (2.0 * sig_e * sig_e) if sig_e >= 1e-3 else None
    inv2r = 1.0 / (2.0 * sig_r * sig_r)
    src = lum if fg is None else cv2.merge([lum, fg.astype(np.float32)])
    k_max = int(math.floor(reach))

    def strip(r0: int, r1: int) -> np.ndarray:
        nx, ny = ty[r0:r1], -tx[r0:r1]
        ds = 1.0 / np.maximum(np.maximum(np.abs(nx), np.abs(ny)), 1e-6)
        xx, yy = _grid(r0, r1, w)
        c = lum[r0:r1]
        sum_e = c.copy()
        sum_r = c.copy()
        w_e = np.ones_like(c)
        w_r = np.ones_like(c)
        for k in range(1, k_max + 1):
            d = k * ds
            valid = d <= reach
            if not valid.any():
                break
            d2 = d * d
            wr = np.exp(-d2 * inv2r) * valid
            we = np.exp(-d2 * inv2e) * valid if inv2e is not None else None
            ox = d * nx
            oy = d * ny
            for s in (1.0, -1.0):
                smp = _remap(src, xx + s * ox, yy + s * oy)
                if fg is None:
                    val, wr_s, we_s = smp, wr, we
                else:
                    val = smp[..., 0]
                    ok = smp[..., 1] > 0.5
                    wr_s = wr * ok
                    we_s = we * ok if we is not None else None
                sum_r += wr_s * val
                w_r += wr_s
                if we_s is not None:
                    sum_e += we_s * val
                    w_e += we_s
        return ((1.0 + p) * (sum_e / w_e) - p * (sum_r / w_r)).astype(np.float32)

    return _by_rows(strip, h)


def _lic_along(diff: np.ndarray, tx: np.ndarray, ty: np.ndarray, blur: float,
               fg: np.ndarray | None) -> np.ndarray:
    """Gaussian line integral convolution of `diff` following the tangent field."""
    sig_m = 4.0 * float(blur)
    if sig_m < 1e-3:
        return diff
    h, w = diff.shape
    reach = 2.0 * sig_m
    step = max(1.0, reach / _MAX_LIC_STEPS)
    n_steps = int(math.floor(reach / step + 1e-6))
    if n_steps < 1:
        return diff
    inv2m = 1.0 / (2.0 * sig_m * sig_m)
    weights = [np.float32(math.exp(-((i * step) ** 2) * inv2m)) for i in range(n_steps + 1)]
    # Tangents are sampled nearest-neighbour (they stay unit length and bilinear blending of
    # sign-ambiguous vectors would cancel); the convolved value is sampled bilinearly.
    tsrc = cv2.merge([tx, ty])
    vsrc = diff if fg is None else cv2.merge([diff, fg.astype(np.float32)])
    lo_x, hi_x, lo_y, hi_y = -0.5, w - 0.5, -0.5, h - 0.5
    step32 = np.float32(step)
    one, neg = np.float32(1.0), np.float32(-1.0)

    def strip(r0: int, r1: int) -> np.ndarray:
        xx, yy = _grid(r0, r1, w)
        acc = diff[r0:r1].copy()
        wsum = np.ones_like(acc)
        for sign in (one, neg):
            px = xx.copy()
            py = yy.copy()
            dx = tx[r0:r1] * sign
            dy = ty[r0:r1] * sign
            alive = np.ones(acc.shape, np.float32)  # 1 until the path leaves bounds / fg
            for i in range(1, n_steps + 1):
                px += step32 * dx
                py += step32 * dy
                smp = _remap(vsrc, px, py)
                inb = (px >= lo_x) & (px <= hi_x) & (py >= lo_y) & (py <= hi_y)
                if fg is not None:
                    inb &= smp[..., 1] > 0.5
                    val = smp[..., 0]
                else:
                    val = smp
                alive *= inb
                if not alive.any():
                    break
                wt = alive * weights[i]
                acc += wt * val
                wsum += wt
                t = cv2.remap(tsrc, px, py, cv2.INTER_NEAREST, borderMode=cv2.BORDER_REPLICATE)
                stx = t[..., 0]
                sty = t[..., 1]
                s = np.where(dx * stx + dy * sty < 0, neg, one)  # keep moving forward
                dx = stx * s
                dy = sty * s
        return (acc / wsum).astype(np.float32)

    return _by_rows(strip, h)


def fdog(lab_l: np.ndarray, tx: np.ndarray, ty: np.ndarray, blur: float, edge_contrast: float,
         fg: np.ndarray | None) -> np.ndarray:
    """XDoG response field, clipped to <= 1. Dark lines/areas have low values."""
    lum = np.ascontiguousarray(lab_l, dtype=np.float32)
    tx = np.ascontiguousarray(tx, dtype=np.float32)
    ty = np.ascontiguousarray(ty, dtype=np.float32)
    if fg is not None:
        fg = np.asarray(fg, bool)
    diff = _dog_across(lum, tx, ty, blur, float(edge_contrast), fg)
    field = _lic_along(diff, tx, ty, blur, fg)
    if fg is not None:
        field = np.where(fg, field, np.float32(1.0))
    return np.minimum(field, 1.0).astype(np.float32)


def classify(field: np.ndarray, threshold: float, fg: np.ndarray | None) -> np.ndarray:
    """0 = black (field <= threshold), 1 = white, 255 = removed background."""
    out = np.where(field <= threshold, np.uint8(0), np.uint8(1))
    if fg is not None:
        out[~np.asarray(fg, bool)] = 255
    return out
