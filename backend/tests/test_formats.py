"""More export formats: combined SVG, DXF (R12) and PNG at a DPI."""
import io
import math
import xml.etree.ElementTree as ET
import zipfile

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from stencil.api import app
from stencil.formats import (
    FLATTEN_TOL_MM,
    PNG_TOO_LARGE,
    Sheet,
    build_combined_svg,
    build_dxf,
    build_png,
    flatten,
    png_size,
)
from stencil.params import Params
from stencil.pipeline import NoTouchup, Pipeline

from test_api import png_bytes
from test_pipeline import photo_like, ring_with_dark_arc

SVG = "{http://www.w3.org/2000/svg}"
INK = "{http://www.inkscape.org/namespaces/inkscape}"


# ---------------------------------------------------------------------------- flatten
def test_flatten_lines_and_closing():
    polys = flatten("M0 0L10 0L10 10L0 10L0 0ZM20 20l5 0l0 5z")
    assert polys == [[(0, 0), (10, 0), (10, 10), (0, 10)], [(20, 20), (25, 20), (25, 25)]]


def test_flatten_curves_stay_within_tolerance():
    # quarter circle of radius 50 as one cubic (kappa approximation)
    k = 0.5522847498 * 50
    (poly,) = flatten(f"M50 0C50 {k} {k} 50 0 50L0 0Z")
    chain = poly[:-1]  # (50, 0), the flattened arc ... (0, 50); drop the corner (0, 0)
    assert len(chain) > 10
    p0, p1, p2, p3 = (50, 0), (50, k), (k, 50), (0, 50)
    ts = np.linspace(0, 1, 2001)
    u = 1 - ts
    curve = np.stack([u**3 * p0[i] + 3 * u * u * ts * p1[i] + 3 * u * ts * ts * p2[i] + ts**3 * p3[i]
                      for i in (0, 1)], 1)

    def seg_dist(pt, a, b):
        ab, ap = np.subtract(b, a), np.subtract(pt, a)
        t = np.clip(np.dot(ap, ab) / np.dot(ab, ab), 0, 1)
        return float(np.hypot(*(ap - t * ab)))

    worst = max(min(seg_dist(c, chain[i], chain[i + 1]) for i in range(len(chain) - 1))
                for c in curve[::20])
    assert worst <= FLATTEN_TOL_MM * 1.01


# ---------------------------------------------------------------------------- DXF
def dxf_pairs(text: str) -> list[tuple[str, str]]:
    lines = text.split("\r\n")
    assert lines[-1] == ""
    lines = lines[:-1]
    assert len(lines) % 2 == 0
    return [(lines[i].strip(), lines[i + 1]) for i in range(0, len(lines), 2)]


def dxf_polylines(text: str) -> list[tuple[str, bool, list[tuple[float, float]]]]:
    """(layer, closed, vertices) of every POLYLINE in ENTITIES."""
    pairs = dxf_pairs(text)
    start = pairs.index(("2", "ENTITIES"))
    out, cur, ent = [], None, None
    for code, val in pairs[start + 1:]:
        if code == "0":
            ent = val
            if val == "POLYLINE":
                cur = {"layer": None, "flags": 0, "pts": []}
                out.append(cur)
            elif val == "VERTEX":
                cur["pts"].append([None, None])
            elif val in ("SEQEND", "ENDSEC"):
                if val == "ENDSEC":
                    break
        elif ent == "POLYLINE" and code == "8":
            cur["layer"] = val
        elif ent == "POLYLINE" and code == "70":
            cur["flags"] = int(val)
        elif ent == "VERTEX" and code in ("10", "20"):
            cur["pts"][-1][0 if code == "10" else 1] = float(val)
    return [(p["layer"], bool(p["flags"] & 1), [tuple(v) for v in p["pts"]]) for p in out]


def test_dxf_is_r12_in_mm_with_y_up():
    text = build_dxf("M10 5L20 5L20 15Z", 100, 50, margin=15)
    pairs = dxf_pairs(text)
    assert pairs[:4] == [("0", "SECTION"), ("2", "HEADER"), ("9", "$ACADVER"), ("1", "AC1009")]
    assert pairs[-1] == ("0", "EOF")
    polys = dxf_polylines(text)
    cut = [p for p in polys if p[0] == "CUT"]
    assert cut == [("CUT", True, [(10, 45), (20, 45), (20, 35)])]  # flipped about the sheet
    (frame,) = [p for p in polys if p[0] == "FRAME"]
    assert frame[2] == [(0, 50), (100, 50), (100, 0), (0, 0)]
    assert len([p for p in polys if p[0] == "MARKS"]) == 4
    assert all(closed for _, closed, _ in polys)


