import numpy as np

from pbn.segment import (clean_regions, finish, inscribed_radius, label_regions, quantize,
                         smooth_image, thin_pixels)


def flat(h, w, color):
    return np.full((h, w, 3), color, np.uint8)


def test_quantize_uses_exact_colours_when_few_and_is_deterministic():
    img = flat(40, 60, (250, 250, 250))
    img[:, 30:] = (20, 40, 200)
    img[10:20, 5:15] = (200, 30, 30)
    q = quantize(img, 8)
    assert q.shape == (40, 60) and q.dtype == np.uint8
    assert len(np.unique(q)) == 3
    assert len({q[0, 0], q[0, 59], q[15, 10]}) == 3
    noisy = (np.random.default_rng(3).integers(0, 255, (80, 80, 3))).astype(np.uint8)
    assert np.array_equal(quantize(noisy, 6), quantize(noisy, 6))
    assert len(np.unique(quantize(noisy, 6))) == 6


def test_smooth_image_zero_radius_is_identity():
    img = (np.random.default_rng(0).integers(0, 255, (30, 30, 3))).astype(np.uint8)
    assert smooth_image(img, 0) is img
    out = smooth_image(img, 4)
    assert out.shape == img.shape and out.dtype == np.uint8 and out.std() < img.std()


def test_label_regions_is_4_connected():
    q = np.array([[0, 1], [1, 0]], np.uint8)  # diagonal touches are separate regions
    lab, n = label_regions(q)
    assert n == 4 and len(np.unique(lab)) == 4 and lab.min() == 0


def test_small_speck_merges_into_surroundings():
    q = np.zeros((50, 50), np.uint8)
    q[20:23, 20:23] = 1  # 9 px
    out, unresolved = clean_regions(q, min_area_px=20, min_radius_px=0)
    assert (out == 0).all() and unresolved == 0


def test_narrow_strip_split_between_neighbours():
    q = np.zeros((60, 60), np.uint8)
    q[:, 31:] = 2
    q[:, 29:31] = 1  # 2 px wide strip between two wide areas
    out, unresolved = clean_regions(q, min_area_px=10, min_radius_px=3)
    assert not (out == 1).any() and unresolved == 0
    assert (out[:, :29] == 0).all() and (out[:, 31:] == 2).all()


def test_thin_protrusion_trimmed_wide_body_kept():
    q = np.zeros((80, 80), np.uint8)
    q[20:60, 10:40] = 1  # wide body
    q[38:40, 40:75] = 1  # 2 px whisker sticking out of it
    out, _ = clean_regions(q, min_area_px=10, min_radius_px=4)
    assert (out[25:55, 15:35] == 1).all()
    assert not (out[38:40, 50:75] == 1).any()


def test_thin_pixels_zero_radius_marks_nothing():
    lab = np.zeros((10, 10), np.int32)
    lab[:, 5:] = 1
    assert not thin_pixels(lab, 0).any()


def test_everything_too_small_keeps_the_largest_region():
    q = np.zeros((10, 10), np.uint8)
    q[:, 6:] = 1
    out, _ = clean_regions(q, min_area_px=10_000, min_radius_px=50)
    assert len(np.unique(out)) == 1 and out[0, 0] == 0


def test_inscribed_radius_measures_to_the_region_edge():
    lab = np.zeros((21, 42), np.int32)
    lab[:, 21:] = 1
    r = inscribed_radius(lab, 2)
    # two 21 x 21 squares: the middle pixel's centre is 10.5 px from every edge
    assert abs(r[0] - 10.5) < 0.6 and abs(r[1] - 10.5) < 0.6


def test_finish_palette_order_labels_and_coverage():
    img = flat(60, 90, (30, 30, 30))  # dark
    img[:, 45:] = (240, 240, 240)  # light
    img[20:40, 60:80] = (200, 40, 40)  # red island in the light half
    q = quantize(img, 3)
    seg = finish(img, q)
    assert seg.palette[0] == "#f0f0f0" and seg.palette[-1] == "#1e1e1e"  # lightest first
    assert abs(sum(seg.palette_area) - 1) < 1e-9
    assert sum(seg.palette_regions) == len(seg.region_color) == 3
    for r in range(3):
        x, y = seg.label_xy[r]
        assert seg.labels[int(y), int(x)] == r  # the label point lies inside its region
    island = seg.labels[30, 70]
    assert np.allclose(seg.label_xy[island], (70, 30), atol=1)  # centre of the 20x20 island
    assert 9 <= seg.label_r[island] <= 11
