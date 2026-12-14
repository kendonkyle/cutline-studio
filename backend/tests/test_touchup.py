"""Touch-up sheets: holes where a layer's bridges show, sprayed right after the layer."""
import io
import zipfile

import cv2
import numpy as np
import pypdf
import pytest
from fastapi.testclient import TestClient

from stencil.api import app
from stencil.params import Params, PrintOptions
from stencil.pipeline import TOUCHUP_GROW_MM, NoTouchup, Pipeline, touchup_mask
from stencil.printpdf import PrintSheet, build_print_pdf, plan_pages, sheet_tiles, subpath_boxes

from test_api import png_bytes
from test_pipeline import ring_with_dark_arc

PPM = 4.0


def test_touchup_mask_covers_visible_bridges_inside_the_intended_cut():
    intended = np.zeros((200, 300), bool)
    intended[50:150, 40:260] = True
    visible = np.zeros_like(intended)
    visible[96:104, 100:130] = True  # a bridge across the cut area
    visible[50:58, 250:260] = True  # one at the edge of the cut area
    holes = touchup_mask(visible, intended, PPM, bridge_mm=2.0)
    assert holes[visible].all()  # every visible bridge pixel is touched up
    assert not holes[~intended].any()  # never paints outside the layer's intended cut
    # grown by about TOUCHUP_GROW_MM around the bridge
    r = int(round(TOUCHUP_GROW_MM * PPM))
    assert holes[96 - r, 115] and holes[103 + r, 115] and not holes[96 - r - 2, 115]


def test_touchup_mask_empty_without_visible_bridges():
    intended = np.ones((50, 50), bool)
    assert not touchup_mask(np.zeros_like(intended), intended, PPM, 2.0).any()


def test_touchup_mask_bridges_card_it_encloses():
    intended = np.ones((200, 200), bool)
    visible = np.zeros_like(intended)
    cv2.circle(visible.view(np.uint8), (100, 100), 40, 1, 6)  # a ring of visible bridge
    holes = touchup_mask(visible, intended, PPM, bridge_mm=2.0)
    # the disc inside the ring would fall out of the touch-up sheet: it is bridged
    n, lab = cv2.connectedComponents((~holes).astype(np.uint8), connectivity=4)
    assert n == 2
    assert holes[visible].mean() > 0.9  # the bridge takes a little of the ring


# --------------------------------------------------------------------------- pipeline
@pytest.fixture(scope="module")
def ring():
    return Pipeline(ring_with_dark_arc())


BASE = Params(num_layers=3, tone_cuts=[1 / 3, 2 / 3], pre_blur_mm=0)
# layer 3 off: nothing hides layer 2's bridge, so it shows
SHOWING = BASE.model_copy(update={"layers_enabled": [True, True, False]})


def test_layer_with_visible_bridges_gets_a_touchup(ring):
    hidden = ring.process(BASE)
    assert hidden.layers[1].visible_bridge_mm2 == 0 and hidden.layers[1].touchup_d == ""
    showing = ring.process(SHOWING)
    mid = showing.layers[1]
    assert mid.visible_bridge_mm2 > 0 and mid.touchup_d.startswith("M")
    assert mid.touchup_mm2 > mid.visible_bridge_mm2
    w = next(w for w in showing.warnings if w.startswith("Layer 2:"))
    assert "touch-up sheet fills them in" in w
    off = ring.process(SHOWING.model_copy(update={"touchup_sheets": False}))
    w = next(w for w in off.warnings if w.startswith("Layer 2:"))
    assert "touch-up" not in w and off.layers[1].touchup_d == mid.touchup_d


def test_touchup_flag_does_not_reprocess(ring):
    ring.process(SHOWING)
    before = dict(ring.stage_calls)
    ring.process(SHOWING.model_copy(update={"touchup_sheets": False}))
    assert ring.stage_calls == before