def test_dxf_has_one_polyline_per_subpath_of_a_traced_layer():
    pipe = Pipeline(photo_like())
    res = pipe.process(Params(width_mm=150))
    layer = res.layers[2]
    text = build_dxf(layer.paint_d, res.sheet_w_mm, res.sheet_h_mm, res.margin_mm)
    cut = [pts for name, _, pts in dxf_polylines(text) if name == "CUT"]
    assert len(cut) == layer.paint_d.count("M") > 0
    xs = [x for pts in cut for x, _ in pts]
    ys = [y for pts in cut for _, y in pts]
    m = res.margin_mm
    assert min(xs) >= m - 0.01 and max(xs) <= res.sheet_w_mm - m + 0.01
    assert min(ys) >= m - 0.01 and max(ys) <= res.sheet_h_mm - m + 0.01


# ---------------------------------------------------------------------------- PNG
def test_png_true_size_even_odd_and_frame():
    d = "M10 10L40 10L40 40L10 40ZM20 20L30 20L30 30L20 30Z"  # square with a square hole
    data = build_png(d, 50, 50, margin=5, dpi=254)  # 10 px per mm
    im = Image.open(io.BytesIO(data))
    assert im.size == (500, 500) and im.mode == "L"
    assert [round(v) for v in im.info["dpi"]] == [254, 254]
    a = np.asarray(im)
    assert a[150, 150] == 0  # in the ring: cut
    assert a[250, 250] == 255  # in the hole: card
    assert a[50, 250] == 255  # outside: card
    assert a[0, 250] == 0 and a[250, -1] == 0  # sheet outline
    assert set(np.unique(a)) <= {0, 255}  # hard edges only


def test_png_area_matches_the_cut_area():
    pipe = Pipeline(photo_like())
    res = pipe.process(Params(width_mm=150))
    layer = res.layers[1]
    dpi = 300
    a = np.asarray(Image.open(io.BytesIO(
        build_png(layer.paint_d, res.sheet_w_mm, res.sheet_h_mm, res.margin_mm, dpi))))
    s = dpi / 25.4
    m0, m1 = round(res.margin_mm * s) + 2, round(res.margin_mm * s) - 2
    inner = a[m0:a.shape[0] - m0, m0:a.shape[1] - m0]  # image area: no marks or frame
    black_mm2 = (inner == 0).sum() / (s * s)
    assert black_mm2 == pytest.approx(layer.cut_area_mm2, rel=0.03)


def test_png_refuses_huge_sizes():
    assert png_size(1000, 1000, 600) == (23622, 23622)
    with pytest.raises(ValueError, match="DPI"):
        build_png("", 1000, 1000, 15, 600)
    assert "megapixels" in PNG_TOO_LARGE


# ---------------------------------------------------------------------------- combined SVG
def test_combined_svg_has_one_aligned_group_per_sheet():
    sheets = [Sheet("layer-1-ffffff", "Layer 1 #ffffff", 0, "#ffffff", "M20 20L30 20L30 30Z"),
              Sheet("layer-2-000000", "Layer 2 #000000", 1, "#000000", "M40 40L50 40L50 50Z"),
              Sheet("layer-2-000000-touchup", "Layer 2 touch-up #000000", 1, "#000000",
                    "M41 41L42 41L42 42Z", touchup=True)]
    root = ET.fromstring(build_combined_svg(sheets, 120, 80, 15, "Stencil, 2 layers"))
    assert root.get("width") == "120mm" and root.get("viewBox") == "0 0 120 80"
    groups = root.findall(f"{SVG}g")
    assert [g.get("id") for g in groups] == ["layer-1", "layer-2", "layer-2-touchup"]
    assert [g.get(f"{INK}label") for g in groups] == [s.label for s in sheets]
    assert all(g.get(f"{INK}groupmode") == "layer" for g in groups)
    assert groups[2].get("data-touchup") == "true"
    for g, s in zip(groups, sheets):
        rect = g.find(f"{SVG}rect")
        assert (rect.get("width"), rect.get("height"), rect.get("fill")) == ("120", "80", "none")
        paths = g.findall(f"{SVG}path")
        assert paths[0].get("d") == s.paint_d and paths[0].get("fill") == s.color
        assert len(paths) == 2  # cuts + registration marks


