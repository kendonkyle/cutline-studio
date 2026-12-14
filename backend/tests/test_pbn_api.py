import io
import re
import threading
import time
import zipfile

import numpy as np
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image

from pbn import api
from pbn.export import MARGIN_MM, MIN_FONT_MM, font_px
from pbn.params import Params, Style
from pbn.pipeline import Pipeline, label_fit
from stencil.api import app

from test_pipeline import busy_photo


@pytest.fixture(scope="module")
def client():
    return TestClient(app)


def png_bytes(arr):
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, format="PNG")
    return buf.getvalue()


def _upload(client, arr=None):
    arr = busy_photo(600, 400) if arr is None else arr
    r = client.post("/api/pbn/image", files={"file": ("a.png", png_bytes(arr), "image/png")})
    assert r.status_code == 200, r.text
    return r.json()


def test_upload_process_and_result_shape(client):
    up = _upload(client)
    assert (up["width_px"], up["height_px"]) == (600, 400)
    r = client.get(f"/api/pbn/image/{up['image_id']}")
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"

    r = client.post("/api/pbn/process", json={"image_id": up["image_id"], "params": {"num_colors": 8}})
    assert r.status_code == 200, r.text
    res = r.json()
    assert (res["width_px"], res["height_px"]) == (600, 400)
    assert res["px_per_mm"] == pytest.approx(600 / 400)
    assert 2 <= len(res["palette"]) <= 8
    assert [e["number"] for e in res["palette"]] == list(range(1, len(res["palette"]) + 1))
    assert sum(e["regions"] for e in res["palette"]) == len(res["regions"])
    assert all(r["d"].startswith("M") and 0 <= r["c"] < len(res["palette"]) and r["fit"] > 0
               for r in res["regions"])
    assert res["outline_d"].startswith("M")


def test_upload_rejects_non_images_and_unknown_ids(client):
    r = client.post("/api/pbn/image", files={"file": ("a.txt", b"hello", "text/plain")})
    assert r.status_code == 400
    assert client.post("/api/pbn/process", json={"image_id": "nope", "params": {}}).status_code == 404


def test_upload_is_stored_at_most_at_max_detail(client):
    up = _upload(client, busy_photo(3000, 1000))
    assert max(up["width_px"], up["height_px"]) == api.STORE_MAX_PX


def test_exports(client):
    up = _upload(client)
    body = {"image_id": up["image_id"], "params": {"num_colors": 6}}
    res = client.post("/api/pbn/process", json=body).json()
    k = len(res["palette"])
    style = {"palette": ["#123456"] + [e["color"] for e in res["palette"][1:]], "tint": 0.3}

    r = client.post("/api/pbn/export", json={**body, "style": style, "kind": "template"})
    assert r.status_code == 200 and r.headers["content-type"].startswith("image/svg+xml")
    assert 'filename="paint-by-numbers-template.svg"' in r.headers["content-disposition"]
    svg = r.text
    w = float(re.search(r'width="([\d.]+)mm"', svg).group(1))
    assert w == pytest.approx(400 + 2 * MARGIN_MM)
    assert len(re.findall(r"<text x=", svg)) == len(res["regions"]) + 2 * k  # numbers + key
    assert 'fill="#123456"' in svg and 'fill-opacity="0.3"' in svg and 'id="key"' in svg

    no_key = client.post("/api/pbn/export", json={**body, "style": {"legend": False}, "kind": "template"}).text
    assert 'id="key"' not in no_key
    h_key = float(re.search(r'height="([\d.]+)mm"', svg).group(1))
    h_plain = float(re.search(r'height="([\d.]+)mm"', no_key).group(1))
    assert h_key > h_plain

    painted = client.post("/api/pbn/export", json={**body, "style": style, "kind": "painted"}).text
    assert painted.count("<path ") == k and 'fill="#123456"' in painted and "<text" not in painted

    csv = client.post("/api/pbn/export", json={**body, "style": style, "kind": "palette"}).text.splitlines()
    assert csv[0] == "number,hex,r,g,b,area_percent,regions" and len(csv) == k + 1
    assert csv[1].startswith("1,#123456,18,52,86,")

    r = client.post("/api/pbn/export", json={**body, "kind": "zip"})
    assert r.headers["content-type"] == "application/zip"
    assert sorted(zipfile.ZipFile(io.BytesIO(r.content)).namelist()) == [
        "paint-by-numbers-painted.svg", "paint-by-numbers-palette.csv", "paint-by-numbers-template.svg"]


