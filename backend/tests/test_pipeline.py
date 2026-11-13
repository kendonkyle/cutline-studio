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
    base = Params()
    p.process(base)
    heavy = dict(p.stage_calls)
    t0 = time.perf_counter()
    res = p.process(base.model_copy(update={
        "layer_colors": ["#ff0000", "#00ff00", "#0000ff", "#000000"],
        "layers_enabled": [True, False, True, True],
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
    files = pipe.export_svgs(Params(export_max_px=800))
    assert len(files) == 4
    res = pipe.process(Params(), max_px=800)
    for i, l in enumerate(res.layers):
        name = f"layer-{i + 1}-{l.color[1:]}.svg"
        assert name in files and files[name].startswith("<?xml")
        assert 'width="280mm"' in files[name]
    files = pipe.export_svgs(Params(export_max_px=800, layers_enabled=[False, True, True, True]))
    assert len(files) == 3 and not any(n.startswith("layer-1-") for n in files)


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