def test_touchup_exports(ring):
    files = ring.export_svgs(SHOWING)
    stems = list(files)
    assert any(n.startswith("layer-2-") and n.endswith("-touchup.svg") for n in stems)
    # a touch-up sheet follows its own layer
    i = next(i for i, n in enumerate(stems) if n.endswith("-touchup.svg"))
    assert stems[i - 1] == stems[i].replace("-touchup.svg", ".svg")
    assert len(ring.export_svgs(SHOWING.model_copy(update={"touchup_sheets": False}))) == 2
    with pytest.raises(NoTouchup):
        ring.export_layer(SHOWING, 0, touchup=True)

    _, pdf = ring.export_pdf(SHOWING, PrintOptions(paper="a3"))
    r = pypdf.PdfReader(io.BytesIO(pdf))
    assert len(r.pages) == 1 + 3  # cover, layer 1, layer 2, layer 2 touch-up (one page each)
    assert "Layer 2 touch-up" in r.pages[3].extract_text()
    assert "spray right after layer 2" in r.pages[0].extract_text()
    # split across A4 pages, the touch-up sheet only prints the pages with holes
    _, pdf = ring.export_pdf(SHOWING, PrintOptions(paper="a4", orientation="landscape"))
    r = pypdf.PdfReader(io.BytesIO(pdf))
    assert len(r.pages) == 1 + 2 + 2 + 1


# --------------------------------------------------------------------------- partial pages
def test_subpath_boxes():
    d = "M1 2L5 2L5 9ZM20 20C30 10 40 40 25 25Z"
    assert subpath_boxes(d) == [(1, 2, 5, 9), (20, 10, 40, 40)]


def test_partial_sheet_prints_only_pages_with_shapes():
    opts = PrintOptions(paper="a4", orientation="portrait", overlap_mm=10)
    lay = plan_pages(500, 400, opts)
    assert lay.pages == 6
    a1 = lay.tiles[0]
    hole = "M20 30L30 30L30 40Z"  # well inside A1 only
    edge = f"M{lay.area_w - 5} 30L{lay.area_w - 2} 30L{lay.area_w - 2} 33Z"  # in A1 and A2
    full = PrintSheet("Layer 1 of 1", "#123456", hole)
    part = PrintSheet("Layer 1 touch-up", "#123456", hole + edge, partial=True)
    assert len(sheet_tiles(lay, full)) == 6
    assert [t.label for t in sheet_tiles(lay, part)] == ["A1", "A2"]
    assert a1.label == "A1"

    data = build_print_pdf([full, part], 500, 400, "", opts, [("#123456", hole)], "#ffffff")
    r = pypdf.PdfReader(io.BytesIO(data))
    assert len(r.pages) == 1 + 6 + 2
    cover = r.pages[0].extract_text()
    assert "pages 8–9 (A1, A2)" in cover and "Only the pages with holes" in cover
    assert "page A2 (2 of 2)" in r.pages[8].extract_text()


# --------------------------------------------------------------------------- API
@pytest.fixture(scope="module")
def client():
    return TestClient(app)


def test_api_touchup_downloads(client):
    r = client.post("/api/image", files={"file": ("r.png", png_bytes(ring_with_dark_arc()), "image/png")})
    image_id = r.json()["image_id"]
    params = SHOWING.model_dump()
    r = client.post("/api/export", json={"image_id": image_id, "params": params, "layer": 1,
                                         "touchup": True})
    assert r.status_code == 200, r.text
    assert r.headers["content-disposition"].endswith('-touchup.svg"')
    assert 'data-touchup="true"' in r.text
    r = client.post("/api/export", json={"image_id": image_id, "params": params, "layer": 0,
                                         "touchup": True})
    assert r.status_code == 404 and "touch-up" in r.json()["detail"]
    r = client.post("/api/export", json={"image_id": image_id, "params": params})
    names = zipfile.ZipFile(io.BytesIO(r.content)).namelist()
    assert len(names) == 3 and names[2].endswith("-touchup.svg")
