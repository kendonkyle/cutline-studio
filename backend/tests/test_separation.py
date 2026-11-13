import io

import numpy as np
import pytest
from PIL import Image

from stencil.separation import Separation, layer_masks, load_image, resize_max, separate


def _png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _gradient(w: int = 400, h: int = 100) -> np.ndarray:
    row = np.linspace(0, 255, w).round().astype(np.uint8)
    grey = np.tile(row, (h, 1))
    return np.dstack([grey, grey, grey])


def _fractions(classes: np.ndarray, n: int) -> np.ndarray:
    return np.bincount(classes.ravel(), minlength=n) / classes.size


def test_load_image_variants():
    # RGBA with transparent right half (black underneath) -> white
    rgba = np.zeros((50, 80, 4), np.uint8)
    rgba[:, :40] = (10, 20, 30, 255)
    out = load_image(_png(Image.fromarray(rgba, "RGBA")))
    assert out.shape == (50, 80, 3) and out.dtype == np.uint8
    assert (out[:, 40:] == 255).all()
    assert (out[:, :40] == (10, 20, 30)).all()

    # greyscale
    grey = Image.fromarray(np.full((30, 20), 77, np.uint8), "L")
    out = load_image(_png(grey))
    assert out.shape == (30, 20, 3) and (out == 77).all()

    # 16-bit greyscale
    g16 = np.zeros((10, 10), np.uint16)
    g16[:, 5:] = 65535
    g16[:, :5] = 32896  # ~128 in 8-bit
    out = load_image(_png(Image.fromarray(g16)))
    assert out.dtype == np.uint8 and out.shape == (10, 10, 3)
    assert (out[:, 5:] == 255).all()
    assert (np.abs(out[:, :5].astype(int) - 128) <= 1).all()

    # JPEG with EXIF orientation 6 (rotate 90) -> transposed shape
    jpg = Image.fromarray(np.full((100, 200, 3), 128, np.uint8), "RGB")
    exif = Image.Exif()
    exif[0x0112] = 6
    buf = io.BytesIO()
    jpg.save(buf, format="JPEG", exif=exif)
    out = load_image(buf.getvalue())
    assert out.shape == (200, 100, 3)

    with pytest.raises(ValueError, match="unsupported image"):
        load_image(b"nope")


def test_photo_gradient_equal_area():
    sep = separate(_gradient(), "photo", 4, None, 0)
    assert isinstance(sep, Separation)
    assert sep.classes.dtype == np.uint8 and sep.classes.shape == (100, 400)
    assert np.allclose(_fractions(sep.classes, 4), 0.25, atol=0.03)
    assert (sep.classes[:, 0] == 3).all()
    assert (sep.classes[:, -1] == 0).all()
    assert len(sep.tone_cuts) == 3
    assert all(b > a for a, b in zip(sep.tone_cuts, sep.tone_cuts[1:]))
    assert len(sep.colors) == 4
    assert all(c.startswith("#") and len(c) == 7 for c in sep.colors)


def test_photo_custom_cuts():
    sep = separate(_gradient(), "photo", 4, [0.25, 0.5, 0.75], 0)
    assert sep.tone_cuts == [0.25, 0.5, 0.75]
    assert np.allclose(_fractions(sep.classes, 4), 0.25, atol=0.03)

    # wrong length -> fall back to auto cuts
    sep = separate(_gradient(), "photo", 4, [0.5], 0)
    assert len(sep.tone_cuts) == 3


def test_layer_masks_cumulative():
    sep = separate(_gradient(), "photo", 4, None, 1.0)
    masks = layer_masks(sep.classes, 4)
    assert len(masks) == 4
    assert all(m.dtype == bool for m in masks)
    assert masks[0].all()
    for k in range(3):
        assert not (masks[k + 1] & ~masks[k]).any()


