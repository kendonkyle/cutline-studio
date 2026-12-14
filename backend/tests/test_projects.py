import io
import json

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from stencil import api
from stencil.api import app
from stencil.projects import (EditorState, ProjectStore, check_thumb, name_from_filename,
                              photo_thumb)

from test_pipeline import photo_like


@pytest.fixture(scope="module")
def client():
    return TestClient(app)


def png_bytes(arr):
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, format="PNG")
    return buf.getvalue()


def upload(client, name="cat.png", arr=None):
    arr = photo_like() if arr is None else arr
    r = client.post("/api/image", files={"file": (name, png_bytes(arr), "image/png")})
    assert r.status_code == 200, r.text
    return r.json()


STATE = {
    "params": {"num_layers": 3, "width_mm": 300, "tone_cuts": [0.3, 0.6],
               "edits": [{"layer": 1, "stroke": {"kind": "card", "r": 4, "pts": [[10, 10], [50, 40]]}}]},
    "color_overrides": [None, "#ff0000", None],
    "enabled_overrides": [False, None, None],
}


def test_name_from_filename():
    assert name_from_filename("chelsea.jpg") == "chelsea"
    assert name_from_filename("photos/a.b.png") == "a.b"
    assert name_from_filename("C:\\x\\ROAD.png") == "ROAD"
    assert name_from_filename(".hidden") == ".hidden"
    assert name_from_filename("") == "Untitled"
    assert name_from_filename(None) == "Untitled"


def test_upload_saves_a_project(client):
    up = upload(client, "my cat.png")
    assert up["name"] == "my cat" and up["width_px"] == 600 and up["height_px"] == 400
    listed = client.get("/api/projects").json()
    assert listed[0]["id"] == up["image_id"] and listed[0]["name"] == "my cat"
    p = client.get(f"/api/projects/{up['image_id']}").json()
    assert p["state"] is None and p["width_px"] == 600 and p["created"] == p["updated"]


def test_state_round_trip_and_newest_first(client):
    a = upload(client, "a.png")["image_id"]
    b = upload(client, "b.png")["image_id"]
    r = client.put(f"/api/projects/{a}/state", json=STATE)
    assert r.status_code == 200, r.text
    ids = [p["id"] for p in client.get("/api/projects").json()]
    assert ids.index(a) < ids.index(b)  # saving moves it to the top
    p = client.get(f"/api/projects/{a}").json()
    assert p["updated"] > p["created"]
    s = p["state"]
    assert s["params"]["num_layers"] == 3 and s["params"]["width_mm"] == 300
    assert s["params"]["edits"][0]["stroke"]["kind"] == "card"
    assert s["params"]["mode"] == "photo"  # defaults filled in
    assert s["color_overrides"] == [None, "#ff0000", None]
    assert s["enabled_overrides"] == [False, None, None]
    # the saved params process as they are
    r = client.post("/api/process", json={"image_id": a, "params": s["params"]})
    assert r.status_code == 200 and len(r.json()["layers"]) == 3


@pytest.mark.parametrize("bad", [
    {"params": {"num_layers": 99}},
    {"params": {}, "color_overrides": ["red"]},
    {"params": {}, "enabled_overrides": [True] * 9},
    {"color_overrides": []},
])
def test_bad_state_422(client, bad):
    pid = upload(client)["image_id"]
    assert client.put(f"/api/projects/{pid}/state", json=bad).status_code == 422


def test_rename(client):
    pid = upload(client)["image_id"]
    r = client.patch(f"/api/projects/{pid}", json={"name": "  Garden gate  "})
    assert r.status_code == 200 and r.json()["name"] == "Garden gate"
    assert client.get(f"/api/projects/{pid}").json()["name"] == "Garden gate"
    assert client.patch(f"/api/projects/{pid}", json={"name": "   "}).json()["name"] == "Untitled"
    assert len(client.patch(f"/api/projects/{pid}", json={"name": "x" * 500}).json()["name"]) == 200


