"""HTTP API for Paint by Numbers, mounted under /api/pbn by the main app.

Images live in memory (like the Stencil Creator): the most recent MAX_IMAGES are kept."""
from __future__ import annotations

import dataclasses
import io
import threading
import uuid
from collections import OrderedDict
from typing import Literal

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import Response
from PIL import Image
from pydantic import BaseModel, Field

from stencil.export import build_zip
from stencil.separation import TOO_LARGE, load_image, resize_max

from .export import painted_svg, palette_csv, template_svg
from .params import Params, Style
from .pipeline import Pipeline, Superseded

MAX_IMAGES = 6
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
STORE_MAX_PX = 2400  # = Params.detail_px maximum; nothing larger is ever processed
ORIGINAL_PREVIEW_PX = 1500
BASENAME = "paint-by-numbers"

router = APIRouter(prefix="/api/pbn")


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
    style: Style = Field(default_factory=Style)
    kind: Literal["template", "painted", "palette", "zip"] = "template"


def _get(image_id: str) -> _Slot:
    with _store_lock:
        slot = _store.get(image_id)
        if slot is None:
            raise HTTPException(404, "unknown image_id")
        _store.move_to_end(image_id)
        return slot


@router.post("/image")
def upload_image(file: UploadFile = File(...)):
    data = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "file too large (max 50 MB)")
    try:
        img = load_image(data)
    except ValueError as e:
        raise HTTPException(400, TOO_LARGE if str(e) == TOO_LARGE else "unsupported image")
    del data
    img = resize_max(img, STORE_MAX_PX)
    image_id = uuid.uuid4().hex
    with _store_lock:
        _store[image_id] = _Slot(Pipeline(img))
        while len(_store) > MAX_IMAGES:
            _store.popitem(last=False)
    h, w = img.shape[:2]
    return {"image_id": image_id, "width_px": int(w), "height_px": int(h)}


@router.get("/image/{image_id}")
def get_image(image_id: str):
    pipe = _get(image_id).pipe
    buf = io.BytesIO()
    Image.fromarray(resize_max(pipe.img, ORIGINAL_PREVIEW_PX)).save(buf, format="PNG")
    return Response(buf.getvalue(), media_type="image/png")


# Sync endpoints run in FastAPI's threadpool, so waiting on a pipeline lock never blocks
# the event loop.
@router.post("/process")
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


@router.post("/export")
def export(req: ExportRequest):
    """Never superseded; same processing (and caches) as the preview."""
    res = _get(req.image_id).pipe.process(req.params)
    files = {
        "template": (f"{BASENAME}-template.svg", "image/svg+xml", lambda: template_svg(res, req.style)),
        "painted": (f"{BASENAME}-painted.svg", "image/svg+xml", lambda: painted_svg(res, req.style)),
        "palette": (f"{BASENAME}-palette.csv", "text/csv", lambda: palette_csv(res, req.style)),
    }
    if req.kind == "zip":
        body = build_zip({name: make() for name, _, make in files.values()})
        name, media = f"{BASENAME}.zip", "application/zip"
    else:
        name, media, make = files[req.kind]
        body = make()
    return Response(body, media_type=media,
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})
