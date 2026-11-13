import numpy as np
import cv2
from skimage.measure import perimeter, label
from skimage.morphology import skeletonize

from stencil.cleanup import (
    smooth_mask,
    remove_specks,
    widen_thin,
    remove_thin_walls,
    cleanup_mask,
)

PPM = 10


def test_widen_thin_line():
    m = np.zeros((400, 900), bool)
    m[100:105, 100:700] = True  # 0.5 mm wide, 60 mm long
    m[180:380, 680:880] = True  # 20 mm square
    sq_area = m[175:].sum()
    out = widen_thin(m, PPM, 1.5)
    assert out.dtype == bool and out.shape == m.shape
    assert not (m & ~out).any()  # only adds paint
    # line component: rows 0..170
    line = out[:170]
    edt = cv2.distanceTransform(line.astype(np.uint8), cv2.DIST_L2, 5)
    skel = skeletonize(line)
    # along the interior of the line (away from ends), medial-axis EDT >= 7
    cols = slice(150, 650)
    sk = skel[:, cols]
    assert sk.any()
    assert edt[:, cols][sk].min() >= 7
    sq_out = out[175:].sum()
    assert abs(sq_out - sq_area) / sq_area < 0.05


def test_remove_specks():
    m = np.zeros((500, 500), bool)
    m[50:60, 50:60] = True  # 1 mm² dot -> removed
    m[200:500, 200:500] = False
    m[150:450, 150:450] = True  # 30 mm square
    m[300:310, 300:310] = False  # 1 mm² card hole -> filled
    m[50:82, 300:332] = True  # ~10 mm² dot -> kept
    out = remove_specks(m, PPM, 3.0)
    assert not out[50:60, 50:60].any()
    assert out[300:310, 300:310].all()
    assert out[50:82, 300:332].all()
    assert out[150:450, 150:450].all()


def _two_squares(gap_px):
    m = np.zeros((400, 600), bool)
    m[100:300, 100:300] = True
    m[100:300, 300 + gap_px:500 + gap_px] = True
    return m


def test_remove_thin_walls():
    out = remove_thin_walls(_two_squares(10), PPM, 2.0)  # 1 mm gap
    assert label(out, connectivity=2).max() == 1
    out = remove_thin_walls(_two_squares(40), PPM, 2.0)  # 4 mm gap
    assert label(out, connectivity=2).max() == 2


def test_remove_thin_walls_border_card_kept():
    # wide card at the image border must not be cut away just because it touches the edge
    m = np.zeros((300, 300), bool)
    m[:, 30:] = True  # 3 mm card strip along left border
    out = remove_thin_walls(m, PPM, 2.0)
    assert not out[:, :25].any()


def test_smooth_reduces_jaggies():
    m = np.zeros((400, 400), bool)
    # staircase diagonal triangle with 6 px steps
    for i in range(0, 300, 6):
        m[50 + i:56 + i, 50:50 + i + 6] = True
    out = smooth_mask(m, PPM, 0.5)
    assert perimeter(out) < perimeter(m)
    assert abs(int(out.sum()) - int(m.sum())) / m.sum() < 0.05


def test_noop_zero_params():
    rng = np.random.default_rng(0)
    m = rng.random((100, 120)) > 0.5
    assert (smooth_mask(m, PPM, 0) == m).all()
    assert (remove_specks(m, PPM, 0) == m).all()
    assert (widen_thin(m, PPM, 0) == m).all()
    assert (remove_thin_walls(m, PPM, 0) == m).all()
    assert (cleanup_mask(m, PPM, 0, 0, 0, 0) == m).all()


def test_cleanup_empty():
    for fill in (False, True):
        m = np.full((200, 300), fill, bool)
        out = cleanup_mask(m, PPM, 0.5, 1.5, 2.0, 3.0)
        assert out.shape == m.shape and out.dtype == bool
        assert (out == m).all()
        for fn, v in ((smooth_mask, 0.5), (remove_specks, 3.0), (widen_thin, 1.5), (remove_thin_walls, 2.0)):
            o = fn(m, PPM, v)
            assert o.shape == m.shape and (o == m).all()
