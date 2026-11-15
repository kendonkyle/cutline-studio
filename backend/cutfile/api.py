"""HTTP API for the Cut File Maker, mounted under /api/cut by the main app."""
from __future__ import annotations

import os
import threading
from pathlib import Path

import cv2
from fastapi import APIRouter, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from .render import Renderer, Superseded
from .store import Project, ProjectState, ProjectStore, ProjectSummary, check_id

MAX_UPLOAD_BYTES = 50 * 1024 * 1024
MAX_BLOB_BYTES = 50 * 1024 * 1024
MAX_PREVIEW_BYTES = 20 * 1024 * 1024
DEFAULT_DATA_DIR = Path(__file__).resolve().parents[2] / "data" / "cutfile"

router = APIRouter(prefix="/api/cut")

_cfg_lock = threading.Lock()
_state: dict = {}
_seqs: dict[str, int] = {}
_seq_lock = threading.Lock()


def configure(root: Path | str | None = None) -> None:
    """Point the API at a data directory (env CUTFILE_DATA_DIR, else <repo>/data/cutfile)."""
    if root is None:
        root = os.environ.get("CUTFILE_DATA_DIR") or DEFAULT_DATA_DIR
    store = ProjectStore(Path(root))
    with _cfg_lock:
        _state["store"] = store
        _state["renderer"] = Renderer(store)
    with _seq_lock:
        _seqs.clear()


def _store() -> ProjectStore:
    if "store" not in _state:
        configure()
    return _state["store"]


def _renderer() -> Renderer:
    if "renderer" not in _state:
        configure()
    return _state["renderer"]


def _next_seq(pid: str) -> int:
    with _seq_lock:
        _seqs[pid] = _seqs.get(pid, 0) + 1
        return _seqs[pid]


def _latest_seq(pid: str) -> int:
    with _seq_lock:
        return _seqs.get(pid, 0)


def _project(pid: str) -> Project:
    try:
        return _store().get(pid)
    except KeyError:
        raise HTTPException(404, "unknown project")


class RenameRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)


class MaskRequest(BaseModel):
    rotations: int = Field(0, ge=0, le=3)
    marks: str | None = None


# Sync endpoints run in FastAPI's threadpool, so heavy work never blocks the event loop.
@router.get("/projects", response_model=list[ProjectSummary])
def list_projects():
    return _store().list()


@router.post("/projects", response_model=Project)
def create_project(file: UploadFile = File(...), name: str | None = Form(None)):
    data = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "file too large (max 50 MB)")
    if not name or not name.strip():
        name = Path(file.filename or "").stem or "Untitled"
    try:
        return _store().create(data, name)
    except ValueError:
        raise HTTPException(400, "unsupported image")


@router.get("/projects/{pid}", response_model=Project)
def get_project(pid: str):
    return _project(pid)


@router.patch("/projects/{pid}", response_model=Project)
def rename_project(pid: str, req: RenameRequest):
    try:
        return _store().rename(pid, req.name)
    except KeyError:
        raise HTTPException(404, "unknown project")


@router.delete("/projects/{pid}", status_code=204)
def delete_project(pid: str):
    try:
        _store().delete(pid)
    except KeyError:
        raise HTTPException(404, "unknown project")
    _renderer().forget(pid)
    with _seq_lock:
        _seqs.pop(pid, None)
    return Response(status_code=204)


@router.put("/projects/{pid}/state", response_model=Project)
def save_state(pid: str, state: ProjectState):
    _project(pid)
    try:
        return _store().save_state(pid, state)
    except KeyError:
        raise HTTPException(404, "unknown project")
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.get("/projects/{pid}/image")
def get_image(pid: str, rot: int = Query(0, ge=0, le=3)):
    _project(pid)
    img = _renderer()._img(pid, rot)
    ok, buf = cv2.imencode(".png", cv2.cvtColor(img, cv2.COLOR_RGB2BGR),
                           [cv2.IMWRITE_PNG_COMPRESSION, 1])
    return Response(buf.tobytes(), media_type="image/png")


async def _read_body(request: Request, limit: int) -> bytes:
    chunks, total = [], 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > limit:
            raise HTTPException(413, "body too large")
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("/projects/{pid}/blobs")
async def put_blob(pid: str, request: Request):
    data = await _read_body(request, MAX_BLOB_BYTES)

    def work():
        try:
            check_id(pid)
            return {"hash": _store().put_blob(pid, data)}
        except KeyError:
            raise HTTPException(404, "unknown project")
        except ValueError:
            raise HTTPException(400, "not a PNG")

    return await run_in_threadpool(work)


@router.get("/projects/{pid}/blobs/{h}")
def get_blob(pid: str, h: str):
    try:
        return Response(_store().get_blob(pid, h), media_type="image/png")
    except KeyError:
        raise HTTPException(404, "unknown blob")


@router.post("/projects/{pid}/render")
def render(pid: str, state: ProjectState):
    """409 {"detail": "superseded"} if a newer render for the same project arrived while
    this one waited or ran: it is abandoned, not finished."""
    _project(pid)
    seq = _next_seq(pid)
    try:
        return _renderer().render(pid, state, should_run=lambda: seq == _latest_seq(pid))
    except Superseded:
        raise HTTPException(409, "superseded")
    except KeyError:
        raise HTTPException(404, "unknown project")
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post("/projects/{pid}/mask")
def mask(pid: str, req: MaskRequest):
    _project(pid)
    try:
        return _renderer().mask(pid, req.rotations, req.marks)
    except KeyError:
        raise HTTPException(404, "unknown project")
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.put("/projects/{pid}/preview", status_code=204)
async def put_preview(pid: str, request: Request):
    data = await _read_body(request, MAX_PREVIEW_BYTES)
    try:
        svg = data.decode("utf-8")
    except UnicodeDecodeError:
        raise HTTPException(400, "preview must be UTF-8 SVG text")

    def work():
        try:
            _store().put_preview(pid, svg)
        except KeyError:
            raise HTTPException(404, "unknown project")

    await run_in_threadpool(work)
    return Response(status_code=204)


@router.get("/projects/{pid}/preview.svg")
def get_preview(pid: str):
    try:
        svg = _store().get_preview(pid)
    except KeyError:
        raise HTTPException(404, "unknown project")
    if svg is None:
        raise HTTPException(404, "no preview")
    # stored user content: never let it run scripts if opened directly
    return Response(svg, media_type="image/svg+xml",
                    headers={"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'"})
