import time

import cv2
import numpy as np
import pytest

from stencil.bridges import BridgeResult, add_bridges, find_islands

PPM = 10.0  # px per mm in these tests


def ring(size_mm=100, outer_mm=30, inner_mm=15, ppm=PPM):
    n = int(size_mm * ppm)
    yy, xx = np.mgrid[:n, :n]
    c = (n - 1) / 2
    r = np.hypot(yy - c, xx - c)
    return (r <= outer_mm * ppm) & (r > inner_mm * ppm)


def components(mask):
    n, _ = cv2.connectedComponents(mask.astype(np.uint8), connectivity=8)
    return n - 1


def test_find_islands_ring():
    labels, count = find_islands(ring(), pad_px=2)
    assert count == 1
    assert labels.shape == (1000, 1000)
    assert labels[500, 500] == 1  # centre of the O is the island
    assert labels[0, 0] == 0  # outside card is mainland


def test_ring_gets_bridged():
    paint = ring()
    res = add_bridges(paint, None, PPM, bridge_mm=2.0, bridges_per_island=1)
    assert isinstance(res, BridgeResult)
    assert res.islands_found == 1
    assert res.islands_bridged == 1
    assert find_islands(res.paint, pad_px=2)[1] == 0
    assert res.bridges.sum() > 0
    assert not (res.bridges & ~paint).any()  # bridges only remove paint
    assert not (res.paint & ~paint).any()  # never adds paint
    assert np.array_equal(res.paint, paint & ~res.bridges)


def test_bridge_prefers_hidden():
    paint = ring()
    hidden = np.zeros_like(paint)
    hidden[:, 500:] = True
    res = add_bridges(paint, hidden, PPM, bridge_mm=2.0, bridges_per_island=1)
    assert find_islands(res.paint, pad_px=2)[1] == 0
    total = res.bridges.sum()
    assert total > 0
    assert (res.bridges & hidden).sum() >= 0.9 * total
    assert res.visible_bridges.sum() < 0.1 * total
    assert np.array_equal(res.visible_bridges, res.bridges & ~hidden)


def test_hidden_none_all_visible():
    res = add_bridges(ring(), None, PPM, bridge_mm=2.0, bridges_per_island=1)
    assert np.array_equal(res.visible_bridges, res.bridges)


def test_two_bridges():
    res = add_bridges(ring(), None, PPM, bridge_mm=2.0, bridges_per_island=2)
    assert find_islands(res.paint, pad_px=2)[1] == 0
    assert components(res.bridges) >= 2


def test_bridge_width():
    res = add_bridges(ring(), None, PPM, bridge_mm=3.0, bridges_per_island=1)
    edt = cv2.distanceTransform(res.bridges.astype(np.uint8), cv2.DIST_L2, 5)
    width = edt.max() * 2
    assert 26 <= width <= 34, width


def test_bridges_edge_touching():
    paint = np.zeros((400, 600), bool)
    paint[100:300, 0:250] = True  # touches the left image edge
    paint[170:230, 60:140] = False  # card island inside the paint
    labels, count = find_islands(paint, pad_px=2)
    assert count == 1
    res = add_bridges(paint, None, PPM, bridge_mm=2.0, bridges_per_island=1)
    assert res.islands_found == 1 and res.islands_bridged == 1
    assert find_islands(res.paint, pad_px=2)[1] == 0
    assert not (res.bridges & ~paint).any()


def test_bridges_empty():
    paint = np.zeros((200, 300), bool)
    res = add_bridges(paint, None, PPM, bridge_mm=2.0, bridges_per_island=1)
    assert res.islands_found == 0 and res.islands_bridged == 0
    assert np.array_equal(res.paint, paint)
    assert not res.bridges.any() and not res.visible_bridges.any()
    assert find_islands(paint, pad_px=2)[1] == 0


def test_bridges_all_paint_no_islands():
    paint = np.ones((200, 300), bool)
    res = add_bridges(paint, None, PPM, bridge_mm=2.0, bridges_per_island=1)
    assert res.islands_found == 0
    assert np.array_equal(res.paint, paint)


def test_nested_islands():
    # O inside an O: two islands, the inner one only reachable through the outer card ring
    n = 1000
    yy, xx = np.mgrid[:n, :n]
    r = np.hypot(yy - 500, xx - 500)
    paint = ((r <= 450) & (r > 350)) | ((r <= 250) & (r > 150))
    assert find_islands(paint, pad_px=2)[1] == 2
    res = add_bridges(paint, None, PPM, bridge_mm=2.0, bridges_per_island=1)
    assert res.islands_found == 2 and res.islands_bridged == 2
    assert find_islands(res.paint, pad_px=2)[1] == 0
    assert not (res.bridges & ~paint).any()


def _random_rings(h, w, n, seed=0):
    rng = np.random.default_rng(seed)
    paint = np.zeros((h, w), np.uint8)
    for _ in range(n):
        cy, cx = rng.integers(40, h - 40), rng.integers(40, w - 40)
        ro = int(rng.integers(15, 60))
        ri = int(ro * rng.uniform(0.3, 0.7))
        cv2.circle(paint, (int(cx), int(cy)), ro, 1, -1)
        cv2.circle(paint, (int(cx), int(cy)), ri, 0, -1)
    return paint.astype(bool)


def test_many_islands_all_bridged():
    paint = _random_rings(1500, 1000, 30)
    hidden = np.zeros_like(paint)
    hidden[:, 500:] = True
    found = find_islands(paint, pad_px=2)[1]
    assert found >= 10
    res = add_bridges(paint, hidden, 6.0, bridge_mm=2.0, bridges_per_island=2)
    assert res.islands_found == found
    assert res.islands_bridged == found
    assert find_islands(res.paint, pad_px=2)[1] == 0
    assert not (res.bridges & ~paint).any()


@pytest.mark.parametrize("bpi", [1, 3])
def test_performance(bpi):
    paint = _random_rings(1500, 1000, 30, seed=1)
    hidden = np.zeros_like(paint)
    hidden[:750] = True
    add_bridges(paint, hidden, 6.0, 2.0, bpi)  # warm-up
    t = time.perf_counter()
    add_bridges(paint, hidden, 6.0, 2.0, bpi)
    assert time.perf_counter() - t < 0.4


def test_hide_bias_trades_length_for_hiding():
    # Ring whose hidden region is a thin wedge far from the shortest crossing: with a low
    # bias the bridge takes the short visible route; with a high bias it detours into hiding.
    paint = ring()
    h, w = paint.shape
    hidden = np.zeros_like(paint)
    hidden[: h // 2 - 100, :] = True  # only the top part of the ring is hidden
    short = add_bridges(paint, hidden, PPM, 2.0, 1, hide_bias=1)
    hiding = add_bridges(paint, hidden, PPM, 2.0, 1, hide_bias=50)
    assert short.islands_bridged == hiding.islands_bridged == 1
    assert hiding.visible_bridges.sum() <= short.visible_bridges.sum()
    assert short.bridges.sum() <= hiding.bridges.sum()
