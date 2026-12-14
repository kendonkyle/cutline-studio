import time

import numpy as np
import pytest
from svgelements import Path

from stencil.params import Params
from stencil.pipeline import LayerResult, Pipeline, ProcessResult


def photo_like(w=600, h=400):
    """Radial gradient (light centre) with a dark ring."""
    yy, xx = np.mgrid[:h, :w].astype(np.float32)
    cx, cy = w / 2, h / 2
    r = np.hypot(xx - cx, yy - cy) / np.hypot(cx, cy)
    lum = 230 - 180 * r
    ring = (np.abs(np.hypot(xx - cx, yy - cy) - h * 0.3) < h * 0.04)
    lum[ring] = 20
    g = np.clip(lum, 0, 255).astype(np.uint8)
    return np.dstack([g, (g * 0.9).astype(np.uint8), (g * 0.8).astype(np.uint8)])


def busy_photo(w=1500, h=1000, seed=1):
    """Gradients + noise + shapes: closer to a real photo for the perf budget."""
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[:h, :w].astype(np.float32)
    base = 40 + 180 * (xx / w) * (0.6 + 0.4 * np.sin(yy / 90.0))
    base += 30 * np.sin(np.hypot(xx - w * 0.3, yy - h * 0.6) / 25.0)
    img = np.dstack([base, base * 0.85 + 20, base * 0.7 + 30])
    import cv2

    for _ in range(40):
        c = tuple(int(v) for v in rng.integers(0, 255, 3))
        if rng.random() < 0.5:
            cv2.circle(img, tuple(int(v) for v in (rng.integers(0, w), rng.integers(0, h))),
                       int(rng.integers(10, 120)), c, int(rng.choice([-1, 3, 8])))
        else:
            p1 = (int(rng.integers(0, w)), int(rng.integers(0, h)))
            p2 = (int(rng.integers(0, w)), int(rng.integers(0, h)))
            cv2.rectangle(img, p1, p2, c, int(rng.choice([-1, 2, 6])))
    img += rng.normal(0, 12, img.shape)
    return np.clip(img, 0, 255).astype(np.uint8)


@pytest.fixture(scope="module")
def pipe():
    return Pipeline(photo_like())


def test_process_defaults(pipe):
    res = pipe.process(Params())
    assert isinstance(res, ProcessResult)
    assert len(res.layers) == 4
    assert all(isinstance(l, LayerResult) for l in res.layers)
    assert res.margin_mm == 15
    assert res.image_w_mm == pytest.approx(250)
    assert res.image_h_mm == pytest.approx(250 * 400 / 600, abs=0.5)
    assert res.sheet_w_mm == pytest.approx(res.image_w_mm + 30)
    assert res.sheet_h_mm == pytest.approx(res.image_h_mm + 30)
    assert res.px_per_mm == pytest.approx(600 / 250)
    assert res.layers[0].paint_d
    assert len(res.tone_cuts) == 3 and len(res.auto_colors) == 4
    for key in ("resize", "separate", "cleanup", "bridges", "trace", "total"):
        assert key in res.timing_ms
    # paths are in sheet coordinates: inside [margin, margin + image]
    x0, y0, x1, y1 = Path(res.layers[0].paint_d).bbox()
    assert x0 >= 15 - 0.01 and y0 >= 15 - 0.01
    assert x1 <= 15 + 250 + 0.01 and y1 <= 15 + res.image_h_mm + 0.01
    assert [l.index for l in res.layers] == [0, 1, 2, 3]
    assert [l.color for l in res.layers] == res.auto_colors
    assert all(l.enabled for l in res.layers)


def test_hidden_bridges_lower_layers(pipe):
    res = pipe.process(Params())
    for l in res.layers[:-1]:
        assert l.islands_bridged == l.islands_found
        if l.visible_bridge_mm2 > 0:
            assert l.bridges_d and l.visible_bridges_d
    # The dark ring makes an island in a light layer: it gets bridged, hidden by a later layer
    assert any(l.islands_found > 0 for l in res.layers[:-1])
    assert all(not w.endswith("could not be bridged.") for w in res.warnings)


def test_colour_change_uses_cache():
    p = Pipeline(photo_like())
    base = Params(layers_enabled=[True, False, True, True])
    p.process(base)
    heavy = dict(p.stage_calls)
    t0 = time.perf_counter()
    res = p.process(base.model_copy(update={
        "layer_colors": ["#ff0000", "#00ff00", "#0000ff", "#000000"],
    }))
    dt = time.perf_counter() - t0
    assert p.stage_calls == heavy  # nothing heavy recomputed
    assert dt < 0.05
    assert [l.color for l in res.layers] == ["#ff0000", "#00ff00", "#0000ff", "#000000"]
    assert [l.enabled for l in res.layers] == [True, False, True, True]


def test_bridge_change_skips_separation_and_cleanup():
    p = Pipeline(photo_like())
    p.process(Params())
    before = dict(p.stage_calls)
    p.process(Params(bridge_mm=3.0))
    assert p.stage_calls["separate"] == before["separate"]
    assert p.stage_calls["cleanup"] == before["cleanup"]
    assert p.stage_calls["bridges"] > before["bridges"]


