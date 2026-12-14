"""Hand edits: cut / card brush strokes and flips, after cleanup and before bridging."""
import numpy as np
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from stencil.adjust import plan_geometry
from stencil.api import app
from stencil.params import Adjust, Edit, Params, Stroke
from stencil.pipeline import Pipeline
from stencil.strokes import apply_edits

from test_api import png_bytes
from test_pipeline import ring_with_dark_arc

W, H = 600, 400


def stroke(kind, pts, r=6):
    return Stroke(kind=kind, r=r, pts=pts)


def ring_mask():
    """Cut ring (r 100..140) around a card disc: the disc is an island."""
    yy, xx = np.mgrid[:H, :W]
    d = np.hypot(xx - 300, yy - 200)
    return (d >= 100) & (d < 140)


# ---------------------------------------------------------------------------- apply_edits
def test_brush_strokes_force_cut_and_card():
    g = plan_geometry(W, H, Adjust(), 1000)
    m = np.zeros((H, W), bool)
    out = apply_edits([m, m], [Edit(layer=1, stroke=stroke("cut", [(100, 100), (200, 100)])),
                               Edit(layer=1, stroke=stroke("card", [(150, 100)], r=3))], g)
    assert out[0] is m and not m.any()  # untouched layers are passed through, input unchanged
    e = out[1]
    assert e[100, 110] and e[100, 190] and not e[100, 150]  # later stroke wins
    assert not e[120, 150]


def test_flip_drops_an_island_and_removes_a_cut_region():
    g = plan_geometry(W, H, Adjust(), 1000)
    m = ring_mask()
    (dropped,) = apply_edits([m], [Edit(layer=0, stroke=stroke("flip", [(300, 200)]))], g)
    yy, xx = np.mgrid[:H, :W]
    assert dropped[np.hypot(xx - 300, yy - 200) < 140].all()  # the disc is now cut too
    (gone,) = apply_edits([m], [Edit(layer=0, stroke=stroke("flip", [(300, 80)]))], g)
    assert not gone.any()  # the ring was one cut region: flipped to card


def test_flip_never_cuts_card_that_holds_the_sheet():
    g = plan_geometry(W, H, Adjust(), 1000)
    m = ring_mask()
    (same,) = apply_edits([m], [Edit(layer=0, stroke=stroke("flip", [(10, 10)]))], g)
    assert np.array_equal(same, m)
    # and a click outside the (cropped) picture does nothing
    gc = plan_geometry(W, H, Adjust(crop=(0.5, 0, 0.5, 1)), 1000)
    (same,) = apply_edits([m[:, 300:]], [Edit(layer=0, stroke=stroke("flip", [(100, 200)]))], gc)
    assert np.array_equal(same, m[:, 300:])


def test_edits_follow_the_photo_through_adjustments():
    g = plan_geometry(W, H, Adjust(rotate=90), 1000)
    m = np.zeros((g.out_h, g.out_w), bool)
    (e,) = apply_edits([m], [Edit(layer=0, stroke=stroke("cut", [(500, 100)], r=4))], g)
    ys, xs = np.nonzero(e)
    # turned clockwise: source (500, 100) is at (400 - 100, 500)
    assert abs(xs.mean() + 0.5 - 300) < 1 and abs(ys.mean() + 0.5 - 500) < 1


def test_edit_validation():
    with pytest.raises(ValidationError):
        Edit(layer=0, stroke=stroke("keep", [(0, 0)]))
    with pytest.raises(ValidationError):
        Edit(layer=8, stroke=stroke("cut", [(0, 0)]))
    Params(edits=[Edit(layer=2, stroke=stroke("flip", [(1, 1)]))])


# ---------------------------------------------------------------------------- pipeline
BASE = Params(num_layers=3, tone_cuts=[1 / 3, 2 / 3], pre_blur_mm=0)


@pytest.fixture(scope="module")
def ring():
    return Pipeline(ring_with_dark_arc())


def test_card_stroke_across_a_cut_is_a_hand_bridge(ring):
    """Layer 2 is a ring around a disc island; a card stroke across the ring holds the disc,
    so no automatic bridge is needed."""
    plain = ring.process(BASE)
    assert plain.layers[1].islands_found == 1
    # the ring is between r 102 and 138 around (300, 200): a card stroke across its left side
    bridge = Edit(layer=1, stroke=stroke("card", [(150, 200), (195, 200)], r=4))
    res = ring.process(BASE.model_copy(update={"edits": [bridge]}))
    assert res.layers[1].islands_found == 0
    assert res.layers[1].cut_area_mm2 < plain.layers[1].cut_area_mm2
    assert res.layers[0].paint_d == plain.layers[0].paint_d  # other layers untouched


def test_card_blob_in_a_cut_gets_bridged(ring):
    blob = Edit(layer=0, stroke=stroke("card", [(80, 60)], r=15))
    res = ring.process(BASE.model_copy(update={"edits": [blob]}))
    assert res.layers[0].islands_found == 1 and res.layers[0].islands_bridged == 1


def test_flip_drops_the_island_in_the_pipeline(ring):
    plain = ring.process(BASE)
    res = ring.process(BASE.model_copy(update={
        "edits": [Edit(layer=1, stroke=stroke("flip", [(300, 200)]))]}))
    assert res.layers[1].islands_found == 0
    assert res.layers[1].cut_area_mm2 > plain.layers[1].cut_area_mm2


def test_edits_for_missing_layers_are_ignored_and_caching(ring):
    plain = ring.process(BASE)
    calls = dict(ring.stage_calls)
    res = ring.process(BASE.model_copy(update={
        "edits": [Edit(layer=5, stroke=stroke("cut", [(300, 200)]))]}))
    assert [l.paint_d for l in res.layers] == [l.paint_d for l in plain.layers]
    assert ring.stage_calls == calls  # same cache keys: nothing recomputed
    edits = [Edit(layer=0, stroke=stroke("card", [(90, 60)], r=14))]  # not cached yet
    ring.process(BASE.model_copy(update={"edits": edits}))
    after = dict(ring.stage_calls)
    assert after["cleanup"] == calls["cleanup"] and after["edit"] == calls["edit"] + 1
    assert after["bridges"] == calls["bridges"] + 1
    ring.process(BASE.model_copy(update={"edits": edits, "curve_smoothness": 0.5}))
    assert ring.stage_calls["edit"] == after["edit"]


def test_api_edits():
    client = TestClient(app)
    image_id = client.post("/api/image", files={"file": ("a.png", png_bytes(ring_with_dark_arc()),
                                                         "image/png")}).json()["image_id"]
    edits = [{"layer": 1, "stroke": {"kind": "flip", "r": 1, "pts": [[300, 200]]}}]
    body = {"image_id": image_id, "params": {**BASE.model_dump(include={"num_layers", "tone_cuts",
                                                                       "pre_blur_mm"}),
                                             "edits": edits}}
    r = client.post("/api/process", json=body)
    assert r.status_code == 200 and r.json()["layers"][1]["islands_found"] == 0
    body["params"]["edits"] = [{"layer": 1, "stroke": {"kind": "remove", "r": 1, "pts": [[1, 1]]}}]
    assert client.post("/api/process", json=body).status_code == 422
