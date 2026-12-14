import io
import math

import pypdf
import pytest
from fastapi.testclient import TestClient

from stencil.api import app
from stencil.params import Params, PrintOptions
from stencil.pipeline import Pipeline
from stencil.printpdf import (
    HEADER_MM, PAPERS_MM, PT_PER_MM, PrintSheet, build_print_pdf, path_ops, plan_pages,
)

from test_api import png_bytes
from test_pipeline import photo_like


# ------------------------------------------------------------------------- path conversion
def test_path_ops_absolute_relative_and_implicit_lineto():
    assert path_ops("M1 2L3 4C5 6 7 8 9 10Z") == "1 2 m\n3 4 l\n5 6 7 8 9 10 c\nh"
    # implicit pairs after a moveto are linetos; relative commands resolve against the pen
    assert path_ops("m1 1 2 0 0 2z") == "1 1 m\n3 1 l\n3 3 l\nh"
    # after Z the pen returns to the subpath start
    assert path_ops("M10 10L20 10Zl1 1") == "10 10 m\n20 10 l\nh\n11 11 l"


@pytest.mark.parametrize("bad", ["M0 0Q1 1 2 2", "1 2", "M0 0L1"])
def test_path_ops_rejects_unsupported(bad):
    with pytest.raises(ValueError):
        path_ops(bad)


# ------------------------------------------------------------------------- page layout
def test_small_sheet_is_centred_on_one_page():
    lay = plan_pages(150, 100, PrintOptions(paper="a4", orientation="portrait", page_margin_mm=8))
    assert (lay.rows, lay.cols, lay.pages) == (1, 1, 1)
    assert (lay.paper_w, lay.paper_h) == PAPERS_MM["a4"]
    assert lay.area_w == pytest.approx(210 - 16)
    assert lay.area_h == pytest.approx(297 - 16 - HEADER_MM)
    t = lay.tiles[0]
    # the sheet sits in the middle of the printable area
    assert t.x == pytest.approx(-(lay.area_w - 150) / 2)
    assert t.y == pytest.approx(-(lay.area_h - 100) / 2)
    assert t.label == "A1"


@pytest.mark.parametrize("w,h,overlap", [(630, 430, 10), (1000, 300, 0), (400, 900, 25)])
def test_tiles_cover_the_sheet_with_the_overlap(w, h, overlap):
    lay = plan_pages(w, h, PrintOptions(orientation="portrait", overlap_mm=overlap))
    step_x = lay.area_w - lay.overlap
    step_y = lay.area_h - lay.overlap
    assert lay.cols == math.ceil((w - overlap) / step_x)
    assert lay.rows == math.ceil((h - overlap) / step_y)
    xs = sorted({t.x for t in lay.tiles})
    ys = sorted({t.y for t in lay.tiles})
    assert xs[0] == 0 and ys[0] == 0
    assert all(b - a == pytest.approx(step_x) for a, b in zip(xs, xs[1:]))
    assert all(b - a == pytest.approx(step_y) for a, b in zip(ys, ys[1:]))
    assert xs[-1] + lay.area_w >= w and ys[-1] + lay.area_h >= h
    # one fewer page in either direction would not cover the sheet
    assert xs[-1] < w - overlap and ys[-1] < h - overlap
    assert [t.label for t in lay.tiles][: lay.cols + 1] == [f"A{c + 1}" for c in range(lay.cols)] + ["B1"]


def test_auto_orientation_picks_fewer_pages_then_the_long_side():
    # 280 x 180 fits A4 only in landscape
    assert plan_pages(280, 180, PrintOptions()).orientation == "landscape"
    assert plan_pages(180, 260, PrintOptions()).orientation == "portrait"
    # both fit on one page: the paper follows the sheet's long side
    assert plan_pages(150, 100, PrintOptions()).orientation == "landscape"
    assert plan_pages(100, 150, PrintOptions()).orientation == "portrait"
    # forced orientation is respected even when it needs more pages
    forced = plan_pages(280, 180, PrintOptions(orientation="portrait"))
    assert forced.orientation == "portrait" and forced.pages > 1
    for w, h in [(630, 430), (430, 630), (900, 250)]:
        auto = plan_pages(w, h, PrintOptions())
        por = plan_pages(w, h, PrintOptions(orientation="portrait"))
        lan = plan_pages(w, h, PrintOptions(orientation="landscape"))
        assert auto.pages == min(por.pages, lan.pages)


# ------------------------------------------------------------------------- PDF document
SQUARE = "M10 10L60 10L60 60L10 60Z"
RING = "M100 10L140 10L140 50L100 50ZM110 20L110 40L130 40L130 20Z"


def _pdf(opts=PrintOptions(), sheets=None, w=180.0, h=120.0):
    sheets = sheets or [PrintSheet("Layer 1 of 2", "#aabbcc", SQUARE),
                        PrintSheet("Layer 2 of 2", "#112233", RING)]
    data = build_print_pdf(sheets, w, h, "M2 2L4 2L4 4Z", opts,
                           [(s.color, s.paint_d) for s in sheets], "#ffffff", title="Test")
    return data, pypdf.PdfReader(io.BytesIO(data))


