"""Background removal from user marks: marker-seeded watershed refined by grabCut."""
from __future__ import annotations

import cv2
import numpy as np

MARK_BG = 0
MARK_FG = 1
MARK_NONE = 3
GRABCUT_MAX_PX = 800
GRABCUT_ITERS = 3


def decode_marks(rgba: np.ndarray) -> np.ndarray:
    """RGBA mark raster -> 0 background mark (a>0, r>=g), 1 foreground mark (a>0, g>r), 3 none."""
    rgba = np.asarray(rgba)
    r = rgba[..., 0].astype(np.int16)
    g = rgba[..., 1].astype(np.int16)
    a = rgba[..., 3] > 0
    out = np.full(rgba.shape[:2], MARK_NONE, np.uint8)
    out[a & (r >= g)] = MARK_BG
    out[a & (g > r)] = MARK_FG
    return out


def _shrink_marks(fg: np.ndarray, bg: np.ndarray, size: tuple[int, int]):
    """Downscale mark masks so that thin strokes survive (any coverage counts)."""
    sf = cv2.resize(fg.astype(np.float32), size, interpolation=cv2.INTER_AREA) > 0
    sb = cv2.resize(bg.astype(np.float32), size, interpolation=cv2.INTER_AREA) > 0
    both = sf & sb
    return sf & ~both, sb & ~both


def compute_mask(img: np.ndarray, marks: np.ndarray) -> np.ndarray | None:
    """Foreground (keep) mask, or None unless both foreground and background marks exist."""
    fg_mark = marks == MARK_FG
    bg_mark = marks == MARK_BG
    if not fg_mark.any() or not bg_mark.any():
        return None
    h, w = marks.shape
    bgr = cv2.cvtColor(np.ascontiguousarray(img, dtype=np.uint8), cv2.COLOR_RGB2BGR)

    # 1. watershed seeded by the marks; boundary pixels (-1) count as foreground
    markers = np.zeros((h, w), np.int32)
    markers[bg_mark] = 1
    markers[fg_mark] = 2
    cv2.watershed(bgr, markers)
    ws_fg = markers != 1

    # 2. grabCut on a copy with long side <= GRABCUT_MAX_PX
    scale = min(1.0, GRABCUT_MAX_PX / max(h, w))
    sw, sh = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
    if scale < 1.0:
        small = cv2.resize(bgr, (sw, sh), interpolation=cv2.INTER_AREA)
        ws_small = cv2.resize(ws_fg.astype(np.float32), (sw, sh),
                              interpolation=cv2.INTER_AREA) >= 0.5
        sfg, sbg = _shrink_marks(fg_mark, bg_mark, (sw, sh))
    else:
        small, ws_small, sfg, sbg = bgr, ws_fg, fg_mark, bg_mark
    gc = np.where(ws_small, cv2.GC_PR_FGD, cv2.GC_PR_BGD).astype(np.uint8)
    gc[sbg] = cv2.GC_BGD
    gc[sfg] = cv2.GC_FGD
    try:
        bgd = np.zeros((1, 65), np.float64)
        fgd = np.zeros((1, 65), np.float64)
        cv2.grabCut(small, gc, None, bgd, fgd, GRABCUT_ITERS, cv2.GC_INIT_WITH_MASK)
        prob = ((gc == cv2.GC_FGD) | (gc == cv2.GC_PR_FGD)).astype(np.float32)
        # 3. back to full size
        if scale < 1.0:
            prob = cv2.resize(prob, (w, h), interpolation=cv2.INTER_LINEAR)
        mask = prob > 0.5
    except cv2.error:
        mask = ws_fg  # 5. degenerate input: keep the watershed result

    # 4. tidy up, then the user's marks always win
    k = np.ones((3, 3), np.uint8)
    m = cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_OPEN, k)
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, k).astype(bool)
    m[fg_mark] = True
    m[bg_mark] = False
    return m


def _f(v: float) -> str:
    s = f"{v:.1f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def mask_outline_d(mask: np.ndarray | None) -> str:
    """SVG path (image px, pixel centres) of every boundary of the mask; "" if none."""
    if mask is None:
        return ""
    m = np.asarray(mask).astype(np.uint8)
    if not m.any():
        return ""
    contours, _ = cv2.findContours(m, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    parts: list[str] = []
    for c in contours:
        pts = c.reshape(-1, 2)
        if len(pts) == 0:
            continue
        seg = [f"M{_f(pts[0, 0] + 0.5)} {_f(pts[0, 1] + 0.5)}"]
        seg += [f"L{_f(x + 0.5)} {_f(y + 0.5)}" for x, y in pts[1:]]
        seg.append("Z")
        parts.append("".join(seg))
    return "".join(parts)
