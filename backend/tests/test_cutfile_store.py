import hashlib
import io

import numpy as np
import pytest
from PIL import Image

from cutfile.store import Layer, ProjectState, ProjectStore


def jpeg_bytes(arr, exif_orientation=None):
    img = Image.fromarray(arr)
    buf = io.BytesIO()
    if exif_orientation:
        exif = Image.Exif()
        exif[0x0112] = exif_orientation
        img.save(buf, format="JPEG", exif=exif)
    else:
        img.save(buf, format="JPEG")
    return buf.getvalue()


def png_bytes(arr, mode=None):
    buf = io.BytesIO()
    Image.fromarray(arr, mode).save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def store(tmp_path):
    return ProjectStore(tmp_path / "cut")


def small_png():
    a = np.zeros((40, 60, 3), np.uint8)
    a[:, 30:] = 200
    return png_bytes(a)


def test_defaults():
    s = ProjectState()
    assert s.blur == 2 and s.edge_contrast == 5 and s.threshold == 0.35
    assert s.remove_speckles == 5 and s.rotations == 0
    assert s.background_color == [241, 177, 193]
    assert [l.color for l in s.layers] == [[241, 177, 193], [255, 255, 255], [0, 0, 0]]
    assert all(l.stacked and l.visible for l in s.layers)
    assert s.marks is None and s.touchups is None
    with pytest.raises(ValueError):
        ProjectState(blur=7)
    with pytest.raises(ValueError):
        Layer(color=[0, 0, 256])


def test_create_resizes_and_exif(store):
    arr = np.zeros((1000, 3200, 3), np.uint8)
    arr[:, :100] = 255  # bright strip on the left edge
    p = store.create(jpeg_bytes(arr, exif_orientation=6), "photo")
    assert (p.width, p.height) == (500, 1600)
    img = store.image(p.id, 0)
    assert img.shape == (1600, 500, 3) and img.dtype == np.uint8
    # orientation 6 = rotate 90° CW to display: the left strip ends up at the top
    assert img[:20].mean() > 200 and img[-200:].mean() < 30
    assert p.name == "photo" and p.state == ProjectState()


def test_rgba_flattened_white(store):
    a = np.zeros((20, 20, 4), np.uint8)
    a[:, :10] = (0, 0, 0, 255)
    p = store.create(png_bytes(a, "RGBA"), "x")
    img = store.image(p.id, 0)
    assert img.shape == (20, 20, 3)
    assert (img[:, :10] == 0).all() and (img[:, 10:] == 255).all()


def test_animated_gif_first_frame(store):
    frames = [Image.new("RGB", (30, 20), c) for c in ((255, 0, 0), (0, 0, 255))]
    buf = io.BytesIO()
    frames[0].save(buf, format="GIF", save_all=True, append_images=frames[1:])
    p = store.create(buf.getvalue(), "g")
    img = store.image(p.id, 0)
    assert img.shape == (20, 30, 3) and img[..., 0].mean() > 200


def test_not_image_rejected(store):
    with pytest.raises(ValueError):
        store.create(b"hello world", "x")


def test_rotation(store):
    p = store.create(small_png(), "r")
    assert store.image(p.id, 1).shape == (60, 40, 3)
    # clockwise: the right (bright) half moves to the bottom
    r = store.image(p.id, 1)
    assert r[-10:].mean() > 150 and r[:10].mean() < 50
    assert store.image(p.id, 2).shape == (40, 60, 3)


def test_crud_roundtrip(store):
    a = store.create(small_png(), "a")
    b = store.create(small_png(), "b")
    ids = [s.id for s in store.list()]
    assert ids == [b.id, a.id]
    store.rename(a.id, "renamed")
    assert store.get(a.id).name == "renamed"
    assert store.list()[0].id == a.id  # rename bumps updated
    store.delete(a.id)
    with pytest.raises(KeyError):
        store.get(a.id)
    assert [s.id for s in store.list()] == [b.id]


def test_state_roundtrip(store):
    p = store.create(small_png(), "s")
    st = ProjectState(blur=3.5, layers=[Layer(color=[1, 2, 3], stacked=False, visible=False)])
    out = store.save_state(p.id, st)
    assert out.state == st
    assert store.get(p.id).state == st
    assert out.updated >= p.updated


def test_state_unknown_blob_rejected(store):
    p = store.create(small_png(), "s")
    with pytest.raises(ValueError):
        store.save_state(p.id, ProjectState(marks="0" * 40))
    with pytest.raises(ValueError):
        store.save_state(p.id, ProjectState(touchups="../../etc/passwd"))
    h = store.put_blob(p.id, small_png())
    assert store.save_state(p.id, ProjectState(marks=h, touchups=h)).state.marks == h


def test_state_blob_size_must_match_rotation(store):
    p = store.create(small_png(), "r")  # 60×40
    h = store.put_blob(p.id, small_png())  # 60×40 raster
    with pytest.raises(ValueError, match="size mismatch"):
        store.save_state(p.id, ProjectState(rotations=1, touchups=h))
    with pytest.raises(ValueError, match="size mismatch"):
        store.save_state(p.id, ProjectState(rotations=3, marks=h))
    assert store.save_state(p.id, ProjectState(rotations=2, touchups=h)).state.touchups == h
    rotated = store.put_blob(p.id, png_bytes(np.zeros((60, 40, 4), np.uint8), "RGBA"))  # 40×60
    assert store.save_state(p.id, ProjectState(rotations=1, marks=rotated)).state.marks == rotated


def test_blob_roundtrip_and_png_validation(store):
    p = store.create(small_png(), "b")
    data = small_png()
    h = store.put_blob(p.id, data)
    assert h == hashlib.sha1(data).hexdigest()
    assert store.get_blob(p.id, h) == data
    arr = store.blob_array(p.id, h)
    assert arr.shape == (40, 60, 4) and arr.dtype == np.uint8 and (arr[..., 3] == 255).all()
    with pytest.raises(ValueError):
        store.put_blob(p.id, b"not a png")
    with pytest.raises(ValueError):
        store.put_blob(p.id, jpeg_bytes(np.zeros((4, 4, 3), np.uint8)))
    with pytest.raises(KeyError):
        store.get_blob(p.id, "a" * 40)


def test_preview_roundtrip(store):
    p = store.create(small_png(), "p")
    assert store.get_preview(p.id) is None
    store.put_preview(p.id, "<svg/>")
    assert store.get_preview(p.id) == "<svg/>"


def test_bad_ids_rejected(store):
    for bad in ("../x", "", "A" * 32, "0" * 31):
        with pytest.raises((KeyError, ValueError)):
            store.get(bad)
    p = store.create(small_png(), "x")
    with pytest.raises((KeyError, ValueError)):
        store.get_blob(p.id, "../" + "a" * 37)
    with pytest.raises(KeyError):
        store.get("0" * 32)