# ---------------------------------------------------------------------------- pipeline
def test_export_file_formats_match_the_svgs():
    pipe = Pipeline(ring_with_dark_arc())
    params = Params(num_layers=3, tone_cuts=[1 / 3, 2 / 3], pre_blur_mm=0,
                    layers_enabled=[True, True, False])  # layer 2 gets a touch-up sheet
    svgs = pipe.export_svgs(params)
    stems = [n[:-4] for n in svgs]
    assert stems[2].endswith("-touchup")

    name, body, media = pipe.export_file(params, "dxf")
    assert (name, media) == ("stencils-dxf.zip", "application/zip")
    assert zipfile.ZipFile(io.BytesIO(body)).namelist() == [s + ".dxf" for s in stems]

    name, body, _ = pipe.export_file(params, "png", dpi=150)
    assert name == "stencils-png-150dpi.zip"
    assert zipfile.ZipFile(io.BytesIO(body)).namelist() == [s + "-150dpi.png" for s in stems]

    name, body, media = pipe.export_file(params, "combined_svg")
    assert (name, media) == ("stencils-combined.svg", "image/svg+xml")
    root = ET.fromstring(body)
    assert [g.get("id") for g in root.findall(f"{SVG}g")] == ["layer-1", "layer-2",
                                                              "layer-2-touchup"]

    name, body, media = pipe.export_file(params, "dxf", index=1, touchup=True)
    assert name == stems[2] + ".dxf" and media == "application/dxf"
    name, body, media = pipe.export_file(params, "png", index=2)  # disabled layer: still allowed
    assert name.startswith("layer-3-") and media == "image/png"
    with pytest.raises(NoTouchup):
        pipe.export_file(params, "png", index=0, touchup=True)
    with pytest.raises(IndexError):
        pipe.export_file(params, "dxf", index=3)
    with pytest.raises(ValueError):
        pipe.export_file(params, "combined_svg", index=0)
    with pytest.raises(ValueError):
        pipe.export_file(params.model_copy(update={"layers_enabled": [False] * 3}),
                         "combined_svg")


# ---------------------------------------------------------------------------- API
@pytest.fixture(scope="module")
def client():
    return TestClient(app)


@pytest.fixture(scope="module")
def image_id(client):
    r = client.post("/api/image", files={"file": ("a.png", png_bytes(photo_like()), "image/png")})
    return r.json()["image_id"]


@pytest.mark.parametrize("fmt,layer,ctype,fname", [
    ("combined_svg", None, "image/svg+xml", "stencils-combined.svg"),
    ("dxf", None, "application/zip", "stencils-dxf.zip"),
    ("png", None, "application/zip", "stencils-png-300dpi.zip"),
    ("dxf", 1, "application/dxf", "layer-2-"),
    ("png", 1, "image/png", "layer-2-"),
])
def test_api_export_formats(client, image_id, fmt, layer, ctype, fname):
    r = client.post("/api/export", json={"image_id": image_id, "format": fmt, "layer": layer,
                                         "params": {"width_mm": 120}})
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith(ctype)
    assert f'filename="{fname}' in r.headers["content-disposition"]


def test_api_export_format_errors(client, image_id):
    def post(**kw):
        return client.post("/api/export", json={"image_id": image_id, "params": {}, **kw})

    assert post(format="dxf", layer=9).status_code == 404
    assert post(format="png", dpi=50).status_code == 422
    assert post(format="png", dpi=1201).status_code == 422
    r = post(format="png", dpi=1200, params={"width_mm": 1000})
    assert r.status_code == 400 and "DPI" in r.json()["detail"]
    r = post(format="combined_svg", params={"layers_enabled": [False] * 4})
    assert r.status_code == 400 and r.json()["detail"] == "no layer is enabled"
    assert post(format="combined_svg", layer=0).status_code == 400
    assert post(format="eps").status_code == 422
