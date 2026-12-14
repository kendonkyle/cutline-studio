"""Background removal from keep / remove strokes (source px), before separation."""
import numpy as np
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from stencil.adjust import plan_geometry
from stencil.api import app
from stencil.params import Adjust, Background, Params, Stroke
from stencil.pipeline import NEED_BOTH_WARNING, Pipeline
from stencil.separation import separate
from stencil.strokes import draw_strokes, strokes_key

from test_api import png_bytes

W, H = 600, 400
CX, CY, R = 300, 200, 130


def subject_on_background():
    """A shaded grey disc (the subject) on a busy blue-green background."""
    yy, xx = np.mgrid[:H, :W].astype(np.float32)
    d = np.hypot(xx - CX, yy - CY)
    rng = np.random.default_rng(3)
    img = np.empty((H, W, 3), np.float32)
    img[..., 0] = 60 + 40 * rng.random((H, W))
    img[..., 1] = 150 + 60 * rng.random((H, W))
    img[..., 2] = 170 + 60 * rng.random((H, W))
    disc = d < R
    shade = 30 + 180 * (xx - (CX - R)) / (2 * R)  # dark left, light right
    for c in range(3):
        img[..., c][disc] = shade[disc]
    return np.clip(img, 0, 255).astype(np.uint8), disc


MARKS = [
    Stroke(kind="keep", r=12, pts=[(CX - 60, CY), (CX + 60, CY)]),
    Stroke(kind="remove", r=12, pts=[(20, 20), (580, 20), (580, 380), (20, 380), (20, 20)]),
]


@pytest.fixture(scope="module")
def scene():
    img, disc = subject_on_background()
    return Pipeline(img), disc


# ---------------------------------------------------------------------------- strokes
def test_strokes_land_where_the_geometry_maps_them():
    g = plan_geometry(W, H, Adjust(rotate=90, crop=(0, 0, 1, 0.5)), 1000)
    canvas = np.zeros((g.out_h, g.out_w), np.uint8)
    # a dot at source (500, 100): turned clockwise it is at (400 - 100, 500) = (300, 500),
    # outside the crop (top half, 0..300 high); one at (100, 100) lands at (300, 100)
    draw_strokes(canvas, [Stroke(kind="cut", r=5, pts=[(500, 100)]),
                          Stroke(kind="card", r=5, pts=[(100, 100)])], g, {"cut": 1, "card": 2})
    assert not (canvas == 1).any()
    ys, xs = np.nonzero(canvas == 2)
    assert abs(xs.mean() + 0.5 - 300) < 1 and abs(ys.mean() + 0.5 - 100) < 1
    assert 60 <= (canvas == 2).sum() <= 100  # a disc of radius 5


def test_later_strokes_win_and_kinds_are_filtered():
    g = plan_geometry(W, H, Adjust(), 600)
    canvas = np.zeros((H, W), np.uint8)
    draw_strokes(canvas, [Stroke(kind="keep", r=10, pts=[(100, 100), (200, 100)]),
                          Stroke(kind="remove", r=4, pts=[(150, 100)]),
                          Stroke(kind="cut", r=50, pts=[(150, 100)])], g, {"keep": 1, "remove": 2})
    assert canvas[100, 150] == 2 and canvas[100, 120] == 1 and canvas[100, 105] == 1
    assert canvas[100, 260] == 0  # the "cut" stroke is not a background mark


def test_strokes_key():
    assert strokes_key([]) == ""
    assert strokes_key(MARKS) == strokes_key([Stroke(**m.model_dump()) for m in MARKS])
    assert strokes_key(MARKS) != strokes_key(MARKS[:1])


def test_background_strokes_must_be_marks():
    with pytest.raises(ValidationError):
        Background(strokes=[Stroke(kind="cut", r=3, pts=[(0, 0)])])
    with pytest.raises(ValidationError):
        Stroke(kind="keep", r=0, pts=[(0, 0)])
    with pytest.raises(ValidationError):
        Stroke(kind="keep", r=1, pts=[])


# ---------------------------------------------------------------------------- separation
def test_separation_statistics_come_from_the_kept_pixels():
    img, disc = subject_on_background()
    full = separate(img, "photo", 3, None, 0)
    kept = separate(img, "photo", 3, None, 0, keep=disc)
    subject_only = separate(img[disc][None], "photo", 3, None, 0)
    assert kept.tone_cuts == pytest.approx(subject_only.tone_cuts, abs=1e-6)
    assert kept.tone_cuts != pytest.approx(full.tone_cuts, abs=0.02)
    # equal areas within the subject
    counts = np.bincount(kept.classes[disc], minlength=3) / disc.sum()
    assert counts == pytest.approx([1 / 3] * 3, abs=0.03)
    g = separate(img, "graphic", 3, None, 0, keep=disc)
    assert all(c[1:3] == c[3:5] == c[5:7] for c in g.colors)  # greys: the background's colours are not picked


