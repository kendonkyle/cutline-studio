"""HTTP API. Run with: uvicorn stencil.api:app --app-dir backend"""
from __future__ import annotations

import dataclasses
import io
import threading
import uuid
from collections import OrderedDict
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel, Field, ValidationError

from cutfile.api import configure as configure_cutfile
from cutfile.api import router as cutfile_router
from pbn.api import router as pbn_router

from .export import build_zip
from .params import Adjust, Params, PrintOptions
from .pipeline import NoTouchup, Pipeline, Superseded
from .separation import TOO_LARGE, load_image

MAX_IMAGES = 10
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
ORIGINAL_PREVIEW_PX = 1500
NO_TOUCHUP = "this layer has no touch-up sheet (none of its bridges show)"
FRONTEND_DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"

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


def _get(image_id: str) -> _Slot:
    with _store_lock:
        slot = _store.get(image_id)
        if slot is None:
            raise HTTPException(404, "unknown image_id")
        _store.move_to_end(image_id)
        return slot


@app.post("/api/image")
def upload_image(file: UploadFile = File(...)):
    data = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "file too large (max 50 MB)")
    try:
        img = load_image(data)
    except ValueError as e:
        raise HTTPException(400, TOO_LARGE if str(e) == TOO_LARGE else "unsupported image")
    del data
    image_id = uuid.uuid4().hex
    with _store_lock:
        _store[image_id] = _Slot(Pipeline(img))
        while len(_store) > MAX_IMAGES:
            _store.popitem(last=False)
    h, w = img.shape[:2]
    return {"image_id": image_id, "width_px": int(w), "height_px": int(h)}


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


# Cut File Maker: /api/cut/*; data in $CUTFILE_DATA_DIR or <repo>/data/cutfile.
configure_cutfile()
app.include_router(cutfile_router)
# Paint by Numbers: /api/pbn/*; images in memory, like the stencil store.
app.include_router(pbn_router)

# Mounted last so /api routes take precedence.
if FRONTEND_DIST.is_dir():
    app.mount("/", StaticFiles(directory=FRONTEND_DIST, html=True), name="frontend")
