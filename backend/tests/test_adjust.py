"""Photo adjustments: turn, mirror, straighten, crop, tones; the point map matches the warp."""
import io
import json
import math

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pydantic import ValidationError

from stencil.adjust import (
    adjust_image,
    apply_geometry,
    inscribed,
    plan_geometry,
    tone_lut,
)
from stencil.api import app
from stencil.params import Adjust, Params
from stencil.pipeline import Pipeline
from stencil.separation import resize_max

from test_api import png_bytes
from test_pipeline import photo_like


def marker_image(w=300, h=200):
    """Grey with distinct corner blocks, so orientation is unambiguous."""
    img = np.full((h, w, 3), 128, np.uint8)
    img[:20, :30] = (255, 0, 0)  # top-left red
    img[:20, -30:] = (0, 255, 0)  # top-right green
    img[-20:, :30] = (0, 0, 255)  # bottom-left blue
    return img


# ---------------------------------------------------------------------------- inscribed
def test_inscribed_rectangle():
    assert inscribed(300, 200, 0) == (300, 200)
    wr, hr = inscribed(100, 100, 45)
    assert wr == pytest.approx(100 / math.sqrt(2)) and hr == pytest.approx(100 / math.sqrt(2))
    for w, h, a in [(300, 200, 7), (200, 300, -12), (400, 100, 30), (100, 100, 3)]:
        wr, hr = inscribed(w, h, a)
        assert 0 < wr <= w + 1e-9 or 0 < wr  # sanity
        # every corner of the upright rect lies inside the rotated w x h rect
        t = math.radians(a)
        for sx in (-1, 1):
            for sy in (-1, 1):
                x, y = sx * wr / 2, sy * hr / 2
                # rotate back into the picture's own frame
                u = x * math.cos(t) + y * math.sin(t)
                v = -x * math.sin(t) + y * math.cos(t)
                assert abs(u) <= w / 2 + 1e-6 and abs(v) <= h / 2 + 1e-6


# ---------------------------------------------------------------------------- geometry
def test_identity_is_the_old_resize():
    img = photo_like(900, 600)
    out, g = adjust_image(img, Adjust(), 450)
    assert np.array_equal(out, resize_max(img, 450))
    assert (g.out_w, g.out_h) == (450, 300)


@pytest.mark.parametrize("rotate,k", [(90, -1), (180, -2), (270, -3)])
def test_quarter_turns_are_exact(rotate, k):
    img = marker_image()
    out, g = adjust_image(img, Adjust(rotate=rotate), 1000)
    assert np.array_equal(out, np.rot90(img, k))
    assert (g.out_w, g.out_h) == out.shape[1::-1]


def test_turn_then_mirror():
    img = marker_image()
    out, _ = adjust_image(img, Adjust(rotate=90, mirror=True), 1000)
    assert np.array_equal(out, np.rot90(img, -1)[:, ::-1])
    # turned clockwise, top-left red goes to the top-right, then the mirror brings it back left
    assert tuple(out[5, 5]) == (255, 0, 0)


def test_crop_takes_the_fraction_and_keeps_full_resolution():
    img = photo_like(1200, 800)
    out, g = adjust_image(img, Adjust(crop=(0.25, 0.5, 0.5, 0.5)), 1500)
    assert out.shape[:2] == (400, 600)
    assert np.array_equal(out, img[400:800, 300:900])
    # a crop needing downscaling keeps the long side at max_px
    out, _ = adjust_image(img, Adjust(crop=(0, 0, 0.75, 0.5)), 450)
    assert out.shape[:2] == (200, 450)  # 900 x 400 source px


@pytest.mark.parametrize("adj", [
    Adjust(straighten=8),
    Adjust(straighten=-15, crop=(0.1, 0.2, 0.6, 0.5)),
    Adjust(rotate=90, mirror=True, straighten=5, crop=(0.2, 0.1, 0.7, 0.8)),
    Adjust(rotate=270, straighten=-3),
])
def test_point_map_matches_the_warp(adj):
    """A dot drawn in source coordinates lands where map_points says, at any adjustment."""
    w, h = 900, 600
    src = np.zeros((h, w), np.uint8)
    pts = np.array([[450.5, 300.5], [380.5, 260.5], [520.5, 340.5]])
    for x, y in pts:
        src[int(y) - 3:int(y) + 4, int(x) - 3:int(x) + 4] = 255
    g = plan_geometry(w, h, adj, 700)
    out = apply_geometry(src, g)
    assert max(out.shape) <= 700
    mapped = g.map_points(pts)
    for (mx, my), (x, y) in zip(mapped, pts):
        win = out[max(0, int(my) - 8):int(my) + 9, max(0, int(mx) - 8):int(mx) + 9].astype(float)
        assert win.sum() > 0
        yy, xx = np.mgrid[:win.shape[0], :win.shape[1]]
        cy = (yy * win).sum() / win.sum() + max(0, int(my) - 8) + 0.5
        cx = (xx * win).sum() / win.sum() + max(0, int(mx) - 8) + 0.5
        assert abs(cx - mx) < 1.0 and abs(cy - my) < 1.0