def test_pdf_has_cover_plus_pages_per_sheet_at_true_size():
    data, r = _pdf()
    assert data.startswith(b"%PDF-1.4") and data.rstrip().endswith(b"%%EOF")
    assert len(r.pages) == 1 + 2  # 180 x 120 fits one A4 page
    pw, ph = PAPERS_MM["a4"][::-1]  # landscape
    for p in r.pages:
        assert float(p.mediabox.width) == pytest.approx(pw * PT_PER_MM, abs=0.01)
        assert float(p.mediabox.height) == pytest.approx(ph * PT_PER_MM, abs=0.01)
    cover = r.pages[0].extract_text()
    assert "print at 100 %" in cover and "50 mm" in cover
    assert "Layer 1 of 2 · #aabbcc · page 2" in cover
    assert "Layer 2 of 2 · #112233 · page 3" in cover
    assert "Layer 2 of 2 · #112233" in r.pages[2].extract_text()


def _forms(page):
    xo = page["/Resources"]["/XObject"]
    return {name: xo[name].get_object().get_data().decode() for name in xo}


def test_each_sheet_is_one_form_with_the_exact_geometry():
    _, r = _pdf()
    forms = _forms(r.pages[0])
    # the map reuses the sheets' forms (same path, same fill), so two forms in all
    assert sorted(forms.values()) == sorted([path_ops(SQUARE) + "\nf*", path_ops(RING) + "\nf*"])
    for p in r.pages[1:]:
        content = p.get_contents().get_data().decode()
        assert content.count(" Do") == 1


def test_ink_saver_strokes_the_sheets_and_fills_the_map():
    _, r = _pdf(PrintOptions(ink_saver=True))
    forms = sorted(_forms(r.pages[0]).values())
    assert path_ops(SQUARE) + "\nS" in forms and path_ops(SQUARE) + "\nf*" in forms
    assert "Ink saver" in r.pages[0].extract_text()


def test_tiled_pages_are_labelled_and_have_trim_guides():
    opts = PrintOptions(paper="a4", orientation="portrait", overlap_mm=10)
    lay = plan_pages(500, 400, opts)
    assert lay.pages == 6
    _, r = _pdf(opts, w=500, h=400)
    assert len(r.pages) == 1 + 2 * 6
    texts = [p.extract_text() for p in r.pages[1:7]]
    assert [f"page {t.label} ({i + 1} of 6)" in s for i, (t, s) in enumerate(zip(lay.tiles, texts))] \
        == [True] * 6
    a1 = r.pages[1].get_contents().get_data().decode()
    assert "[2 1.5] 0 d" in a1  # dashed trim lines
    assert "Assembling" in r.pages[0].extract_text()


def test_no_guides_without_overlap():
    _, r = _pdf(PrintOptions(orientation="portrait", overlap_mm=0), w=500, h=400)
    assert "[2 1.5] 0 d" not in r.pages[1].get_contents().get_data().decode()


def test_text_is_winansi_safe():
    _, r = _pdf(sheets=[PrintSheet("Layer (1) \\ – ok", "#000000", SQUARE)])
    assert "Layer (1) \\ – ok" in r.pages[1].extract_text()


# ------------------------------------------------------------------------- pipeline + API
def test_pipeline_pdf_uses_the_preview_geometry():
    pipe = Pipeline(photo_like())
    params = Params(width_mm=150, touchup_sheets=False)
    res = pipe.process(params)
    name, data = pipe.export_pdf(params, PrintOptions())
    assert name == "stencils-a4.pdf"
    r = pypdf.PdfReader(io.BytesIO(data))
    assert len(r.pages) == 1 + len(res.layers)
    forms = set(_forms(r.pages[0]).values())
    for layer in res.layers:
        assert path_ops(layer.paint_d) + "\nf*" in forms

    name, data = pipe.export_pdf(params, PrintOptions(paper="letter"), index=1)
    assert name.startswith("layer-2-") and name.endswith("-letter.pdf")
    assert len(pypdf.PdfReader(io.BytesIO(data)).pages) == 2
    with pytest.raises(IndexError):
        pipe.export_pdf(params, PrintOptions(), index=9)
    with pytest.raises(ValueError):
        pipe.export_pdf(Params(width_mm=150, layers_enabled=[False] * 4), PrintOptions())


@pytest.fixture(scope="module")
def client():
    return TestClient(app)


@pytest.fixture(scope="module")
def image_id(client):
    r = client.post("/api/image", files={"file": ("a.png", png_bytes(photo_like()), "image/png")})
    return r.json()["image_id"]


def test_api_pdf_export(client, image_id):
    body = {"image_id": image_id, "params": {"width_mm": 500, "touchup_sheets": False},
            "format": "pdf",
            "print_options": {"paper": "a3", "overlap_mm": 15}}
    r = client.post("/api/export", json=body)
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "application/pdf"
    assert 'filename="stencils-a3.pdf"' in r.headers["content-disposition"]
    lay = plan_pages(530, 500 * 400 / 600 + 30, PrintOptions(paper="a3", overlap_mm=15))
    assert len(pypdf.PdfReader(io.BytesIO(r.content)).pages) == 1 + 4 * lay.pages

    r = client.post("/api/export", json={**body, "layer": 3})
    assert r.status_code == 200 and "layer-4-" in r.headers["content-disposition"]
    assert client.post("/api/export", json={**body, "layer": 7}).status_code == 404
    off = {**body, "params": {"layers_enabled": [False] * 4}}
    assert client.post("/api/export", json=off).status_code == 400


@pytest.mark.parametrize("opts", [{"paper": "a5"}, {"overlap_mm": 31}, {"page_margin_mm": 1},
                                  {"orientation": "sideways"}])
def test_api_pdf_rejects_bad_options(client, image_id, opts):
    r = client.post("/api/export", json={"image_id": image_id, "format": "pdf",
                                         "print_options": opts})
    assert r.status_code == 422
