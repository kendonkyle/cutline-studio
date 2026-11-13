"""HTTP API. Run with: uvicorn stencil.api:app --app-dir backend"""
from __future__ import annotations

import dataclasses
import io
import threading
import uuid
from collections import OrderedDict
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel, Field

from .export import build_zip
from .params import Params
from .pipeline import Pipeline
from .separation import load_image, resize_max

MAX_IMAGES = 10
ORIGINAL_PREVIEW_PX = 1500
FRONTEND_DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"

app = FastAPI(title="Stencil Creator")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)

_store: OrderedDict[str, Pipeline] = OrderedDict()
_store_lock = threading.Lock()


class ProcessRequest(BaseModel):
    image_id: str
    params: Params = Field(default_factory=Params)


class ExportRequest(ProcessRequest):
    layer: int | None = None


def _get(image_id: str) -> Pipeline:
    with _store_lock:
        pipe = _store.get(image_id)
        if pipe is None:
            raise HTTPException(404, "unknown image_id")
        _store.move_to_end(image_id)
        return pipe


@app.post("/api/image")
def upload_image(file: UploadFile = File(...)):
    data = file.file.read()
    try:
        img = load_image(data)
    except ValueError:
        raise HTTPException(400, "unsupported image")
    image_id = uuid.uuid4().hex
    with _store_lock:
        _store[image_id] = Pipeline(img)
        while len(_store) > MAX_IMAGES:
            _store.popitem(last=False)
    h, w = img.shape[:2]
    return {"image_id": image_id, "width_px": int(w), "height_px": int(h)}


@app.get("/api/image/{image_id}")
def get_image(image_id: str):
    pipe = _get(image_id)
    buf = io.BytesIO()
    Image.fromarray(resize_max(pipe.img, ORIGINAL_PREVIEW_PX)).save(buf, format="PNG")
    return Response(buf.getvalue(), media_type="image/png")


@app.post("/api/process")
def process(req: ProcessRequest):
    pipe = _get(req.image_id)
    return dataclasses.asdict(pipe.process(req.params))


@app.post("/api/export")
def export(req: ExportRequest):
    pipe = _get(req.image_id)
    if req.layer is None:
        body = build_zip(pipe.export_svgs(req.params))
        return Response(body, media_type="application/zip",
                        headers={"Content-Disposition": 'attachment; filename="stencils.zip"'})
    try:
        name, svg = pipe.export_layer(req.params, req.layer)
    except IndexError:
        raise HTTPException(404, "no such layer")
    return Response(svg, media_type="image/svg+xml",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


# Mounted last so /api routes take precedence.
if FRONTEND_DIST.is_dir():
    app.mount("/", StaticFiles(directory=FRONTEND_DIST, html=True), name="frontend")
