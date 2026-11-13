"""Card-island detection and least-cost bridge routing.

Terminology: ``paint`` is True where the blade cuts a hole (paint goes through);
everything else is card. Card that is not connected to the outer sheet margin is an
*island* and would fall out, so it is tied to the main sheet with thin card *bridges*.
Bridges are routed through paint that a later (darker) layer covers (``hidden``) where
possible, so they don't show in the final art.

Card connectivity is 4-connectivity: two card pixels touching only at a corner are
not physically connected once cut.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import cv2
import numpy as np
from skimage.graph import MCP_Geometric

CARD_COST = 0.01
HIDDEN_COST = 1.0
VISIBLE_COST = 50.0
MAX_ITERS = 10
PAD_PX = 2  # card margin around the image (the sheet margin)
TARGET_CELLS = 150_000  # routing grid size; larger images are routed on a coarser grid
MIN_SEP_MM = 5.0  # minimum spacing between multiple bridges of one island

_CROSS = cv2.getStructuringElement(cv2.MORPH_CROSS, (3, 3))


@dataclass
class BridgeResult:
    paint: np.ndarray  # bool, paint mask after bridging (bridges removed)
    bridges: np.ndarray  # bool, pixels turned from paint into card
    visible_bridges: np.ndarray  # bool, bridges not covered by a later layer
    islands_found: int
    islands_bridged: int


def find_islands(paint: np.ndarray, pad_px: int) -> tuple[np.ndarray, int]:
    """Label card components not connected to the outer margin.

    The image is padded by ``pad_px`` of card (the sheet margin), so card touching the
    image border is connected. Returns (int32 labels same shape as paint, 0 = not an
    island, islands numbered 1..count; count).
    """
    paint = np.asarray(paint, dtype=bool)
    pad = max(1, int(pad_px))
    card = np.pad(~paint, pad, constant_values=True)
    n, lab = cv2.connectedComponents(card.astype(np.uint8), connectivity=4, ltype=cv2.CV_32S)
    main = lab[0, 0]
    lut = np.zeros(n, np.int32)
    others = [i for i in range(1, n) if i != main]
    if others:
        lut[others] = np.arange(1, len(others) + 1, dtype=np.int32)
    labels = lut[lab][pad:pad + paint.shape[0], pad:pad + paint.shape[1]]
    return labels, len(others)


def add_bridges(
    paint: np.ndarray,
    hidden: np.ndarray | None,
    px_per_mm: float,
    bridge_mm: float,
    bridges_per_island: int,
    hide_bias: float = VISIBLE_COST,
) -> BridgeResult:
    """``hide_bias`` = cost of routing through visible paint relative to hidden paint
    (1 = shortest bridges regardless of visibility; higher = longer detours to stay hidden)."""
    paint = np.asarray(paint, dtype=bool)
    h, w = paint.shape
    hidden = np.zeros_like(paint) if hidden is None else np.asarray(hidden, dtype=bool)
    bpi = max(1, int(bridges_per_island))
    thick = max(3, int(round(bridge_mm * px_per_mm)))

    # Route on a coarser grid for big images; draw bridges at full resolution.
    f = max(1, int(round(math.sqrt(h * w / TARGET_CELLS))))
    pad = max(PAD_PX, f)
    hp = h + 2 * pad
    wp = w + 2 * pad
    hp += (-hp) % f
    wp += (-wp) % f
    p = np.zeros((hp, wp), bool)
    p[pad:pad + h, pad:pad + w] = paint
    hid = np.zeros((hp, wp), bool)
    hid[pad:pad + h, pad:pad + w] = hidden

    found: int | None = None
    remaining = 0
    for it in range(MAX_ITERS + 1):
        n, lab, stats, _ = cv2.connectedComponentsWithStats(
            (~p).astype(np.uint8), connectivity=4, ltype=cv2.CV_32S
        )
        main = int(lab[0, 0])
        remaining = n - 2  # minus paint background (0) and the mainland
        if found is None:
            found = remaining
        if remaining <= 0 or it == MAX_ITERS:
            break
        _bridge_iteration(p, hid, lab, main, stats[:, cv2.CC_STAT_AREA], f, thick, px_per_mm, bpi,
                          max(1.0, float(hide_bias)) * HIDDEN_COST)

    out = p[pad:pad + h, pad:pad + w].copy()
    bridges = paint & ~out
    return BridgeResult(
        paint=out,
        bridges=bridges,
        visible_bridges=bridges & ~hidden,
        islands_found=int(found or 0),
        islands_bridged=int((found or 0) - max(remaining, 0)),
    )


def _down(mask: np.ndarray, f: int) -> np.ndarray:
    m = mask.astype(np.float32)
    if f == 1:
        return m
    return cv2.resize(m, (mask.shape[1] // f, mask.shape[0] // f), interpolation=cv2.INTER_AREA)


def _bridge_iteration(p, hid, lab, main, areas, f, thick, px_per_mm, bpi, visible_cost):
    """Route and draw bridges for every current island in one pass (modifies ``p``)."""
    card = ~p
    mainland = lab == main

    # Cost grid (coarse). Paint cost rises with the fraction of visible paint within a
    # bridge-width window, so bridges stay well inside hidden areas.
    pf = _down(p, f)
    vis = _down(p & ~hid, f)
    k = max(1, int(round(thick / f)))
    if k > 1:
        vis = cv2.blur(vis, (k, k))
    cost = CARD_COST * (1.0 - pf) + pf * (HIDDEN_COST + (visible_cost - HIDDEN_COST) * vis)
    main_cells = _down(mainland, f) >= 0.5
    cost[main_cells] = CARD_COST
    coast = main_cells & (cv2.dilate((~main_cells).astype(np.uint8), _CROSS) > 0)
    starts = np.argwhere(coast)
    if len(starts) == 0:
        return
    mcp = MCP_Geometric(cost.astype(np.float64), fully_connected=True)
    cum, _ = mcp.find_costs(starts)

    # Island boundary pixels (island card 4-adjacent to paint), grouped by label.
    edge = card & ~mainland & (cv2.dilate(p.astype(np.uint8), _CROSS) > 0)
    ys, xs = np.nonzero(edge)
    if len(ys) == 0:
        return
    ls = lab[ys, xs]
    order = np.argsort(ls, kind="stable")
    ys, xs, ls = ys[order], xs[order], ls[order]
    ids, first = np.unique(ls, return_index=True)
    groups = np.split(np.arange(len(ls)), first[1:])
    cc_all = cum[ys // f, xs // f]

    islands = []
    for lbl, g in zip(ids, groups):
        cc = cc_all[g]
        islands.append((float(cc.min()), int(lbl), g, cc))
    # Farthest (innermost) first, so paths through outer islands credit them too.
    islands.sort(key=lambda t: -t[0])

    credit = np.zeros(lab.max() + 1, np.int32)
    canvas = np.zeros(p.shape, np.uint8)
    min_sep_base = MIN_SEP_MM * px_per_mm
    for _, lbl, g, cc in islands:
        need = bpi - credit[lbl]
        if need <= 0:
            continue
        by, bx = ys[g], xs[g]
        sorted_idx = np.argsort(cc, kind="stable")
        sep = max(min_sep_base, math.sqrt(areas[lbl] / math.pi))
        chosen: list[int] = []
        for b in range(need):
            if not chosen:
                pick = int(sorted_idx[0])
            else:
                cy = by[sorted_idx].astype(np.float64)
                cx = bx[sorted_idx].astype(np.float64)
                dmin = np.full(len(sorted_idx), np.inf)
                for c in chosen:
                    dmin = np.minimum(dmin, np.hypot(cy - by[c], cx - bx[c]))
                ok = np.nonzero(dmin >= sep)[0]
                if len(ok) == 0:
                    break
                pick = int(sorted_idx[ok[0]])
            chosen.append(pick)
            pts = _route(mcp, mainland, by[pick], bx[pick], f)
            cv2.polylines(canvas, [pts.reshape(-1, 1, 2)], False, 1, thickness=thick, lineType=cv2.LINE_8)
            for other in _islands_on_path(lab, pts, main, lbl):
                credit[other] += 1
        credit[lbl] += len(chosen)

    p &= canvas == 0


def _route(mcp, mainland, ey, ex, f) -> np.ndarray:
    """Full-res polyline (int32 Nx2, x/y) from a mainland pixel to island pixel (ey, ex)."""
    cells = np.asarray(mcp.traceback((int(ey) // f, int(ex) // f)), dtype=np.int64)
    centers = cells * f + (f - 1) / 2.0  # (row, col)
    sy, sx = cells[0]
    block = mainland[sy * f:(sy + 1) * f, sx * f:(sx + 1) * f]
    bpts = np.argwhere(block)
    c0 = centers[0]
    if len(bpts):
        j = int(np.argmin(np.hypot(bpts[:, 0] + sy * f - c0[0], bpts[:, 1] + sx * f - c0[1])))
        start = (bpts[j, 0] + sy * f, bpts[j, 1] + sx * f)
    else:
        start = (int(round(c0[0])), int(round(c0[1])))
    rc = np.vstack([[start], centers, [(ey, ex)]])
    xy = np.round(rc[:, ::-1]).astype(np.int32)
    if f > 1 and len(xy) > 2:
        xy = cv2.approxPolyDP(xy.reshape(-1, 1, 2), 0.75 * f, False).reshape(-1, 2)
    return xy


def _islands_on_path(lab, pts, main, own) -> set[int]:
    """Island labels touched by the centre line of a polyline."""
    found: set[int] = set()
    for (x0, y0), (x1, y1) in zip(pts[:-1], pts[1:]):
        n = int(max(abs(x1 - x0), abs(y1 - y0))) + 1
        xs = np.linspace(x0, x1, n).round().astype(np.int64)
        ys = np.linspace(y0, y1, n).round().astype(np.int64)
        found.update(int(v) for v in np.unique(lab[ys, xs]))
    found.discard(0)
    found.discard(main)
    found.discard(own)
    return found