def test_wrong_length_inputs_fall_back(pipe):
    res = pipe.process(Params(num_layers=3, tone_cuts=[0.2, 0.4, 0.6],
                              layer_colors=["#000000"], layers_enabled=[False]))
    assert len(res.layers) == 3 and len(res.tone_cuts) == 2
    assert [l.color for l in res.layers] == res.auto_colors
    assert all(l.enabled for l in res.layers)


def test_mat_warning(pipe):
    mat = "does not fit a ScanNCut mat (305×305 or 305×610 mm)."
    # 430x297 fits the 305x610 mat rotated, so no warning
    res = pipe.process(Params(width_mm=400))
    assert not any(mat in w for w in res.warnings)
    res = pipe.process(Params(width_mm=700))
    assert res.warnings[0] == "Sheet 730×497 mm does not fit a ScanNCut mat (305×305 or 305×610 mm)."
    res = pipe.process(Params(width_mm=200))
    assert not any(mat in w for w in res.warnings)


def test_process_uniform_image():
    p = Pipeline(np.full((300, 400, 3), 128, np.uint8))
    res = p.process(Params())
    assert len(res.layers) == 4
    assert not any("island" in w or "bridge" in w for w in res.warnings)


def test_export_svgs(pipe):
    files = pipe.export_svgs(Params(preview_max_px=400, touchup_sheets=False))
    assert len(files) == 4
    res = pipe.process(Params(preview_max_px=400))
    for i, l in enumerate(res.layers):
        name = f"layer-{i + 1}-{l.color[1:]}.svg"
        assert name in files and files[name].startswith("<?xml")
        assert 'width="280mm"' in files[name]
    files = pipe.export_svgs(Params(preview_max_px=400, layers_enabled=[False, True, True, True],
                                    touchup_sheets=False))
    assert len(files) == 3 and not any(n.startswith("layer-1-") for n in files)


def _svg_cut_and_color(svg: str) -> tuple[str, str]:
    import xml.etree.ElementTree as ET

    ns = "{http://www.w3.org/2000/svg}"
    root = ET.fromstring(svg)
    path = root.find(f".//{ns}g[@id='cuts']/{ns}path")
    return ("" if path is None else path.get("d")), root.get("data-color")


@pytest.mark.parametrize("mode", ["photo", "graphic"])
def test_export_equals_preview(mode):
    p = Pipeline(busy_photo(900, 600))
    params = Params(mode=mode, preview_max_px=450)  # image is downscaled for the preview
    res = p.process(params)
    before = dict(p.stage_calls)
    files = p.export_svgs(params)
    assert p.stage_calls == before  # export reuses the preview computation
    by_layer, touchups = {}, {}
    for name, svg in files.items():
        target = touchups if name.endswith("-touchup.svg") else by_layer
        target[int(name.split("-")[1]) - 1] = _svg_cut_and_color(svg)
    assert sorted(by_layer) == [0, 1, 2, 3]
    assert sorted(touchups) == [l.index for l in res.layers if l.touchup_d]
    for l in res.layers:
        d, color = by_layer[l.index]
        assert d == l.paint_d
        assert color == l.color
        name, svg = p.export_layer(params, l.index)
        assert _svg_cut_and_color(svg) == (l.paint_d, l.color)
        if l.touchup_d:
            assert touchups[l.index] == (l.touchup_d, l.color)
            name, svg = p.export_layer(params, l.index, touchup=True)
            assert name.endswith("-touchup.svg") and 'data-touchup="true"' in svg
            assert _svg_cut_and_color(svg) == (l.touchup_d, l.color)


def test_params_has_no_export_max_px():
    assert "export_max_px" not in Params.model_fields


def ring_with_dark_arc(w=600, h=400):
    """Light background, a mid-tone ring around a light disc, part of the ring dark.

    With 3 layers (cuts 1/3, 2/3) layer 2's paint is the ring, which leaves the inner disc
    as an island; the cheapest bridge crosses the dark arc, hidden only by layer 3.
    """
    yy, xx = np.mgrid[:h, :w].astype(np.float32)
    r = np.hypot(xx - w / 2, yy - h / 2)
    ang = np.degrees(np.arctan2(yy - h / 2, xx - w / 2))
    g = np.full((h, w), 240, np.float32)
    ring = np.abs(r - 120) < 18
    g[ring] = 128
    g[ring & (np.abs(ang) < 25)] = 20
    g = g.astype(np.uint8)
    return np.dstack([g, g, g])