def test_graphic_three_colours():
    img = np.zeros((60, 90, 3), np.uint8)
    img[:, :30] = (255, 255, 255)
    img[:, 30:60] = (220, 20, 20)
    img[:, 60:] = (10, 20, 80)
    sep = separate(img, "graphic", 3, None, 0)
    assert sep.tone_cuts == []
    assert set(np.unique(sep.classes)) == {0, 1, 2}
    assert (sep.classes[:, :30] == 0).all()
    assert (sep.classes[:, 30:60] == 1).all()
    assert (sep.classes[:, 60:] == 2).all()
    assert sep.colors[0] == "#ffffff"


@pytest.mark.parametrize("mode", ["photo", "graphic"])
def test_separate_uniform(mode):
    img = np.full((40, 50, 3), 128, np.uint8)
    sep = separate(img, mode, 4, None, 1.0)
    assert sep.classes.shape == (40, 50)
    assert sep.classes.max() <= 3
    assert len(sep.colors) == 4
    if mode == "photo":
        assert len(sep.tone_cuts) == 3
        assert all(0 <= c <= 1 for c in sep.tone_cuts)


def test_resize_max():
    big = np.zeros((1000, 3000, 3), np.uint8)
    assert resize_max(big, 1500).shape == (500, 1500, 3)
    small = np.zeros((600, 800, 3), np.uint8)
    out = resize_max(small, 1500)
    assert out.shape == (600, 800, 3)


def _white_plus_gradient(h: int = 600, w: int = 800) -> np.ndarray:
    """60% pure white rows + 40% horizontal black->white gradient."""
    grey = np.full((h, w), 255, np.uint8)
    grey[int(h * 0.6):] = np.tile(np.linspace(0, 255, w).round().astype(np.uint8),
                                  (h - int(h * 0.6), 1))
    return np.dstack([grey, grey, grey])


def test_photo_tied_quantiles_no_empty_class():
    sep = separate(_white_plus_gradient(), "photo", 4, None, 0)
    counts = np.bincount(sep.classes.ravel(), minlength=4)
    assert (counts > 0).all(), (sep.tone_cuts, counts)
    assert all(b > a for a, b in zip(sep.tone_cuts, sep.tone_cuts[1:]))
    assert all(0 <= c <= 1 for c in sep.tone_cuts)
    masks = layer_masks(sep.classes, 4)
    for a in range(4):
        for b in range(a + 1, 4):
            assert not np.array_equal(masks[a], masks[b])


def test_photo_few_tones_cuts_valid():
    # two distinct tones, 4 layers: empty classes unavoidable, cuts still valid
    img = np.zeros((40, 40, 3), np.uint8)
    img[:, 20:] = 200
    sep = separate(img, "photo", 4, None, 0)
    assert len(sep.tone_cuts) == 3
    assert all(b > a for a, b in zip(sep.tone_cuts, sep.tone_cuts[1:]))
    assert all(0 <= c <= 1 for c in sep.tone_cuts)
    assert len(np.unique(sep.classes)) == 2


def _png_header_only(w: int, h: int) -> bytes:
    import struct
    import zlib

    def chunk(t: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + t + data + struct.pack(">I", zlib.crc32(t + data))

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0)  # 8-bit greyscale
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(b"")) + chunk(b"IEND", b""))


@pytest.mark.parametrize("size", [(15000, 13000), (9000, 8000)])
def test_load_image_too_large(size):
    with pytest.raises(ValueError, match=r"image too large \(max 60 megapixels\)"):
        load_image(_png_header_only(*size))


def test_load_image_alpha_partial():
    rgba = np.zeros((4, 4, 4), np.uint8)
    rgba[..., :3] = (0, 100, 200)
    rgba[..., 3] = 128
    out = load_image(_png(Image.fromarray(rgba, "RGBA")))
    a = 128 / 255
    want = np.round(np.array([0, 100, 200]) * a + 255 * (1 - a))
    assert (np.abs(out.astype(int) - want) <= 1).all()