def test_thumbnail(client):
    pid = upload(client)["image_id"]
    r = client.get(f"/api/projects/{pid}/thumb.png")
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"
    with Image.open(io.BytesIO(r.content)) as im:
        assert im.size == (320, 213)  # the photo until the editor sends the stencil
    mine = png_bytes(np.zeros((90, 120, 3), np.uint8))
    assert client.put(f"/api/projects/{pid}/thumb", content=mine).status_code == 204
    assert client.get(f"/api/projects/{pid}/thumb.png").content == mine
    assert client.put(f"/api/projects/{pid}/thumb", content=b"not a png").status_code == 400
    big = png_bytes(np.zeros((10, 2000, 3), np.uint8))
    assert client.put(f"/api/projects/{pid}/thumb", content=big).status_code == 400
    jpeg = io.BytesIO()
    Image.new("RGB", (10, 10)).save(jpeg, format="JPEG")
    assert client.put(f"/api/projects/{pid}/thumb", content=jpeg.getvalue()).status_code == 400


def test_delete(client):
    pid = upload(client)["image_id"]
    assert client.delete(f"/api/projects/{pid}").status_code == 204
    assert pid not in api._store
    assert client.get(f"/api/projects/{pid}").status_code == 404
    assert client.get(f"/api/projects/{pid}/thumb.png").status_code == 404
    assert client.post("/api/process", json={"image_id": pid, "params": {}}).status_code == 404
    assert client.get(f"/api/image/{pid}").status_code == 404
    assert client.delete(f"/api/projects/{pid}").status_code == 404
    assert all(p["id"] != pid for p in client.get("/api/projects").json())


def test_reopened_after_restart(client):
    """A project whose pipeline is gone (server restart) is read back from the source file."""
    up = upload(client)
    pid = up["image_id"]
    first = client.post("/api/process", json={"image_id": pid, "params": {}}).json()
    with api._store_lock:
        api._store.clear()
    assert client.get(f"/api/image/{pid}").status_code == 200
    again = client.post("/api/process", json={"image_id": pid, "params": {}}).json()
    assert [l["paint_d"] for l in again["layers"]] == [l["paint_d"] for l in first["layers"]]


@pytest.mark.parametrize("pid", ["nope", "...", "0" * 31, "g" * 32, "A" * 32])
def test_unknown_or_malformed_ids_404(client, pid):
    assert client.get(f"/api/projects/{pid}").status_code == 404
    assert client.patch(f"/api/projects/{pid}", json={"name": "x"}).status_code == 404
    assert client.put(f"/api/projects/{pid}/state", json={"params": {}}).status_code == 404
    assert client.post("/api/process", json={"image_id": pid, "params": {}}).status_code == 404


def test_saved_state_that_no_longer_validates_reads_as_none(tmp_path):
    store = ProjectStore(tmp_path)
    p = store.create(b"raw", "x", np.zeros((4, 4, 3), np.uint8))
    store.save_state(p.id, EditorState.model_validate(STATE))
    assert store.get(p.id).state.params.num_layers == 3
    (tmp_path / p.id / "state.json").write_text(json.dumps({"params": {"num_layers": "lots"}}))
    assert store.get(p.id).state is None
    (tmp_path / p.id / "state.json").write_text("{broken")
    assert store.get(p.id).state is None


def test_store_list_skips_junk_and_times_increase(tmp_path):
    store = ProjectStore(tmp_path)
    img = np.zeros((4, 4, 3), np.uint8)
    a = store.create(b"a", "a", img)
    b = store.create(b"b", "b", img)
    assert b.created > a.created
    (tmp_path / ("f" * 32)).mkdir()  # no meta.json: not a project
    (tmp_path / "notes.txt").write_text("hi")
    assert [p.id for p in store.list()] == [b.id, a.id]
    assert store.source(a.id) == b"a"
    with pytest.raises(KeyError):
        store.source("f" * 32)
    for bad in ("..", "../" + a.id, a.id + "/..", a.id.upper()):
        with pytest.raises(KeyError):
            store.get(bad)


def test_photo_thumb_and_check_thumb():
    png = photo_thumb(np.zeros((1000, 500, 3), np.uint8))
    with Image.open(io.BytesIO(png)) as im:
        assert im.size == (160, 320)
    check_thumb(png)
    with pytest.raises(ValueError):
        check_thumb(png[:40])