def test_palette_override_with_wrong_length_is_ignored(client):
    up = _upload(client)
    body = {"image_id": up["image_id"], "params": {"num_colors": 6}}
    res = client.post("/api/pbn/process", json=body).json()
    csv = client.post("/api/pbn/export", json={**body, "style": {"palette": ["#000000"]}, "kind": "palette"}).text
    assert csv.splitlines()[1].split(",")[1] == res["palette"][0]["color"]


def test_style_validation(client):
    up = _upload(client)
    body = {"image_id": up["image_id"], "params": {}}
    assert client.post("/api/pbn/export", json={**body, "style": {"line_color": "red"}}).status_code == 422
    assert client.post("/api/pbn/export", json={**body, "style": {"palette": ["#12"]}}).status_code == 422
    assert client.post("/api/pbn/export", json={**body, "kind": "pdf"}).status_code == 422


def test_superseded_process_409(client):
    up = _upload(client)
    slot = api._store[up["image_id"]]
    req = api.ProcessRequest(image_id=up["image_id"], params={"num_colors": 5})
    results = {}

    def run(name):
        try:
            results[name] = ("ok", api.process(req))
        except HTTPException as e:
            results[name] = (e.status_code, e.detail)

    def wait_seq(v):
        t0 = time.time()
        while slot.latest_seq < v:
            assert time.time() - t0 < 5
            time.sleep(0.005)

    start = slot.latest_seq
    with slot.pipe._lock:  # simulate a long-running computation holding the lock
        a = threading.Thread(target=run, args=("old",))
        a.start()
        wait_seq(start + 1)
        b = threading.Thread(target=run, args=("new",))
        b.start()
        wait_seq(start + 2)
    a.join(10)
    b.join(10)
    assert results["old"] == (409, "superseded")
    assert results["new"][0] == "ok" and results["new"][1]["regions"]


def test_stage_caching():
    pipe = Pipeline(busy_photo(400, 300))
    base = Params(detail_px=400, num_colors=6)
    pipe.process(base)
    assert pipe.stage_calls == {"resize": 1, "smooth": 1, "quantize": 1, "regions": 1, "vectorize": 1}
    pipe.process(base.model_copy(update={"border_smoothing": 4}))
    assert pipe.stage_calls["regions"] == 1 and pipe.stage_calls["vectorize"] == 2
    pipe.process(base.model_copy(update={"min_area_mm2": 40}))
    assert pipe.stage_calls["quantize"] == 1 and pipe.stage_calls["regions"] == 2
    pipe.process(base.model_copy(update={"width_mm": 300}))  # changes mm -> px: smoothing again
    assert pipe.stage_calls["smooth"] == 2
    a = pipe.process(base)
    # back to base: the earlier stages are still cached (3 entries per stage)
    assert pipe.stage_calls["smooth"] == 2 and pipe.stage_calls["quantize"] == 2
    assert pipe.stage_calls["regions"] == 3
    assert a.regions and a.timing_ms["regions"] < a.timing_ms["total"]


def test_fewer_regions_with_larger_minimum():
    pipe = Pipeline(busy_photo(400, 300))
    small = pipe.process(Params(detail_px=400, min_area_mm2=5, min_width_mm=1))
    large = pipe.process(Params(detail_px=400, min_area_mm2=200, min_width_mm=6))
    assert len(large.regions) < len(small.regions)


def test_label_sizing():
    assert label_fit(10, 7) > label_fit(10, 12)  # two digits need more room
    assert label_fit(20, 12) == pytest.approx(2 * label_fit(10, 12))
    res = Pipeline(busy_photo(400, 300)).process(Params(detail_px=400))
    ppm = res.px_per_mm
    style = Style(font_mm=3)
    assert font_px(res, style, 1e9) == pytest.approx(3 * ppm)  # capped at the chosen size
    assert font_px(res, style, 0.0) == pytest.approx(MIN_FONT_MM * ppm)  # never below the minimum
    assert font_px(res, style, 2.0 * ppm) == pytest.approx(2.0 * ppm)


def test_colour_count_warnings():
    flat = np.full((200, 300, 3), (30, 120, 200), np.uint8)
    res = Pipeline(flat).process(Params(detail_px=400, num_colors=8))
    assert len(res.palette) == 1 and len(res.regions) == 1
    assert res.warnings == ["The picture has only 1 distinct colour(s), so 1 of 8 are used."]
    speckled = flat.copy()
    speckled[100, 100] = (250, 10, 10)  # a 1 px colour: picked, then merged away
    res = Pipeline(speckled).process(Params(detail_px=400, num_colors=2))
    assert len(res.palette) == 1
    assert res.warnings == ["1 of 2 colours are used — the others only covered areas smaller than "
                            "the minimum region size."]
