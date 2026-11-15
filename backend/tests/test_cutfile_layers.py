import numpy as np

from cutfile.layers import compose_raster, layer_masks, trace_layers
from cutfile.store import Layer

PINK = (241, 177, 193)
WHITE = (255, 255, 255)
BLACK = (0, 0, 0)
RED = (255, 0, 0)
DEFAULT = [Layer(color=list(PINK)), Layer(color=list(WHITE)), Layer(color=list(BLACK))]


def three_colour_classes():
    c = np.ones((30, 30), np.uint8)  # white
    c[:, :10] = 255  # background
    c[:, 20:] = 0  # black
    return c


def test_compose_raster_palette():
    r = compose_raster(three_colour_classes(), PINK, None)
    assert r.dtype == np.uint8 and r.shape == (30, 30, 3)
    assert tuple(r[0, 0]) == PINK and tuple(r[0, 15]) == WHITE and tuple(r[0, 25]) == BLACK


def test_stacked_includes_above():
    r = compose_raster(three_colour_classes(), PINK, None)
    pink, white, black = layer_masks(r, DEFAULT)
    assert pink.all()  # bottom layer extends under everything above it
    assert white[:, 10:].all() and not white[:, :10].any()
    assert black[:, 20:].all() and not black[:, :20].any()


def test_inlay_only_own_color():
    r = compose_raster(three_colour_classes(), PINK, None)
    layers = [Layer(color=list(PINK), stacked=False), Layer(color=list(WHITE), stacked=False),
              Layer(color=list(BLACK))]
    pink, white, black = layer_masks(r, layers)
    assert pink[:, :10].all() and not pink[:, 10:].any()
    assert white[:, 10:20].all() and not white[:, :10].any() and not white[:, 20:].any()
    assert black[:, 20:].all()


def test_touchup_overrides_and_new_color():
    t = np.zeros((30, 30, 4), np.uint8)
    t[5:8, 12:15] = (*RED, 255)
    t[20, 20] = (*RED, 254)  # not opaque -> ignored
    r = compose_raster(three_colour_classes(), PINK, t)
    assert tuple(r[6, 13]) == RED and tuple(r[20, 20]) == BLACK
    layers = DEFAULT[:2] + [Layer(color=list(RED)), DEFAULT[2]]
    masks = layer_masks(r, layers)
    assert masks[2].sum() == 9 + (30 * 10)  # red itself + black above (stacked)
    assert masks[2][6, 13]
    assert masks[1][6, 13]  # white is stacked, includes red above
    assert not masks[3][6, 13]


def test_trace_turdsize_drops_speck():
    m = np.zeros((80, 80), bool)
    m[5:8, 5:8] = True  # 9 px speck
    m[30:70, 30:70] = True
    (d20,) = trace_layers([m], 20)
    (d0,) = trace_layers([m], 0)
    assert d20.count("M") == 1
    assert d0.count("M") == 2
    # coordinates are image px
    nums = [float(v) for v in __import__("re").findall(r"-?\d+\.?\d*", d20)]
    assert max(nums) <= 80 and min(nums) >= 0
    assert trace_layers([np.zeros((5, 5), bool)], 5) == [""]