# ---------------------------------------------------------------------------- pipeline
def test_removed_background_is_card_on_every_layer(scene):
    pipe, disc = scene
    p = Params(width_mm=150, num_layers=3, background=Background(strokes=MARKS))
    res = pipe.process(p)
    assert res.background_status == "removed"
    removed_share = 1 - disc.mean()
    assert res.background_pct == pytest.approx(100 * removed_share, abs=2)
    assert res.background_d.startswith("M")
    ppm = res.px_per_mm
    for layer in res.layers:
        # cut area within the subject only (allow the cleanup's smoothing at the rim)
        assert layer.cut_area_mm2 <= disc.sum() / ppm**2 * 1.02
    assert res.layers[0].cut_area_mm2 == pytest.approx(disc.sum() / ppm**2, rel=0.04)
    assert not any("Background" in w for w in res.warnings)


def test_base_fill_paints_the_background_with_layer_1_only(scene):
    pipe, disc = scene
    card = pipe.process(Params(width_mm=150, num_layers=3, background=Background(strokes=MARKS)))
    base = pipe.process(Params(width_mm=150, num_layers=3,
                               background=Background(strokes=MARKS, fill="base")))
    whole = base.image_w_mm * base.image_h_mm
    assert base.layers[0].cut_area_mm2 == pytest.approx(whole, rel=0.01)
    for a, b in zip(card.layers[1:], base.layers[1:]):
        assert b.cut_area_mm2 == pytest.approx(a.cut_area_mm2, rel=0.01)


def test_one_kind_of_mark_removes_nothing_and_warns(scene):
    pipe, _ = scene
    plain = pipe.process(Params(width_mm=150, num_layers=3))
    res = pipe.process(Params(width_mm=150, num_layers=3,
                              background=Background(strokes=MARKS[:1])))
    assert res.background_status == "need_both" and NEED_BOTH_WARNING in res.warnings
    assert [l.paint_d for l in res.layers] == [l.paint_d for l in plain.layers]
    assert plain.background_status == "off" and plain.background_d == ""


def test_marks_follow_the_photo_through_adjustments(scene):
    pipe, disc = scene
    adj = Adjust(rotate=90, crop=(0.1, 0.1, 0.8, 0.8))
    res = pipe.process(Params(width_mm=150, num_layers=3, adjust=adj,
                              background=Background(strokes=MARKS)))
    # the crop cuts off every remove mark (they run along the photo's edges)
    assert res.background_status == "need_both"
    o = R + 35
    ring = Stroke(kind="remove", r=10, pts=[(CX - o, CY - o), (CX + o, CY - o), (CX + o, CY + o),
                                            (CX - o, CY + o), (CX - o, CY - o)])
    res = pipe.process(Params(width_mm=150, num_layers=3, adjust=adj,
                              background=Background(strokes=MARKS + [ring])))
    assert res.background_status == "removed"
    # the subject is still kept: layer 1 is about the disc's area at the new scale
    ppm = res.px_per_mm
    g = plan_geometry(W, H, adj, Params().preview_max_px)
    disc_mm2 = disc.sum() * (g.scale / ppm) ** 2
    assert res.layers[0].cut_area_mm2 == pytest.approx(disc_mm2, rel=0.05)


def test_background_caching(scene):
    pipe, _ = scene
    p = Params(width_mm=150, num_layers=3, background=Background(strokes=MARKS))
    pipe.process(p)
    calls = dict(pipe.stage_calls)
    pipe.process(p.model_copy(update={"smooth_mm": 1.0, "substrate_color": "#000000"}))
    assert pipe.stage_calls["background"] == calls["background"]
    assert pipe.stage_calls["separate"] == calls["separate"]
    pipe.process(p.model_copy(update={"background": Background(strokes=MARKS, fill="base")}))
    assert pipe.stage_calls["background"] == calls["background"]  # fill: separation only
    assert pipe.stage_calls["separate"] == calls["separate"] + 1
    more = MARKS + [Stroke(kind="remove", r=6, pts=[(300, 390)])]
    pipe.process(p.model_copy(update={"background": Background(strokes=more)}))
    assert pipe.stage_calls["background"] == calls["background"] + 1


# ---------------------------------------------------------------------------- API
def test_api_background():
    client = TestClient(app)
    img, _ = subject_on_background()
    image_id = client.post("/api/image", files={"file": ("a.png", png_bytes(img), "image/png")}) \
        .json()["image_id"]
    marks = [m.model_dump() for m in MARKS]
    r = client.post("/api/process", json={"image_id": image_id, "params": {
        "num_layers": 3, "background": {"strokes": marks}}})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["background_status"] == "removed" and body["background_pct"] > 30
    bad = {"strokes": [{"kind": "cut", "r": 3, "pts": [[1, 1]]}]}
    r = client.post("/api/process", json={"image_id": image_id, "params": {"background": bad}})
    assert r.status_code == 422
