import io
import re
import time
import zipfile
import xml.etree.ElementTree as ET

import numpy as np
import pytest
from svgelements import Path

from stencil.export import build_layer_svg, build_zip, registration_marks_d
from stencil.trace import trace_mask

SVG_NS = "{http://www.w3.org/2000/svg}"


def _square_mask():
    # 20 mm square at (10,10) mm on a 40x40 mm canvas, px_per_mm = 10
    m = np.zeros((400, 400), dtype=bool)
    m[100:300, 100:300] = True
    return m


def _bbox(d):
    return Path(d).bbox()


def test_trace_square_mm():
    d = trace_mask(_square_mask(), px_per_mm=10, curve_smoothness=1.0)
    x0, y0, x1, y1 = _bbox(d)
    assert x0 == pytest.approx(10, abs=0.3)
    assert y0 == pytest.approx(10, abs=0.3)
    assert x1 == pytest.approx(30, abs=0.3)
    assert y1 == pytest.approx(30, abs=0.3)


def test_trace_offset():
    d = trace_mask(_square_mask(), px_per_mm=10, curve_smoothness=1.0, offset_mm=(15, 15))
    x0, y0, x1, y1 = _bbox(d)
    assert (x0, y0, x1, y1) == pytest.approx((25, 25, 45, 45), abs=0.3)


def test_trace_y_down_non_square():
    # rectangle near the top-left of a wide mask: checks y is not flipped
    m = np.zeros((100, 200), dtype=bool)
    m[10:30, 20:120] = True  # rows 10..30 -> y 1..3 mm, cols 20..120 -> x 2..12 mm
    d = trace_mask(m, px_per_mm=10, curve_smoothness=0.0)
    assert _bbox(d) == pytest.approx((2, 1, 12, 3), abs=0.3)


def test_trace_edge_touching():
    m = np.zeros((50, 50), dtype=bool)
    m[:, :25] = True
    d = trace_mask(m, px_per_mm=5, curve_smoothness=1.0)
    assert _bbox(d) == pytest.approx((0, 0, 5, 10), abs=0.3)


def test_trace_ring_has_hole():
    yy, xx = np.mgrid[0:300, 0:300]
    r = np.hypot(yy - 150, xx - 150)
    ring = (r < 120) & (r > 60)
    d = trace_mask(ring, px_per_mm=10, curve_smoothness=1.0)
    assert len(re.findall(r"[Mm]", d)) >= 2


def test_trace_empty():
    assert trace_mask(np.zeros((50, 80), dtype=bool), px_per_mm=10, curve_smoothness=1.0) == ""


def test_trace_absolute_commands_only():
    d = trace_mask(_square_mask(), px_per_mm=10, curve_smoothness=1.0)
    assert not re.search(r"[a-y]", d)  # no relative commands


def test_trace_performance():
    from PIL import Image, ImageFilter

    # blurred noise -> ~1000 organic blobs with holes: a harsh "complex" 1500x1000 mask
    rng = np.random.default_rng(0)
    noise = Image.fromarray((rng.random((1000, 1500)) * 255).astype(np.uint8))
    mask = np.array(noise.filter(ImageFilter.GaussianBlur(4))) > 128
    trace_mask(mask, px_per_mm=6, curve_smoothness=1.0)  # warm up
    t = time.perf_counter()
    d = trace_mask(mask, px_per_mm=6, curve_smoothness=1.0)
    elapsed = time.perf_counter() - t
    assert d
    assert elapsed < 0.25, f"trace took {elapsed:.3f}s"


def test_trace_missing_potrace(monkeypatch):
    import stencil.trace as tr

    monkeypatch.setattr(tr, "_find_potrace", lambda: None)
    with pytest.raises(RuntimeError, match="potrace"):
        tr.trace_mask(_square_mask(), px_per_mm=10, curve_smoothness=1.0)


def test_layer_svg_dimensions():
    paint = trace_mask(_square_mask(), px_per_mm=10, curve_smoothness=1.0, offset_mm=(15, 15))
    svg = build_layer_svg(paint, 200, 100, 15, layer_index=0, color_hex="#ff0000")
    root = ET.fromstring(svg)
    assert root.get("width") == "230mm"
    assert root.get("height") == "130mm"
    assert root.get("viewBox") == "0 0 230 130"
    assert root.get("data-color") == "#ff0000"
    assert root.find(f"{SVG_NS}title").text == "Layer 1 #ff0000"
    reg = root.find(f".//{SVG_NS}g[@id='registration']/{SVG_NS}path")
    assert len(re.findall(r"M", reg.get("d"))) == 4
    cuts = root.find(f".//{SVG_NS}g[@id='cuts']/{SVG_NS}path")
    assert cuts.get("fill-rule") == "evenodd"
    assert cuts.get("d") == paint
    rect = root.find(f"{SVG_NS}rect")
    assert rect.get("fill") == "none"
    assert float(rect.get("width")) == 230 and float(rect.get("height")) == 130


def test_layer_svg_empty_paint():
    svg = build_layer_svg("", 50, 50, 10, layer_index=2, color_hex="#000000")
    root = ET.fromstring(svg)
    assert root.find(f".//{SVG_NS}g[@id='cuts']") is not None


def test_registration_marks_geometry():
    d = registration_marks_d(230, 130, 15)
    p = Path(d)
    subs = list(p.as_subpaths())
    assert len(subs) == 4
    boxes = sorted(tuple(round(v, 3) for v in Path(s).bbox()) for s in subs)
    assert boxes == sorted([
        (3.5, 3.5, 11.5, 11.5),
        (218.5, 3.5, 226.5, 11.5),
        (3.5, 118.5, 11.5, 126.5),
        (218.5, 118.5, 226.5, 126.5),
    ])


def test_build_zip():
    files = {"layer1.svg": "<svg>a</svg>", "layer2.svg": "<svg>bé</svg>"}
    data = build_zip(files)
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        assert sorted(z.namelist()) == sorted(files)
        for name, content in files.items():
            assert z.read(name).decode("utf-8") == content


def _mark_boxes(d):
    return [Path(s).bbox() for s in Path(d).as_subpaths()]


def test_registration_marks_margin_8():
    W, H = 216, 116
    d = registration_marks_d(W, H, 8)
    boxes = _mark_boxes(d)
    assert len(boxes) == 4
    for x0, y0, x1, y1 in boxes:
        assert x1 - x0 == pytest.approx(4) and y1 - y0 == pytest.approx(4)
        assert x0 >= 2 - 1e-9 and y0 >= 2 - 1e-9
        assert x1 <= W - 2 + 1e-9 and y1 <= H - 2 + 1e-9
    # arm width = span / 4 = 1
    xs = sorted({round(float(v), 3) for v in re.findall(r"[ML]([-\d.]+) ", d)})
    assert 3.5 in xs and 4.5 in xs


def test_registration_marks_margin_6_none():
    assert registration_marks_d(212, 112, 6) == ""
    svg = build_layer_svg("", 200, 100, 6, layer_index=0, color_hex="#000000")
    ET.fromstring(svg)  # still valid XML
