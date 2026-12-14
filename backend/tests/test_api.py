import io
import zipfile

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from stencil import api
from stencil.api import app

from test_pipeline import photo_like


@pytest.fixture(scope="module")
def client():
    return TestClient(app)


def png_bytes(arr):
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture(scope="module")
def image_id(client):
    r = client.post("/api/image", files={"file": ("a.png", png_bytes(photo_like()), "image/png")})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["width_px"] == 600 and body["height_px"] == 400
    return body["image_id"]


def test_upload_process_export(client, image_id):
    r = client.get(f"/api/image/{image_id}")
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"
    assert Image.open(io.BytesIO(r.content)).size == (600, 400)

    r = client.post("/api/process", json={"image_id": image_id, "params": {}})
    assert r.status_code == 200, r.text
    res = r.json()
    assert len(res["layers"]) == 4
    assert res["layers"][0]["paint_d"]
    assert "total" in res["timing_ms"]

    params = {}
    r = client.post("/api/export", json={"image_id": image_id, "params": params, "layer": None})
    assert r.status_code == 200
    assert r.headers["content-type"] == "application/zip"
    assert "stencils.zip" in r.headers["content-disposition"]
    names = zipfile.ZipFile(io.BytesIO(r.content)).namelist()
    assert all(n.endswith(".svg") for n in names)
    assert len([n for n in names if not n.endswith("-touchup.svg")]) == 4

    r = client.post("/api/export", json={"image_id": image_id, "params": params, "layer": 0})
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("image/svg+xml")
    assert "attachment" in r.headers["content-disposition"]
    assert r.text.startswith("<?xml") or r.text.startswith("<svg")
    assert r.headers["content-disposition"].endswith('.svg"')

    r = client.post("/api/export", json={"image_id": image_id, "params": params, "layer": 9})
    assert r.status_code == 404


def test_upload_garbage_400(client):
    r = client.post("/api/image", files={"file": ("x.png", b"not an image", "image/png")})
    assert r.status_code == 400


def test_process_unknown_404(client):
    r = client.post("/api/process", json={"image_id": "nope", "params": {}})
    assert r.status_code == 404
    assert client.get("/api/image/nope").status_code == 404
    r = client.post("/api/export", json={"image_id": "nope", "params": {}})
    assert r.status_code == 404


def test_process_invalid_params_422(client, image_id):
    r = client.post("/api/process", json={"image_id": image_id, "params": {"num_layers": 99}})
    assert r.status_code == 422


def test_process_extreme_params(client, image_id):
    params = {"num_layers": 8, "min_cut_mm": 10, "speck_mm2": 100, "width_mm": 20}
    r = client.post("/api/process", json={"image_id": image_id, "params": params})
    assert r.status_code == 200, r.text
    assert len(r.json()["layers"]) == 8


def test_store_keeps_last_10(client):
    data = png_bytes(np.full((20, 30, 3), 200, np.uint8))
    ids = [client.post("/api/image", files={"file": ("s.png", data, "image/png")}).json()["image_id"]
           for _ in range(12)]
    assert len(api._store) <= 10
    assert ids[0] not in api._store
    # every upload is a saved project: one that dropped out of memory is read back from disk
    assert client.post("/api/process", json={"image_id": ids[0], "params": {}}).status_code == 200
    assert ids[0] in api._store and len(api._store) <= 10
    assert client.post("/api/process", json={"image_id": ids[-1], "params": {}}).status_code == 200


def test_upload_decompression_bomb_400(client):
    from test_separation import _png_header_only

    r = client.post("/api/image",
                    files={"file": ("b.png", _png_header_only(15000, 13000), "image/png")})
    assert r.status_code == 400
    assert r.json()["detail"] == "image too large (max 60 megapixels)"


def test_upload_too_many_bytes_413(client):
    body = b"\0" * (50 * 1024 * 1024 + 10)
    r = client.post("/api/image", files={"file": ("big.png", body, "image/png")})
    assert r.status_code == 413
    assert r.json()["detail"] == "file too large (max 50 MB)"


def _fresh_image(client):
    r = client.post("/api/image", files={"file": ("a.png", png_bytes(photo_like()), "image/png")})
    return r.json()["image_id"]


def test_superseded_process_409(client):
    import threading
    import time

    from fastapi import HTTPException

    image_id = _fresh_image(client)
    slot = api._store[image_id]
    req = api.ProcessRequest(image_id=image_id, params={"bridge_mm": 2.5})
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
    assert results["new"][0] == "ok" and results["new"][1]["layers"]

    r = client.post("/api/process", json={"image_id": image_id, "params": {}})
    assert r.status_code == 200


def test_export_never_superseded(client):
    image_id = _fresh_image(client)
    slot = api._store[image_id]
    slot.latest_seq += 5  # a newer process request exists; export must still run
    r = client.post("/api/export", json={"image_id": image_id, "params": {}, "layer": 0})
    assert r.status_code == 200
