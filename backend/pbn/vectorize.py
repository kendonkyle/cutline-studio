"""Region map -> SVG paths with shared borders (pixel units, y down).

Borders run along pixel edges ("cracks"). Corners where three or more regions meet (and the
four image corners) are nodes; the cracks between two nodes form a chain, the border between
exactly two regions. Every chain is smoothed once, with its end nodes fixed, and then:

  - the outline path draws every chain once (single lines, including the image frame);
  - each region's fill path is assembled from its chains, oriented so the region is always
    on the chain's left. Neighbouring regions therefore share identical edges (no gaps or
    overlaps) and, with consistent orientation, `fill-rule="nonzero"` fills holes correctly.
"""
from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np

# Direction bit flags for the cracks around a corner.
_R, _D, _L, _U = 1, 2, 4, 8
_POPCOUNT = np.array([bin(i).count("1") for i in range(16)], np.uint8)
SIMPLIFY_PX = 0.3  # max deviation when dropping points from a smoothed chain


@dataclass
class Chain:
    xy: np.ndarray  # (m, 2) float points, first and last at nodes (equal if closed)
    left: int  # region on the left of the walk direction (-1 = outside the image)
    right: int
    start: int  # corner id of the first node (-1 for a closed loop without nodes)
    end: int


@dataclass
class Vectors:
    region_d: list[str]  # per region id: filled path
    outline_d: str  # every border once, including the frame


def _opp(d: int) -> int:
    return ((d << 2) | (d >> 2)) & 15


