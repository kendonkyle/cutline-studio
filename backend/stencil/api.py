"""HTTP API. Run with: uvicorn stencil.api:app --app-dir backend"""
from __future__ import annotations

import dataclasses
import io
import os
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from PIL import Image
from pydantic import BaseModel, Field, ValidationError

from cutfile.api import configure as configure_cutfile
from cutfile.api import router as cutfile_router
from pbn.api import router as pbn_router

from .export import build_zip
from .params import Adjust, Params, PrintOptions
from .pipeline import NoTouchup, Pipeline, Superseded
from .projects import (MAX_THUMB_BYTES, EditorState, Project, ProjectStore, ProjectSummary,
                       name_from_filename)
from .separation import TOO_LARGE, load_image

MAX_IMAGES = 10
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
ORIGINAL_PREVIEW_PX = 1500
NO_TOUCHUP = "this layer has no touch-up sheet (none of its bridges show)"
FRONTEND_DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"
DEFAULT_DATA_DIR = Path(__file__).resolve().parents[2] / "data" / "stencil"

app = FastAPI(title="Stencil Creator")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)

class _Slot:
    """A stored image's pipeline plus the sequence number of its newest process request."""

    def __init__(self, pipe: Pipeline):
        self.pipe = pipe
        self.latest_seq = 0
        self._seq_lock = threading.Lock()

    def next_seq(self) -> int:
        with self._seq_lock:
            self.latest_seq += 1
            return self.latest_seq


_store: OrderedDict[str, _Slot] = OrderedDict()
_store_lock = threading.Lock()


class ProcessRequest(BaseModel):
    image_id: str
    params: Params = Field(default_factory=Params)


class ExportRequest(ProcessRequest):
    layer: int | None = None
    # svg / dxf / png: one sheet's file with a layer index, else a zip of every enabled sheet;
    # combined_svg: one SVG with every enabled sheet as a group; pdf: print PDF (one or all)
    format: Literal["svg", "combined_svg", "dxf", "png", "pdf"] = "svg"
    print_options: PrintOptions = Field(default_factory=PrintOptions)
    # with a layer index (svg / dxf / png): that layer's touch-up sheet (404 if it has none)
    touchup: bool = False
    # png only
    dpi: int = Field(300, ge=72, le=1200)


_projects: ProjectStore | None = None
# One project is read back from disk at a time, so the photo and the first process request of a
# reopened project don't both decode it.
_load_lock = threading.Lock()


def configure_projects(root: Path | str | None = None) -> None:
    """Where saved stencils live: env STENCIL_DATA_DIR, else <repo>/data/stencil."""
    global _projects
    if root is None:
        root = os.environ.get("STENCIL_DATA_DIR") or DEFAULT_DATA_DIR
    _projects = ProjectStore(root)
    with _store_lock:
        _store.clear()


def projects() -> ProjectStore:
    if _projects is None:
        configure_projects()
    return _projects


def _remember(image_id: str, slot: _Slot) -> _Slot:
    """Keep `slot` (or one another thread stored first) as the newest; caller holds _store_lock."""
    slot = _store.setdefault(image_id, slot)
    _store.move_to_end(image_id)
    while len(_store) > MAX_IMAGES:
        _store.popitem(last=False)
    return slot


def _get(image_id: str) -> _Slot:
    """The image's pipeline; a saved project that dropped out of memory is read back from disk."""
    with _store_lock:
        slot = _store.get(image_id)
        if slot is not None:
            _store.move_to_end(image_id)
            return slot
    with _load_lock:
        with _store_lock:
            slot = _store.get(image_id)
            if slot is not None:
                _store.move_to_end(image_id)
                return slot
        try:
            img = load_image(projects().source(image_id))
        except (KeyError, ValueError):
            raise HTTPException(404, "unknown image_id")
        with _store_lock:
            return _remember(image_id, _Slot(Pipeline(img)))


@app.post("/api/image")
def upload_image(file: UploadFile = File(...)):
    """Opens the image and saves it as a new project (image_id is the project id)."""
    data = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "file too large (max 50 MB)")
    try:
        img = load_image(data)
    except ValueError as e:
        raise HTTPException(400, TOO_LARGE if str(e) == TOO_LARGE else "unsupported image")
    project = projects().create(data, name_from_filename(file.filename), img)
    del data
    with _store_lock:
        _remember(project.id, _Slot(Pipeline(img)))
    return {"image_id": project.id, "width_px": project.width_px, "height_px": project.height_px,
            "name": project.name}


