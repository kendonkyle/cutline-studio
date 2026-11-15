"""On-disk project store: <root>/<id>/{meta.json, image.png, blobs/<sha1>.png, preview.svg}."""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import threading
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated

import numpy as np
from PIL import Image, ImageOps
from pydantic import BaseModel, Field

MAX_WORKING_PX = 1600
DEFAULT_BG = [241, 177, 193]

_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_HASH_RE = re.compile(r"^[0-9a-f]{40}$")
_PNG_SIG = b"\x89PNG\r\n\x1a\n"

Channel = Annotated[int, Field(ge=0, le=255)]
Color = Annotated[list[Channel], Field(min_length=3, max_length=3)]


class Layer(BaseModel):
    color: Color
    stacked: bool = True
    visible: bool = True


def _default_layers() -> list[Layer]:
    return [Layer(color=list(DEFAULT_BG)), Layer(color=[255, 255, 255]), Layer(color=[0, 0, 0])]


class ProjectState(BaseModel):
    blur: float = Field(2.0, ge=0, le=6)
    edge_contrast: float = Field(5.0, ge=0, le=200)
    threshold: float = Field(0.35, ge=0, le=1)
    remove_speckles: float = Field(5.0, ge=0, le=40)
    rotations: int = Field(0, ge=0, le=3)
    background_color: Color = Field(default_factory=lambda: list(DEFAULT_BG))
    layers: list[Layer] = Field(default_factory=_default_layers, max_length=256)
    marks: str | None = None
    touchups: str | None = None


class ProjectSummary(BaseModel):
    id: str
    name: str
    created: str
    updated: str
    width: int
    height: int


class Project(ProjectSummary):
    state: ProjectState


def check_id(project_id: str) -> str:
    if not isinstance(project_id, str) or not _ID_RE.match(project_id):
        raise KeyError(project_id)
    return project_id


def valid_hash(h: str) -> bool:
    return isinstance(h, str) and bool(_HASH_RE.match(h))


def load_working_image(data: bytes) -> Image.Image:
    """Bytes -> upright RGB PIL image, transparency flattened onto white, long side <= 1600.
    ValueError if the bytes are not a decodable image."""
    try:
        im = Image.open(io.BytesIO(data))
        if im.format == "JPEG":
            im.draft(im.mode, (MAX_WORKING_PX, MAX_WORKING_PX))  # fast DCT downscale
        im.seek(0)  # first frame of animations
        im.load()
        im = ImageOps.exif_transpose(im)
        has_alpha = im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info
        if has_alpha:
            rgba = im.convert("RGBA")
            flat = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
            flat.alpha_composite(rgba)
            im = flat.convert("RGB")
        else:
            im = im.convert("RGB")
    except Exception as e:  # PIL raises many types (OSError, SyntaxError, bombs, ...)
        raise ValueError("not an image") from e
    w, h = im.size
    if w < 1 or h < 1:
        raise ValueError("not an image")
    if max(w, h) > MAX_WORKING_PX:
        s = MAX_WORKING_PX / max(w, h)
        im = im.resize((max(1, round(w * s)), max(1, round(h * s))), Image.LANCZOS)
    return im


