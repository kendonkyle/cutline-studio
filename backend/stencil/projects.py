"""Saved stencils on disk: <root>/<id>/{source, meta.json, state.json, thumb.png}.

`source` is the uploaded file exactly as it came, so reopening a project decodes the same picture
(and the stored strokes, which are in the photo's own pixels, still line up). meta.json holds the
name, dates and pixel size; state.json the editor state (the params plus the per-layer colour and
on/off choices); thumb.png the picture shown in the list (the photo until the editor sends a
picture of the stencil).
"""
from __future__ import annotations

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

import cv2
import numpy as np
from PIL import Image
from pydantic import BaseModel, Field, ValidationError

from .params import Params

THUMB_PX = 320  # long side of the photo thumbnail made on upload
MAX_THUMB_PX = 1024
MAX_THUMB_BYTES = 2 * 1024 * 1024
MAX_NAME = 200

_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_PNG_SIG = b"\x89PNG\r\n\x1a\n"

HexColor = Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")]


class EditorState(BaseModel):
    """What the editor needs to pick up where it left off. Overrides are per layer; null = auto."""

    params: Params
    color_overrides: list[HexColor | None] = Field(default_factory=list, max_length=8)
    enabled_overrides: list[bool | None] = Field(default_factory=list, max_length=8)


class ProjectSummary(BaseModel):
    id: str
    name: str
    created: str
    updated: str
    width_px: int
    height_px: int


class Project(ProjectSummary):
    # None until the editor first saves (or if the saved state no longer validates)
    state: EditorState | None = None


def check_id(project_id: str) -> str:
    """KeyError unless it looks like a project id (so it can never escape the store root)."""
    if not isinstance(project_id, str) or not _ID_RE.match(project_id):
        raise KeyError(project_id)
    return project_id


def clean_name(name: str | None) -> str:
    return (name or "").strip()[:MAX_NAME] or "Untitled"


def name_from_filename(filename: str | None) -> str:
    """'photos/chelsea.jpg' -> 'chelsea'."""
    base = re.split(r"[\\/]", filename or "")[-1]
    stem, dot, _ext = base.rpartition(".")
    return clean_name(stem if dot and stem else base)


def photo_thumb(img: np.ndarray) -> bytes:
    """RGB array -> PNG with the long side at most THUMB_PX."""
    h, w = img.shape[:2]
    s = min(1.0, THUMB_PX / max(h, w))
    if s < 1:
        img = cv2.resize(img, (max(1, round(w * s)), max(1, round(h * s))), interpolation=cv2.INTER_AREA)
    buf = io.BytesIO()
    Image.fromarray(img).save(buf, format="PNG")
    return buf.getvalue()


def check_thumb(png: bytes) -> None:
    """ValueError unless it is a PNG of at most MAX_THUMB_PX a side and MAX_THUMB_BYTES."""
    if len(png) > MAX_THUMB_BYTES:
        raise ValueError("thumbnail too large")
    if not png.startswith(_PNG_SIG):
        raise ValueError("not a PNG")
    try:
        with Image.open(io.BytesIO(png)) as im:
            fmt, (w, h) = im.format, im.size
            im.verify()
    except Exception as e:  # PIL raises many types for broken files
        raise ValueError("not a PNG") from e
    if fmt != "PNG":
        raise ValueError("not a PNG")
    if not (0 < w <= MAX_THUMB_PX and 0 < h <= MAX_THUMB_PX):
        raise ValueError(f"thumbnail must be at most {MAX_THUMB_PX} px a side")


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
        try:
            return json.loads((self._dir(project_id) / "meta.json").read_text())
        except FileNotFoundError:  # deleted meanwhile
            raise KeyError(project_id)

    @staticmethod
    def _write_atomic(path: Path, data: bytes) -> None:
        tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        tmp.write_bytes(data)
        os.replace(tmp, path)

    def _write_meta(self, project_id: str, meta: dict) -> None:
        self._write_atomic(self.root / project_id / "meta.json", json.dumps(meta).encode())

    # ---------------------------------------------------------------- projects
    def create(self, source: bytes, name: str, img: np.ndarray) -> ProjectSummary:
        """A new project from the uploaded bytes and their decoded picture."""
        project_id = uuid.uuid4().hex
        d = self.root / project_id
        d.mkdir(parents=True)
        try:
            (d / "source").write_bytes(source)
            (d / "thumb.png").write_bytes(photo_thumb(img))
            ts = self._now()
            h, w = img.shape[:2]
            meta = {"name": clean_name(name), "created": ts, "updated": ts,
                    "width_px": int(w), "height_px": int(h)}
            self._write_meta(project_id, meta)  # last: a project exists once it has meta.json
        except BaseException:
            shutil.rmtree(d, ignore_errors=True)
            raise
        return ProjectSummary(id=project_id, **meta)

    def list(self) -> list[ProjectSummary]:
        """Every project, most recently changed first."""
        out: list[ProjectSummary] = []
        if not self.root.is_dir():
            return out
        for d in self.root.iterdir():
            if not _ID_RE.match(d.name):
                continue
            try:
                out.append(ProjectSummary(id=d.name, **json.loads((d / "meta.json").read_text())))
            except (OSError, ValueError, TypeError):
                continue  # half-written, foreign or deleted meanwhile
        out.sort(key=lambda s: s.updated, reverse=True)
        return out

    def summary(self, project_id: str) -> ProjectSummary:
        return ProjectSummary(id=project_id, **self._read_meta(project_id))

    def get(self, project_id: str) -> Project:
        meta = self._read_meta(project_id)
        state = None
        path = self.root / project_id / "state.json"
        if path.is_file():
            try:
                # validated again on the way out: older states pick up new defaults
                state = EditorState.model_validate_json(path.read_bytes())
            except (OSError, ValidationError):
                state = None
        return Project(id=project_id, state=state, **meta)

    def source(self, project_id: str) -> bytes:
        try:
            return (self._dir(project_id) / "source").read_bytes()
        except FileNotFoundError:
            raise KeyError(project_id)

    def rename(self, project_id: str, name: str) -> ProjectSummary:
        with self._lock:
            meta = self._read_meta(project_id)
            meta["name"] = clean_name(name)
            meta["updated"] = self._now()
            self._write_meta(project_id, meta)
        return ProjectSummary(id=project_id, **meta)

    def delete(self, project_id: str) -> None:
        with self._lock:
            shutil.rmtree(self._dir(project_id))

    def save_state(self, project_id: str, state: EditorState) -> ProjectSummary:
        with self._lock:
            meta = self._read_meta(project_id)
            self._write_atomic(self.root / project_id / "state.json", state.model_dump_json().encode())
            meta["updated"] = self._now()
            self._write_meta(project_id, meta)
        return ProjectSummary(id=project_id, **meta)

    # ---------------------------------------------------------------- thumbnail
    def put_thumb(self, project_id: str, png: bytes) -> None:
        check_thumb(png)
        with self._lock:
            self._write_atomic(self._dir(project_id) / "thumb.png", png)

    def thumb(self, project_id: str) -> bytes:
        try:
            return (self._dir(project_id) / "thumb.png").read_bytes()
        except FileNotFoundError:
            raise KeyError(project_id)
