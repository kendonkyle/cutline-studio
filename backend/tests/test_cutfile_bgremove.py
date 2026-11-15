import cv2
import numpy as np

from cutfile.bgremove import compute_mask, decode_marks, mask_outline_d

N = 300


def disc_scene(seed=0):
    rng = np.random.default_rng(seed)
    img = np.full((N, N, 3), 128, np.float32) + rng.normal(0, 12, (N, N, 3))
    truth = np.zeros((N, N), np.uint8)
    cv2.circle(truth, (150, 150), 80, 1, -1)
    truth = truth.astype(bool)
    red = np.array([200, 40, 40], np.float32) + rng.normal(0, 12, (N, N, 3))
    img[truth] = red[truth]
    return np.clip(img, 0, 255).astype(np.uint8), truth


def stroke_marks():
    marks = np.full((N, N), 3, np.uint8)
    cv2.line(marks, (130, 150), (170, 150), 1, 5)  # fg stroke inside the disc
    cv2.line(marks, (10, 10), (40, 10), 0, 5)  # bg stroke near a corner
    return marks


def test_disc_segmented():
    img, truth = disc_scene()
    mask = compute_mask(img, stroke_marks())
    assert mask is not None and mask.dtype == bool and mask.shape == truth.shape
    iou = (mask & truth).sum() / (mask | truth).sum()
    assert iou > 0.9, iou


def test_marks_honoured():
    img, _ = disc_scene(1)
    marks = stroke_marks()
    # a fg mark outside the disc and a bg mark inside it must still win
    cv2.circle(marks, (270, 270), 4, 1, -1)
    cv2.circle(marks, (150, 110), 4, 0, -1)
    mask = compute_mask(img, marks)
    assert mask[marks == 1].all()
    assert not mask[marks == 0].any()


def test_missing_kind_returns_none():
    img, _ = disc_scene()
    only_fg = np.full((N, N), 3, np.uint8)
    only_fg[150, 140:160] = 1
    only_bg = np.full((N, N), 3, np.uint8)
    only_bg[10, 10:40] = 0
    assert compute_mask(img, only_fg) is None
    assert compute_mask(img, only_bg) is None
    assert compute_mask(img, np.full((N, N), 3, np.uint8)) is None


def test_decode_marks():
    rgba = np.zeros((1, 3, 4), np.uint8)
    rgba[0, 0] = (255, 0, 0, 255)
    rgba[0, 1] = (0, 255, 0, 255)
    rgba[0, 2] = (0, 255, 0, 0)
    assert decode_marks(rgba).tolist() == [[0, 1, 3]]


def test_outline():
    img, truth = disc_scene()
    d = mask_outline_d(truth)
    assert d.startswith("M") and "Z" in d
    assert mask_outline_d(None) == ""
    assert mask_outline_d(np.zeros((10, 10), bool)) == ""


def test_large_image_downscaled_grabcut():
    img, truth = disc_scene()
    big = cv2.resize(img, (1200, 1200), interpolation=cv2.INTER_NEAREST)
    big_truth = cv2.resize(truth.astype(np.uint8), (1200, 1200),
                           interpolation=cv2.INTER_NEAREST).astype(bool)
    marks = cv2.resize(stroke_marks(), (1200, 1200), interpolation=cv2.INTER_NEAREST)
    mask = compute_mask(big, marks)
    iou = (mask & big_truth).sum() / (mask | big_truth).sum()
    assert iou > 0.9, iou