class ProjectStore:
    def __init__(self, root: Path | str):
        self.root = Path(root)
        self._lock = threading.RLock()
        self._last_ts: datetime | None = None

    # ---------------------------------------------------------------- helpers
    def _now(self) -> str:
        """Strictly increasing ISO-8601 UTC timestamps (so 'newest first' is well defined)."""
        with self._lock:
            now = datetime.now(timezone.utc)
            if self._last_ts is not None and now <= self._last_ts:
                now = self._last_ts + timedelta(microseconds=1)
            self._last_ts = now
            return now.isoformat(timespec="microseconds")

    def _dir(self, project_id: str) -> Path:
        d = self.root / check_id(project_id)
        if not (d / "meta.json").is_file():
            raise KeyError(project_id)
        return d

    def _read_meta(self, project_id: str) -> dict:
        return json.loads((self._dir(project_id) / "meta.json").read_text())

    @staticmethod
    def _write_atomic(path: Path, data: bytes) -> None:
        tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        tmp.write_bytes(data)
        os.replace(tmp, path)

    def _write_meta(self, project_id: str, meta: dict) -> None:
        self._write_atomic(self.root / project_id / "meta.json", json.dumps(meta).encode())

    @staticmethod
    def _project(project_id: str, meta: dict) -> Project:
        return Project(id=project_id, **meta)

    def _blob_path(self, project_id: str, h: str) -> Path:
        if not valid_hash(h):
            raise KeyError(h)
        return self._dir(project_id) / "blobs" / f"{h}.png"

    # ---------------------------------------------------------------- projects
    def create(self, data: bytes, name: str) -> Project:
        im = load_working_image(data)
        project_id = uuid.uuid4().hex
        d = self.root / project_id
        (d / "blobs").mkdir(parents=True)
        im.save(d / "image.png", format="PNG", compress_level=3)
        ts = self._now()
        meta = {
            "name": (name or "").strip()[:200] or "Untitled",
            "created": ts, "updated": ts,
            "width": im.size[0], "height": im.size[1],
            "state": ProjectState().model_dump(),
        }
        with self._lock:
            self._write_meta(project_id, meta)
        return self._project(project_id, meta)

    def list(self) -> list[ProjectSummary]:
        out: list[ProjectSummary] = []
        if not self.root.is_dir():
            return out
        for d in self.root.iterdir():
            if not _ID_RE.match(d.name):
                continue
            try:
                meta = json.loads((d / "meta.json").read_text())
                meta.pop("state", None)
                out.append(ProjectSummary(id=d.name, **meta))
            except (OSError, ValueError, TypeError):
                continue  # half-written or deleted concurrently
        out.sort(key=lambda s: s.updated, reverse=True)
        return out

    def get(self, project_id: str) -> Project:
        return self._project(project_id, self._read_meta(project_id))

    def rename(self, project_id: str, name: str) -> Project:
        with self._lock:
            meta = self._read_meta(project_id)
            meta["name"] = (name or "").strip()[:200] or "Untitled"
            meta["updated"] = self._now()
            self._write_meta(project_id, meta)
        return self._project(project_id, meta)

    def delete(self, project_id: str) -> None:
        with self._lock:
            shutil.rmtree(self._dir(project_id))

    def save_state(self, project_id: str, state: ProjectState) -> Project:
        """Persist state. Rejects (ValueError) unknown blobs and blobs whose size doesn't match
        the image at state.rotations, so a saved project can always be rendered."""
        meta = self._read_meta(project_id)
        w, h = int(meta["width"]), int(meta["height"])
        want = (h, w) if state.rotations % 2 else (w, h)
        for blob in (state.marks, state.touchups):
            if blob is None:
                continue
            if not self.has_blob(project_id, blob):
                raise ValueError(f"unknown blob {blob!r}")
            with Image.open(self._blob_path(project_id, blob)) as im:  # reads the header only
                if im.size != want:
                    raise ValueError("blob size mismatch")
        with self._lock:
            meta = self._read_meta(project_id)
            meta["state"] = state.model_dump()
            meta["updated"] = self._now()
            self._write_meta(project_id, meta)
        return self._project(project_id, meta)

    def image(self, project_id: str, rot: int = 0) -> np.ndarray:
        """Working image (H, W, 3) uint8 rotated rot*90° clockwise."""
        with Image.open(self._dir(project_id) / "image.png") as im:
            arr = np.asarray(im.convert("RGB"))
        return np.ascontiguousarray(np.rot90(arr, k=-(int(rot) % 4)))

    # ---------------------------------------------------------------- blobs
    def put_blob(self, project_id: str, png: bytes) -> str:
        self._dir(project_id)
        if not png.startswith(_PNG_SIG):
            raise ValueError("not a PNG")
        try:
            with Image.open(io.BytesIO(png)) as im:
                if im.format != "PNG":
                    raise ValueError("not a PNG")
                im.verify()
        except Exception as e:
            raise ValueError("not a PNG") from e
        h = hashlib.sha1(png).hexdigest()
        path = self._blob_path(project_id, h)
        if not path.exists():
            path.parent.mkdir(exist_ok=True)
            self._write_atomic(path, png)
        return h

    def has_blob(self, project_id: str, h: str) -> bool:
        try:
            return self._blob_path(project_id, h).is_file()
        except KeyError:
            if not valid_hash(h):
                return False
            raise

    def get_blob(self, project_id: str, h: str) -> bytes:
        path = self._blob_path(project_id, h)
        if not path.is_file():
            raise KeyError(h)
        return path.read_bytes()

    def blob_array(self, project_id: str, h: str) -> np.ndarray:
        """Blob decoded as (H, W, 4) uint8 RGBA."""
        with Image.open(io.BytesIO(self.get_blob(project_id, h))) as im:
            return np.array(im.convert("RGBA"))

    # ---------------------------------------------------------------- preview
    def put_preview(self, project_id: str, svg: str) -> None:
        self._write_atomic(self._dir(project_id) / "preview.svg", svg.encode("utf-8"))

    def get_preview(self, project_id: str) -> str | None:
        p = self._dir(project_id) / "preview.svg"
        return p.read_text("utf-8") if p.is_file() else None
