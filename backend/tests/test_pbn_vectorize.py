import re

import numpy as np
import pytest

from pbn.segment import clean_regions, finish, label_regions, quantize, smooth_image
from pbn.vectorize import smooth_points, trace_chains, vectorize

from test_pipeline import busy_photo


def rings(d):
    return [np.array(s.split(), float).reshape(-1, 2) for s in re.findall(r"M([^MZ]*)Z", d)]


def signed_area(v):
    x, y = v[:, 0], v[:, 1]
    return 0.5 * (np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)))


def region_areas(vec):
    return np.array([sum(signed_area(v) for v in rings(d)) for d in vec.region_d])


def tricky_labels():
    """Holes, islands, a diagonal (checkerboard) touch, and a region touching itself at a node."""
    lab = np.zeros((40, 50), np.int32)
    lab[5:30, 5:30] = 1
    lab[10:20, 10:20] = 2  # island inside 1 (loop with no node)
    lab[12:15, 12:15] = 0  # hole in the island: region 0 appears again (separate id below)
    lab[30:38, 30:45] = 3
    lab[22:30, 30:38] = 4  # touches 1 and 3 diagonally around (30, 30)
    lab[0:5, 40:50] = 5  # corner region on the frame
    # U-shape of 6 whose arms meet at a single corner: its border loops back to one node
    lab[32:40, 2:12] = 6
    lab[34:38, 4:10] = 7
    lab[38:40, 6:8] = 7
    lab, _ = label_regions(lab)
    return lab


@pytest.mark.parametrize("labels_fn", [tricky_labels, lambda: _real_labels()])
def test_exact_regions_and_consistent_orientation(labels_fn):
    lab = labels_fn()
    n = int(lab.max()) + 1
    vec = vectorize(lab, n, 0)
    areas = region_areas(vec)
    pix = np.bincount(lab.ravel(), minlength=n)
    sign = np.sign(areas[0])
    assert sign != 0
    # every region is closed, complete and wound the same way (so nonzero fill keeps holes)
    assert np.allclose(areas * sign, pix)


def _real_labels():
    img = busy_photo(400, 300)
    q = quantize(smooth_image(img, 3), 12)
    q, _ = clean_regions(q, 40, 2)
    return finish(img, q).labels


def test_outline_draws_every_border_once():
    lab = tricky_labels()
    h, w = lab.shape
    vec = vectorize(lab, int(lab.max()) + 1, 0)
    length = 0.0
    for sub in re.findall(r"M([^M]*)", vec.outline_d):
        v = np.array(sub.rstrip("Z").split(), float).reshape(-1, 2)
        if sub.endswith("Z"):
            v = np.vstack([v, v[:1]])
        length += np.abs(np.diff(v, axis=0)).sum()
    inner = (lab[:, 1:] != lab[:, :-1]).sum() + (lab[1:, :] != lab[:-1, :]).sum()
    assert length == inner + 2 * (h + w)


def test_chains_join_at_shared_nodes_and_sides_are_right():
    lab = np.zeros((4, 6), np.int32)
    lab[:, 3:] = 1
    chains = trace_chains(lab)
    inner = [c for c in chains if c.left >= 0 and c.right >= 0]
    assert len(inner) == 1
    c = inner[0]
    assert {c.left, c.right} == {0, 1}
    xs = set(c.xy[:, 0].tolist())
    assert xs == {3.0}  # the vertical border at x = 3
    # walking down (y increasing) region 1 (x > 3) is on the left in y-down coordinates
    going_down = c.xy[-1, 1] > c.xy[0, 1]
    assert (c.left == 1) == going_down


def test_smoothing_keeps_nodes_and_stays_close():
    stair = np.array([[0, 0], [1, 0], [1, 1], [2, 1], [2, 2], [3, 2], [3, 3]], float)
    out = smooth_points(stair, False, 3)
    assert np.array_equal(out[0], stair[0]) and np.array_equal(out[-1], stair[-1])
    # the staircase becomes (close to) its diagonal
    assert np.abs(out[:, 0] - out[:, 1]).max() < 0.6
    loop = np.array([[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]], float)
    assert np.array_equal(smooth_points(loop, False, 2)[[0, -1]], loop[[0, -1]])


def test_smoothed_regions_stay_close_to_their_pixels():
    lab = _real_labels()
    n = int(lab.max()) + 1
    pix = np.bincount(lab.ravel(), minlength=n)
    areas = np.abs(region_areas(vectorize(lab, n, 3)))
    assert (np.abs(areas - pix) / pix).max() < 0.15
