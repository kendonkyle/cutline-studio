import time

import numpy as np

from cutfile.xdog import classify, edge_tangent_flow, fdog, lab_normalized


def run(img, blur=2.0, ec=5.0, threshold=0.35, fg=None):
    lab = lab_normalized(img)
    tx, ty = edge_tangent_flow(lab)
    field = fdog(lab[..., 0], tx, ty, blur, ec, fg)
    return field, classify(field, threshold, fg)


def test_lab_normalized_ranges():
    img = np.zeros((4, 4, 3), np.uint8)
    img[:2] = 255
    lab = lab_normalized(img)
    assert lab.dtype == np.float32 and lab.shape == (4, 4, 3)
    assert abs(lab[0, 0, 0] - 1.0) < 1e-3 and abs(lab[3, 3, 0]) < 1e-3
    assert abs(lab[0, 0, 1] - 0.5) < 1e-2 and abs(lab[0, 0, 2] - 0.5) < 1e-2


def test_flow_is_unit_and_follows_edge():
    img = np.full((100, 100, 3), 255, np.uint8)
    img[:, 50:] = 0  # vertical edge -> vertical tangent
    tx, ty = edge_tangent_flow(lab_normalized(img))
    assert np.allclose(np.hypot(tx, ty), 1.0, atol=1e-4)
    assert abs(ty[50, 50]) > 0.99

    img = np.full((100, 100, 3), 255, np.uint8)
    img[50:] = 0  # horizontal edge -> horizontal tangent
    tx, ty = edge_tangent_flow(lab_normalized(img))
    assert abs(tx[50, 50]) > 0.99


def test_dark_square_is_black():
    img = np.full((200, 200, 3), 255, np.uint8)
    img[70:130, 70:130] = 0
    _, classes = run(img)
    assert classes[100, 100] == 0
    assert classes[10, 10] == 1


def test_threshold_extremes():
    xx = np.linspace(90, 170, 200, dtype=np.float32)
    g = np.tile(xx, (150, 1)).astype(np.uint8)
    img = np.dstack([g, g, g])
    field, c0 = run(img, threshold=0.0)
    assert (c0 == 1).mean() > 0.95
    assert field.max() <= 1.0
    _, c1 = run(img, threshold=1.0)
    assert (c1 == 0).all()


def test_background_mask_is_255():
    img = np.full((200, 200, 3), 255, np.uint8)
    img[70:130, 70:130] = 0
    fg = np.ones((200, 200), bool)
    fg[:, :100] = False
    field, classes = run(img, fg=fg)
    assert (classes[:, :100] == 255).all()
    assert (classes[:, 100:] != 255).all()
    assert np.isfinite(field).all()


def test_blur_zero_runs():
    rng = np.random.default_rng(0)
    img = rng.integers(0, 255, (80, 120, 3)).astype(np.uint8)
    field, classes = run(img, blur=0.0)
    assert field.shape == (80, 120) and classes.shape == (80, 120)
    assert np.isfinite(field).all()


def test_edge_contrast_adds_dark_edge_pixels():
    # smooth background with a soft step from L~0.45 to L~0.75
    x = np.arange(300, dtype=np.float32)
    lum = 110 + 80 / (1 + np.exp(-(x - 150) / 4.0))
    g = np.tile(lum, (120, 1)).astype(np.uint8)
    img = np.dstack([g, g, g])
    _, c0 = run(img, ec=0.0)
    _, c50 = run(img, ec=50.0)
    assert (c50 == 0).sum() > (c0 == 0).sum()


def test_speed_1600px():
    rng = np.random.default_rng(1)
    img = rng.integers(0, 255, (1067, 1600, 3)).astype(np.uint8)
    lab = lab_normalized(img)
    tx, ty = edge_tangent_flow(lab)
    t0 = time.perf_counter()
    field = fdog(lab[..., 0], tx, ty, 6.0, 5.0, None)
    dt = time.perf_counter() - t0
    assert field.shape == (1067, 1600)
    assert dt < 2.0, dt