def test_rasters_at_another_resolution_map_onto_the_same_output():
    """Marks painted at a lower resolution than the photo warp to the same output size."""
    adj = Adjust(rotate=90, straighten=4, crop=(0.1, 0.1, 0.8, 0.8))
    g = plan_geometry(1200, 800, adj, 500)
    marks = np.zeros((400, 600), np.uint8)
    marks[180:220, 280:320] = 1  # the centre of the source
    out = apply_geometry(marks, g, nearest=True)
    assert out.shape == (g.out_h, g.out_w)
    assert set(np.unique(out)) <= {0, 1}
    ys, xs = np.nonzero(out)
    cx, cy = g.map_points([[600, 400]])[0]
    assert abs(xs.mean() + 0.5 - cx) < 1.5 and abs(ys.mean() + 0.5 - cy) < 1.5


def test_straighten_leaves_no_empty_corners():
    img = np.full((400, 600, 3), 200, np.uint8)
    out, _ = adjust_image(img, Adjust(straighten=10), 2000)
    assert (out == 200).all()
    assert out.shape[1] < 600 and out.shape[0] < 400


# ---------------------------------------------------------------------------- tones
def test_tones():
    assert tone_lut(Adjust()) is None
    mid = 128
    assert tone_lut(Adjust(brightness=0.2))[mid] == mid + 26  # +0.1 of the range
    assert tone_lut(Adjust(brightness=-0.2))[mid] == mid - 26
    hi = tone_lut(Adjust(contrast=0.5))
    assert hi[200] > 200 and hi[60] < 60 and abs(int(hi[mid]) - mid) <= 1
    assert tone_lut(Adjust(gamma=2.0))[mid] > 170
    lut = tone_lut(Adjust(brightness=0.3, contrast=-0.4, gamma=0.7))
    assert (np.diff(lut.astype(int)) >= 0).all()  # always monotonic


def test_crop_validation():
    with pytest.raises(ValidationError):
        Adjust(crop=(0.5, 0.5, 0.6, 0.2))
    with pytest.raises(ValidationError):
        Adjust(crop=(0, 0, 0.001, 0.5))
    with pytest.raises(ValidationError):
        Adjust(straighten=46)
    with pytest.raises(ValidationError):
        Adjust(rotate=45)
    assert Adjust(crop=(0.5, 0, 0.5000001, 1)).crop[2] == pytest.approx(0.5)


# ---------------------------------------------------------------------------- pipeline + API
def test_pipeline_uses_the_adjusted_photo():
    pipe = Pipeline(photo_like(600, 400))
    base = Params(width_mm=150)
    res = pipe.process(base)
    assert res.image_h_mm == pytest.approx(100)
    turned = pipe.process(base.model_copy(update={"adjust": Adjust(rotate=90)}))
    assert turned.image_h_mm == pytest.approx(225)
    cropped = pipe.process(base.model_copy(update={"adjust": Adjust(crop=(0, 0, 0.5, 1))}))
    assert cropped.image_h_mm == pytest.approx(200)
    calls = dict(pipe.stage_calls)
    # tones rerun everything from the first stage; colours rerun nothing
    pipe.process(base.model_copy(update={"adjust": Adjust(crop=(0, 0, 0.5, 1), contrast=0.3)}))
    assert pipe.stage_calls["resize"] == calls["resize"] + 1
    assert pipe.stage_calls["separate"] == calls["separate"] + 1
    calls = dict(pipe.stage_calls)
    pipe.process(base.model_copy(update={"adjust": Adjust(crop=(0, 0, 0.5, 1), contrast=0.3),
                                         "substrate_color": "#000000"}))
    assert pipe.stage_calls == calls


@pytest.fixture(scope="module")
def client():
    return TestClient(app)


@pytest.fixture(scope="module")
def image_id(client):
    r = client.post("/api/image", files={"file": ("a.png", png_bytes(photo_like()), "image/png")})
    return r.json()["image_id"]


def test_api_adjusted_photo(client, image_id):
    def get(**q):
        r = client.get(f"/api/image/{image_id}", params=q)
        return r, (Image.open(io.BytesIO(r.content)).size if r.status_code == 200 else None)

    r, size = get()
    assert r.headers["content-type"] == "image/png" and size == (600, 400)
    adj = {"rotate": 90, "crop": [0, 0, 1, 0.5]}
    r, size = get(adjust=json.dumps(adj))
    assert size == (400, 300)
    r, size = get(adjust=json.dumps(adj), full="true")
    assert size == (400, 600)
    r, _ = get(adjust=json.dumps({"crop": [0.9, 0, 0.5, 1]}))
    assert r.status_code == 422 and "crop" in r.json()["detail"]
    r, _ = get(adjust="not json")
    assert r.status_code == 422

    body = {"image_id": image_id, "params": {"width_mm": 100, "adjust": adj}}
    res = client.post("/api/process", json=body).json()
    assert res["image_h_mm"] == pytest.approx(75)
    assert client.post("/api/process", json={**body, "params": {"adjust": {"gamma": 9}}}) \
        .status_code == 422