@app.get("/api/image/{image_id}")
def get_image(image_id: str, adjust: str | None = None, full: bool = False):
    """The photo (long side <= 1500 px), with `adjust` (Adjust as JSON) applied; `full` keeps
    the whole straightened picture, ignoring the crop."""
    pipe = _get(image_id).pipe
    try:
        adj = Adjust.model_validate_json(adjust) if adjust else Adjust()
    except ValidationError as e:
        raise HTTPException(422, f"bad adjust: {e.errors()[0]['msg']}")
    buf = io.BytesIO()
    Image.fromarray(pipe.photo(adj, ORIGINAL_PREVIEW_PX, full)).save(buf, format="PNG",
                                                                     compress_level=1)
    return Response(buf.getvalue(), media_type="image/png",
                    headers={"Cache-Control": "private, max-age=3600"})


# Sync endpoints run in FastAPI's threadpool, so waiting on a pipeline lock never blocks
# the event loop.
@app.post("/api/process")
def process(req: ProcessRequest):
    """409 {"detail": "superseded"} if a newer process request for the same image arrived
    while this one waited for the pipeline (e.g. slider drags): it is skipped, not computed."""
    slot = _get(req.image_id)
    seq = slot.next_seq()
    try:
        res = slot.pipe.process(req.params, should_run=lambda: seq == slot.latest_seq)
    except Superseded:
        raise HTTPException(409, "superseded")
    return dataclasses.asdict(res)


@app.post("/api/export")
def export(req: ExportRequest):
    """Never superseded; same processing (and caches) as the preview."""
    pipe = _get(req.image_id).pipe
    if req.format == "pdf":
        try:
            name, pdf = pipe.export_pdf(req.params, req.print_options, req.layer)
        except IndexError:
            raise HTTPException(404, "no such layer")
        except ValueError:
            raise HTTPException(400, "no layer is enabled")
        return Response(pdf, media_type="application/pdf",
                        headers={"Content-Disposition": f'attachment; filename="{name}"'})
    if req.format in ("combined_svg", "dxf", "png"):
        try:
            name, body, media = pipe.export_file(req.params, req.format, req.layer,
                                                 touchup=req.touchup, dpi=req.dpi)
        except IndexError:
            raise HTTPException(404, "no such layer")
        except NoTouchup:
            raise HTTPException(404, NO_TOUCHUP)
        except ValueError as e:
            raise HTTPException(400, "no layer is enabled" if str(e) == "no enabled layers" else str(e))
        return Response(body, media_type=media,
                        headers={"Content-Disposition": f'attachment; filename="{name}"'})
    if req.layer is None:
        body = build_zip(pipe.export_svgs(req.params))
        return Response(body, media_type="application/zip",
                        headers={"Content-Disposition": 'attachment; filename="stencils.zip"'})
    try:
        name, svg = pipe.export_layer(req.params, req.layer, touchup=req.touchup)
    except IndexError:
        raise HTTPException(404, "no such layer")
    except NoTouchup:
        raise HTTPException(404, NO_TOUCHUP)
    return Response(svg, media_type="image/svg+xml",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


# ---------------------------------------------------------------- saved stencils
def _project_call(fn, *args):
    try:
        return fn(*args)
    except KeyError:
        raise HTTPException(404, "unknown project")


class RenameRequest(BaseModel):
    name: str = Field(max_length=1000)


@app.get("/api/projects", response_model=list[ProjectSummary])
def list_projects():
    return projects().list()


@app.get("/api/projects/{pid}", response_model=Project)
def get_project(pid: str):
    return _project_call(projects().get, pid)


@app.patch("/api/projects/{pid}", response_model=ProjectSummary)
def rename_project(pid: str, req: RenameRequest):
    return _project_call(projects().rename, pid, req.name)


@app.delete("/api/projects/{pid}", status_code=204)
def delete_project(pid: str):
    _project_call(projects().delete, pid)
    with _store_lock:
        _store.pop(pid, None)


@app.put("/api/projects/{pid}/state", response_model=ProjectSummary)
def save_project_state(pid: str, state: EditorState):
    return _project_call(projects().save_state, pid, state)


@app.put("/api/projects/{pid}/thumb", status_code=204)
async def put_project_thumb(pid: str, request: Request):
    """Body: a PNG of the stencil (the editor draws it), at most 1024 px a side."""
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_THUMB_BYTES:
            raise HTTPException(413, "thumbnail too large")
    try:
        await run_in_threadpool(_project_call, projects().put_thumb, pid, bytes(body))
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/projects/{pid}/thumb.png")
def get_project_thumb(pid: str):
    png = _project_call(projects().thumb, pid)
    # the list asks with ?v=<updated>; revalidate otherwise
    return Response(png, media_type="image/png", headers={"Cache-Control": "no-cache"})


# Cut File Maker: /api/cut/*; data in $CUTFILE_DATA_DIR or <repo>/data/cutfile.
configure_cutfile()
app.include_router(cutfile_router)
# Paint by Numbers: /api/pbn/*; images in memory, like the stencil store.
app.include_router(pbn_router)

# Mounted last so /api routes take precedence.
if FRONTEND_DIST.is_dir():
    app.mount("/", StaticFiles(directory=FRONTEND_DIST, html=True), name="frontend")