def trace_chains(labels: np.ndarray) -> list[Chain]:
    """Split all region borders into chains of corner points (corner (i, j) is at x=j, y=i)."""
    h, w = labels.shape
    w1 = w + 1
    p = np.full((h + 2, w + 2), -1, np.int64)
    p[1:-1, 1:-1] = labels
    hc = p[:-1, 1:-1] != p[1:, 1:-1]  # (h+1, w): crack (i, j) -> (i, j+1)
    vc = p[1:-1, :-1] != p[1:-1, 1:]  # (h, w+1): crack (i, j) -> (i+1, j)
    m = np.zeros((h + 1, w1), np.uint8)
    m[:, :w] |= hc.astype(np.uint8) * _R
    m[:, 1:] |= hc.astype(np.uint8) * _L
    m[:h, :] |= vc.astype(np.uint8) * _D
    m[1:, :] |= vc.astype(np.uint8) * _U
    node = _POPCOUNT[m] >= 3
    node[0, 0] = node[0, w] = node[h, 0] = node[h, w] = True  # keep the frame's corners sharp

    mb = m.ravel().tobytes()
    nb = node.ravel().tobytes()
    seen_r = bytearray((h + 1) * w1)  # crack going right from corner c
    seen_d = bytearray((h + 1) * w1)  # crack going down from corner c
    pflat = p.ravel()
    pw = w + 2
    raw: list[tuple[list[int], int, bool]] = []

    def walk(c0: int, d: int, closed: bool) -> None:
        pts = [c0]
        c = c0
        d0 = d
        while True:
            if d == _R:
                seen_r[c] = 1
                c += 1
            elif d == _D:
                seen_d[c] = 1
                c += w1
            elif d == _L:
                c -= 1
                seen_r[c] = 1
            else:
                c -= w1
                seen_d[c] = 1
            pts.append(c)
            if nb[c] or c == c0:
                break
            d = mb[c] & ~_opp(d)  # degree-2 corner: the one other crack
        raw.append((pts, d0, closed))

    for c0 in np.flatnonzero(node.ravel() & (m.ravel() != 0)).tolist():
        bits = mb[c0]
        for d in (_R, _D, _L, _U):
            if not bits & d:
                continue
            if d == _R and seen_r[c0] or d == _D and seen_d[c0] \
                    or d == _L and seen_r[c0 - 1] or d == _U and seen_d[c0 - w1]:
                continue
            walk(c0, d, False)
    # Whatever is left are loops through degree-2 corners only (an island inside a single
    # neighbour). Every loop has a rightward crack, so scanning those finds them all.
    right_cracks = np.zeros((h + 1, w1), bool)
    right_cracks[:, :w] = hc
    for c0 in np.flatnonzero(right_cracks.ravel()).tolist():
        if not seen_r[c0]:
            walk(c0, _R, True)

    chains: list[Chain] = []
    for pts, d0, closed in raw:
        i, j = divmod(pts[0], w1)
        # labels either side of the first crack, via the padded map p[i+1, j+1] = pixel (i, j)
        if d0 == _R:
            left, right = pflat[i * pw + j + 1], pflat[(i + 1) * pw + j + 1]
        elif d0 == _D:
            left, right = pflat[(i + 1) * pw + j + 1], pflat[(i + 1) * pw + j]
        elif d0 == _L:
            left, right = pflat[(i + 1) * pw + j], pflat[i * pw + j]
        else:
            left, right = pflat[i * pw + j], pflat[i * pw + j + 1]
        arr = np.asarray(pts, np.int64)
        xy = np.stack([arr % w1, arr // w1], 1).astype(np.float64)
        chains.append(Chain(xy=xy, left=int(left), right=int(right),
                            start=-1 if closed else pts[0], end=-1 if closed else pts[-1]))
    return chains


def smooth_points(xy: np.ndarray, closed: bool, passes: int) -> np.ndarray:
    """Smooth a staircase chain. passes 0 = exact pixel edges (only collinear points dropped);
    1 = cut every stair at crack midpoints; each further pass is a [1, 2, 1] average.
    End points of open chains (nodes shared with other chains) never move."""
    if passes <= 0:
        q = xy
        eps = 0.01
    elif closed:
        ring = xy[:-1]
        q = (ring + np.roll(ring, -1, 0)) / 2
        for _ in range(passes - 1):
            q = (np.roll(q, 1, 0) + 2 * q + np.roll(q, -1, 0)) / 4
        q = np.vstack([q, q[:1]])
        eps = SIMPLIFY_PX
    else:
        q = np.vstack([xy[:1], (xy[:-1] + xy[1:]) / 2, xy[-1:]])
        for _ in range(passes - 1):
            q[1:-1] = (q[:-2] + 2 * q[1:-1] + q[2:]) / 4
        eps = SIMPLIFY_PX
    if len(q) <= 3:
        return q
    if closed:
        ring = cv2.approxPolyDP(q[:-1].astype(np.float32).reshape(-1, 1, 2), eps, True).reshape(-1, 2)
        return np.vstack([ring, ring[:1]]).astype(np.float64)
    if np.array_equal(q[0], q[-1]):
        # a loop leaving and re-entering the same node: the open-curve simplifier measures
        # against the (zero-length) first-last chord and would drop every point, so split it
        far = int(np.argmax(((q - q[0]) ** 2).sum(1)))
        return np.vstack([_simplify_open(q[:far + 1], eps), _simplify_open(q[far:], eps)[1:]])
    return _simplify_open(q, eps)


def _simplify_open(q: np.ndarray, eps: float) -> np.ndarray:
    if len(q) <= 2:
        return q
    out = cv2.approxPolyDP(q.astype(np.float32).reshape(-1, 1, 2), eps, False).reshape(-1, 2)
    out = out.astype(np.float64)
    out[0], out[-1] = q[0], q[-1]  # exact node positions (float32 round-off would open joints)
    return out


def _tokens(xy: np.ndarray) -> list[str]:
    r = np.round(xy, 1)
    return [f"{x:g} {y:g}" for x, y in r.tolist()]


def vectorize(labels: np.ndarray, n_regions: int, smoothing: int) -> Vectors:
    chains = trace_chains(labels)
    toks = [_tokens(smooth_points(c.xy, c.start < 0, smoothing)) for c in chains]

    outline = []
    for c, t in zip(chains, toks):
        outline.append("M" + " ".join(t) + ("Z" if c.start < 0 else ""))

    # Oriented chain uses per region: (chain index, forward?) with the region on the left.
    uses: list[list[tuple[int, bool]]] = [[] for _ in range(n_regions)]
    for k, c in enumerate(chains):
        if c.left >= 0:
            uses[c.left].append((k, True))
        if c.right >= 0:
            uses[c.right].append((k, False))

    region_d: list[str] = []
    for r in range(n_regions):
        rings: list[str] = []
        by_start: dict[int, list[tuple[int, bool]]] = {}
        for k, fwd in uses[r]:
            c = chains[k]
            if c.start < 0:
                t = toks[k] if fwd else toks[k][::-1]
                rings.append("M" + " ".join(t) + "Z")
                continue
            by_start.setdefault(c.start if fwd else c.end, []).append((k, fwd))
        # Every node has as many of this region's chains leaving as arriving, so following
        # chain ends always closes rings. Which leaving chain we take where the region touches
        # itself at a node does not matter for a nonzero fill.
        for start in list(by_start):
            while by_start.get(start):
                k, fwd = by_start[start].pop()
                t = toks[k] if fwd else toks[k][::-1]
                parts = [" ".join(t)]
                at = chains[k].end if fwd else chains[k].start
                while at != start:
                    k, fwd = by_start[at].pop()
                    t = toks[k] if fwd else toks[k][::-1]
                    parts.append(" ".join(t[1:]))
                    at = chains[k].end if fwd else chains[k].start
                rings.append("M" + " ".join(parts) + "Z")
        region_d.append("".join(rings))
    return Vectors(region_d=region_d, outline_d="".join(outline))
