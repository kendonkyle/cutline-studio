import base64
import io

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from cutfile import api as cut_api
from cutfile.render import Renderer, Superseded
from cutfile.store import ProjectState, ProjectStore
from stencil.api import app

W, H = 400, 300
DEFAULT_COLORS = [[241, 177, 193], [255, 255, 255], [0, 0, 0]]


def photo(w=W, h=H):
    yy, xx = np.mgrid[:h, :w].astype(np.float32)
    g = 120 + 100 * xx / w
    img = np.dstack([g, g * 0.95, g * 0.9])
    cv2.ellipse(img, (w // 2, h // 2), (w // 5, h // 4), 0, 0, 360, (30, 25, 20), -1)
    return np.clip(img, 0, 255).astype(np.uint8)


def png_bytes(arr, mode=None):
    buf = io.BytesIO()
    Image.fromarray(arr, mode).save(buf, format="PNG")
    return buf.getvalue()


def decode_png(b64):
    return Image.open(io.BytesIO(base64.b64decode(b64)))


@pytest.fixture
def client(tmp_path):
    cut_api.configure(tmp_path / "cut")
    with TestClient(app) as c:
        yield c


def upload(client, name="photo.png", arr=None, **form):
    arr = photo() if arr is None else arr
    r = client.post("/api/cut/projects", files={"file": (name, png_bytes(arr), "image/png")},
                    data=form)
    assert r.status_code == 200, r.text
    return r.json()


def put_blob(client, pid, arr):
    r = client.post(f"/api/cut/projects/{pid}/blobs", content=png_bytes(arr, "RGBA"),
                    headers={"Content-Type": "image/png"})
    assert r.status_code == 200, r.text
    return r.json()["hash"]


def render(client, pid, **state):
    return client.post(f"/api/cut/projects/{pid}/render", json=ProjectState(**state).model_dump())


def test_upload_render_defaults(client):
    p = upload(client)
    assert p["name"] == "photo" and (p["width"], p["height"]) == (W, H)
    assert p["state"] == ProjectState().model_dump()
    assert p["created"] and p["updated"]
    r = render(client, p["id"])
    assert r.status_code == 200, r.text
    res = r.json()
    assert (res["width"], res["height"]) == (W, H)
    assert [l["color"] for l in res["layers"]] == DEFAULT_COLORS
    assert all(l["stacked"] and l["visible"] for l in res["layers"])
    assert res["layers"][2]["d"]  # black
    assert res["layers"][0]["d"]  # stacked bottom layer covers everything
    raster = decode_png(res["raster_png"])
    assert raster.size == (W, H) and raster.mode == "RGB"
    assert res["mask_outline_d"] == ""
    assert "total" in res["timing_ms"]

    r = client.get(f"/api/cut/projects/{p['id']}")
    assert r.status_code == 200 and r.json()["id"] == p["id"]


def test_custom_name(client):
    assert upload(client, name="x.png")["name"] == "x"
    r = client.post("/api/cut/projects", files={"file": ("x.png", png_bytes(photo()), "image/png")},
                    data={"name": "My cut"})
    assert r.json()["name"] == "My cut"


def test_state_roundtrip_and_list_order(client):
    a = upload(client, name="a.png")
    b = upload(client, name="b.png")
    ids = [s["id"] for s in client.get("/api/cut/projects").json()]
    assert ids == [b["id"], a["id"]]
    st = ProjectState(blur=3, threshold=0.5).model_dump()
    r = client.put(f"/api/cut/projects/{a['id']}/state", json=st)
    assert r.status_code == 200, r.text
    assert r.json()["state"] == st
    listed = client.get("/api/cut/projects").json()
    assert [s["id"] for s in listed] == [a["id"], b["id"]]
    assert "state" not in listed[0]
    assert set(listed[0]) == {"id", "name", "created", "updated", "width", "height"}
    assert client.get(f"/api/cut/projects/{a['id']}").json()["state"] == st

    r = client.patch(f"/api/cut/projects/{b['id']}", json={"name": "renamed"})
    assert r.status_code == 200 and r.json()["name"] == "renamed"

    r = client.put(f"/api/cut/projects/{a['id']}/state",
                   json={**st, "touchups": "f" * 40})
    assert r.status_code == 400


def test_blobs_and_touchup_layer(client):
    p = upload(client)
    t = np.zeros((H, W, 4), np.uint8)
    t[10:30, 10:30] = (255, 0, 0, 255)
    h = put_blob(client, p["id"], t)
    r = client.get(f"/api/cut/projects/{p['id']}/blobs/{h}")
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"
    assert np.array_equal(np.array(Image.open(io.BytesIO(r.content))), t)

    layers = [{"color": c} for c in DEFAULT_COLORS[:2]] + [{"color": [255, 0, 0]},
                                                          {"color": DEFAULT_COLORS[2]}]
    r = render(client, p["id"], touchups=h, layers=layers)
    assert r.status_code == 200, r.text
    res = r.json()
    assert [l["color"] for l in res["layers"]][2] == [255, 0, 0]
    assert res["layers"][2]["d"]
    # raster is before touchups
    raster = np.array(decode_png(res["raster_png"]))
    assert tuple(raster[20, 20]) != (255, 0, 0)

    # inlay red layer contains just the 20x20 block
    layers[2]["stacked"] = False
    res = render(client, p["id"], touchups=h, layers=layers).json()
    assert res["layers"][2]["d"].count("M") == 1
    assert res["layers"][2]["stacked"] is False


def test_marks_mask_endpoint(client):
    p = upload(client)
    m = np.zeros((H, W, 4), np.uint8)
    m[145:155, 180:220] = (0, 255, 0, 255)  # inside the ellipse
    m[5:15, 5:40] = (255, 0, 0, 255)  # corner
    h = put_blob(client, p["id"], m)
    r = client.post(f"/api/cut/projects/{p['id']}/mask", json={"rotations": 0, "marks": h})
    assert r.status_code == 200, r.text
    res = r.json()
    assert res["mask_png"] and res["mask_outline_d"].startswith("M")
    mask = decode_png(res["mask_png"])
    assert mask.mode == "L" and mask.size == (W, H)
    ma = np.array(mask)
    assert ma[150, 200] == 255 and ma[10, 10] == 0

    r = client.post(f"/api/cut/projects/{p['id']}/mask", json={"rotations": 0, "marks": None})
    assert r.json() == {"mask_png": None, "mask_outline_d": ""}

    res = render(client, p["id"], marks=h).json()
    assert res["mask_outline_d"].startswith("M")
    assert res["layers"][0]["d"]
    raster = np.array(decode_png(res["raster_png"]))
    assert tuple(raster[10, 10]) == (241, 177, 193)
    assert tuple(raster[150, 200]) == (0, 0, 0)


def test_rotation_dims(client):
    p = upload(client)
    res = render(client, p["id"], rotations=1).json()
    assert (res["width"], res["height"]) == (H, W)
    assert decode_png(res["raster_png"]).size == (H, W)
    r = client.get(f"/api/cut/projects/{p['id']}/image", params={"rot": 1})
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"
    assert Image.open(io.BytesIO(r.content)).size == (H, W)
    r = client.get(f"/api/cut/projects/{p['id']}/image")
    assert Image.open(io.BytesIO(r.content)).size == (W, H)
    assert client.get(f"/api/cut/projects/{p['id']}/image", params={"rot": 4}).status_code == 422


def test_blob_size_mismatch_400(client):
    p = upload(client)
    h = put_blob(client, p["id"], np.zeros((H, W, 4), np.uint8))
    r = render(client, p["id"], rotations=1, touchups=h)  # rotated image is 300x400
    assert r.status_code == 400
    assert "size" in r.json()["detail"]
    r = client.post(f"/api/cut/projects/{p['id']}/mask", json={"rotations": 1, "marks": h})
    assert r.status_code == 400


def test_errors(client, monkeypatch):
    unknown = "0" * 32
    assert client.get(f"/api/cut/projects/{unknown}").status_code == 404
    assert client.get("/api/cut/projects/nothex").status_code == 404
    assert render(client, unknown).status_code == 404
    assert client.delete(f"/api/cut/projects/{unknown}").status_code == 404
    assert client.patch(f"/api/cut/projects/{unknown}", json={"name": "x"}).status_code == 404
    r = client.post("/api/cut/projects", files={"file": ("a.txt", b"hello", "text/plain")})
    assert r.status_code == 400
    monkeypatch.setattr(cut_api, "MAX_UPLOAD_BYTES", 100)
    r = client.post("/api/cut/projects", files={"file": ("a.png", png_bytes(photo()), "image/png")})
    assert r.status_code == 413
    monkeypatch.undo()
    p = upload(client)
    r = client.post(f"/api/cut/projects/{p['id']}/blobs", content=b"nope",
                    headers={"Content-Type": "image/png"})
    assert r.status_code == 400
    assert client.get(f"/api/cut/projects/{p['id']}/blobs/{'a' * 40}").status_code == 404
    assert client.get(f"/api/cut/projects/{p['id']}/blobs/xyz").status_code == 404
    assert render(client, p["id"], marks="b" * 40).status_code == 400
    r = client.post(f"/api/cut/projects/{p['id']}/render", json={"blur": 99})
    assert r.status_code == 422


def test_superseded_409(tmp_path):
    store = ProjectStore(tmp_path)
    pid = store.create(png_bytes(photo()), "s").id
    rnd = Renderer(store)
    with pytest.raises(Superseded):
        rnd.render(pid, ProjectState(), should_run=lambda: False)
    # turning false between stages also aborts
    calls = iter([True, True, False])
    with pytest.raises(Superseded):
        rnd.render(pid, ProjectState(blur=1), should_run=lambda: next(calls, False))
    assert rnd.render(pid, ProjectState(), should_run=lambda: True)["width"] == W


def test_superseded_409_http(client, monkeypatch):
    p = upload(client)
    real = cut_api._renderer().render

    def fake(pid, state, should_run=None):
        cut_api._next_seq(pid)  # a newer request arrives meanwhile
        return real(pid, state, should_run=should_run)

    monkeypatch.setattr(cut_api._renderer(), "render", fake)
    r = render(client, p["id"])
    assert r.status_code == 409 and r.json() == {"detail": "superseded"}


def test_render_caches(tmp_path):
    store = ProjectStore(tmp_path)
    pid = store.create(png_bytes(photo()), "s").id
    rnd = Renderer(store)
    rnd.render(pid, ProjectState())
    base = dict(rnd.stage_calls)
    rnd.render(pid, ProjectState(threshold=0.5))
    assert rnd.stage_calls["fdog"] == base["fdog"]
    assert rnd.stage_calls["classes"] == base["classes"] + 1
    rnd.render(pid, ProjectState(threshold=0.5, remove_speckles=20))
    assert rnd.stage_calls["classes"] == base["classes"] + 1
    assert rnd.stage_calls["fdog"] == base["fdog"]
    rnd.render(pid, ProjectState(threshold=0.5, blur=3))
    assert rnd.stage_calls["fdog"] == base["fdog"] + 1
    assert rnd.stage_calls["flow"] == base["flow"]


def test_preview_roundtrip(client):
    p = upload(client)
    assert client.get(f"/api/cut/projects/{p['id']}/preview.svg").status_code == 404
    svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 3"></svg>'
    r = client.put(f"/api/cut/projects/{p['id']}/preview", content=svg,
                   headers={"Content-Type": "image/svg+xml"})
    assert r.status_code == 204
    r = client.get(f"/api/cut/projects/{p['id']}/preview.svg")
    assert r.status_code == 200 and r.text == svg
    assert r.headers["content-type"].startswith("image/svg+xml")


def test_delete_204(client):
    p = upload(client)
    r = client.delete(f"/api/cut/projects/{p['id']}")
    assert r.status_code == 204
    assert client.get(f"/api/cut/projects/{p['id']}").status_code == 404
    assert client.get("/api/cut/projects").json() == []