def test_disabled_darker_layer_does_not_hide_bridges():
    p = Pipeline(ring_with_dark_arc())
    base = Params(num_layers=3, tone_cuts=[1 / 3, 2 / 3], pre_blur_mm=0)
    res = p.process(base)
    mid = res.layers[1]
    assert mid.islands_found >= 1 and mid.islands_bridged == mid.islands_found
    assert mid.visible_bridge_mm2 == 0  # hidden under the dark arc (layer 3)
    before = dict(p.stage_calls)

    off = p.process(base.model_copy(update={"layers_enabled": [True, True, False]}))
    assert p.stage_calls["separate"] == before["separate"]
    assert p.stage_calls["cleanup"] == before["cleanup"]
    assert p.stage_calls["bridges"] == before["bridges"] + 1
    assert off.layers[1].visible_bridge_mm2 > 0
    assert any(w.startswith("Layer 2:") and "visible" in w for w in off.warnings)
    assert not any(w.startswith("Layer 3:") for w in off.warnings)

    # toggling back is a cache hit
    again = p.process(base)
    assert p.stage_calls["bridges"] == before["bridges"] + 1
    assert again.layers[1].visible_bridge_mm2 == mid.visible_bridge_mm2


def test_identical_layers_warning():
    img = np.zeros((300, 400, 3), np.uint8)
    img[:, 200:] = 220  # only two tones, four layers
    p = Pipeline(img)
    res = p.process(Params(num_layers=4, pre_blur_mm=0))
    ident = [w for w in res.warnings if "identical" in w]
    assert ident, res.warnings
    for w in ident:
        assert w.endswith("— the image has fewer distinct tones than layers. Try fewer layers.")
        assert w.startswith("Layers ")
    assert len(ident) == len(set(ident))
    # disabled layers are skipped
    res = p.process(Params(num_layers=4, pre_blur_mm=0, layers_enabled=[True, True, False, False]))
    for w in res.warnings:
        assert "3" not in w.split("—")[0] and "4" not in w.split("—")[0]


def test_identical_layers_warning_text():
    img = np.zeros((300, 400, 3), np.uint8)
    img[:, 200:] = 220
    res = Pipeline(img).process(Params(num_layers=3, tone_cuts=[0.3, 0.6]))
    # classes: 220/255 -> 0, 0 -> 2; class 1 empty -> layers 2 and 3 identical
    assert ("Layers 2 and 3 are identical — the image has fewer distinct tones than layers. "
            "Try fewer layers.") in res.warnings


def test_busy_photo_under_budget():
    p = Pipeline(busy_photo())
    t0 = time.perf_counter()
    res = p.process(Params())
    first = time.perf_counter() - t0
    t0 = time.perf_counter()
    p.process(Params(layer_colors=["#111111"] * 4))
    colour = time.perf_counter() - t0
    print(f"\nbusy 1500x1000 first={first * 1000:.0f} ms colour-only={colour * 1000:.1f} ms "
          f"stages={res.timing_ms}")
    assert first < 3.0  # budget is 1.5 s; generous for loaded CI machines
    assert colour < 0.05


def dark_disc(w=600, h=400):
    """White image with one dark disc (radius 80 px) in the middle."""
    img = np.full((h, w, 3), 255, np.uint8)
    yy, xx = np.mgrid[:h, :w]
    img[(yy - h // 2) ** 2 + (xx - w // 2) ** 2 <= 80 ** 2] = 20
    return img


def test_invert_layer_swaps_cut_and_card():
    pipe = Pipeline(dark_disc())
    base = Params(num_layers=2, width_mm=200, pre_blur_mm=0, smooth_mm=0)
    normal = pipe.process(base).layers[1]
    inv_params = base.model_copy(update={"layers_inverted": [False, True]})
    inv = pipe.process(inv_params).layers[1]
    assert normal.inverted is False and inv.inverted is True
    # normal: only the disc is cut; inverted: everything but the disc is cut
    disc_mm2 = np.pi * (80 * 200 / 600) ** 2
    image_mm2 = 200 * (400 * 200 / 600)
    assert abs(normal.cut_area_mm2 - disc_mm2) / disc_mm2 < 0.05
    assert abs(inv.cut_area_mm2 - (image_mm2 - disc_mm2)) / image_mm2 < 0.05
    # the disc becomes a floating card island and must be bridged to the margin
    assert inv.islands_found >= 1 and inv.islands_bridged == inv.islands_found


def test_invert_reuses_separation_cache():
    pipe = Pipeline(dark_disc())
    p = Params(num_layers=2, width_mm=200)
    pipe.process(p)
    calls = dict(pipe.stage_calls)
    pipe.process(p.model_copy(update={"layers_inverted": [False, True]}))
    assert pipe.stage_calls["separate"] == calls["separate"]
    assert pipe.stage_calls["cleanup"] == calls["cleanup"] + 1


def test_invert_wrong_length_ignored():
    pipe = Pipeline(dark_disc())
    p = Params(num_layers=2, width_mm=200, layers_inverted=[True, True, True])
    assert [l.inverted for l in pipe.process(p).layers] == [False, False]


def test_inverted_export_matches_preview():
    pipe = Pipeline(dark_disc())
    p = Params(num_layers=2, width_mm=200, layers_inverted=[False, True])
    res = pipe.process(p)
    name, svg = pipe.export_layer(p, 1)
    cut, _ = _svg_cut_and_color(svg)
    assert cut == res.layers[1].paint_d
    assert "inv" in name
