"""Mask -> SVG path data (mm, y-down, absolute) via the potrace CLI."""
from __future__ import annotations

import os
import re
import shutil
import subprocess

import numpy as np

_FALLBACK_PATHS = ("/opt/homebrew/bin/potrace", "/usr/local/bin/potrace", "/usr/bin/potrace")

_PATH_D_RE = re.compile(r'<path\b[^>]*?\bd="([^"]*)"', re.S)
_TRANSFORM_RE = re.compile(
    r'<g\b[^>]*transform="translate\(([-\d.eE+]+)[ ,]+([-\d.eE+]+)\)\s*'
    r'scale\(([-\d.eE+]+)[ ,]+([-\d.eE+]+)\)"'
)
_VIEWBOX_RE = re.compile(r'viewBox="([-\d.eE+]+) ([-\d.eE+]+) ([-\d.eE+]+) ([-\d.eE+]+)"')
_TOKEN_RE = re.compile(r"[MmLlCcZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")

# number of coordinate pairs consumed per command repetition
_PAIRS = {"M": 1, "L": 1, "C": 3}


def _find_potrace() -> str | None:
    found = shutil.which("potrace")
    if found:
        return found
    for p in _FALLBACK_PATHS:
        if os.access(p, os.X_OK):
            return p
    return None


def _to_pbm(mask: np.ndarray) -> bytes:
    h, w = mask.shape
    # PBM P4: 1 = black = foreground for potrace; rows padded to whole bytes.
    return b"P4\n%d %d\n" % (w, h) + np.packbits(mask, axis=1).tobytes()


def _fmt(v: float) -> str:
    s = f"{v:.3f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def _rel_to_abs_mm(d: str, sx: float, sy: float, tx: float, ty: float, ox: float, oy: float) -> str:
    """Resolve potrace's (mostly relative) path into absolute, transformed coordinates.

    Point in raw path units (X, Y) maps to (sx*X + tx + ox, sy*Y + ty + oy)."""
    toks = _TOKEN_RE.findall(d)
    out: list[str] = []
    cx = cy = 0.0  # current point in raw units
    startx = starty = 0.0
    cmd = ""
    i, n = 0, len(toks)

    def emit(x: float, y: float) -> str:
        return f"{_fmt(sx * x + tx + ox)} {_fmt(sy * y + ty + oy)}"

    while i < n:
        t = toks[i]
        if t.isalpha():
            cmd = t
            i += 1
            if cmd in "Zz":
                out.append("Z")
                cx, cy = startx, starty
                continue
        elif not cmd or cmd in "Zz":
            raise ValueError(f"unexpected token {t!r} in potrace path")
        upper = cmd.upper()
        rel = cmd.islower()
        k = _PAIRS[upper]
        nums = toks[i : i + 2 * k]
        if len(nums) < 2 * k:
            raise ValueError("truncated potrace path data")
        i += 2 * k
        vals = [float(v) for v in nums]
        if rel:
            for j in range(0, 2 * k, 2):
                vals[j] += cx
                vals[j + 1] += cy
        pts = " ".join(emit(vals[j], vals[j + 1]) for j in range(0, 2 * k, 2))
        out.append(upper + pts)
        cx, cy = vals[-2], vals[-1]
        if upper == "M":
            startx, starty = cx, cy
            # subsequent implicit pairs after a moveto are linetos
            cmd = "l" if rel else "L"
    return "".join(out)


def trace_mask(
    mask: np.ndarray,
    px_per_mm: float,
    curve_smoothness: float,
    offset_mm: tuple[float, float] = (0, 0),
    turdsize: int = 2,
) -> str:
    """Trace a boolean paint mask to an SVG path `d` in mm (y-down, absolute, offset).

    Pixel (i, j) covers x in [j, j+1]/px_per_mm and y in [i, i+1]/px_per_mm.
    `turdsize`: potrace drops paths enclosing at most this many pixels."""
    mask = np.asarray(mask).astype(bool, copy=False)
    if mask.ndim != 2 or mask.size == 0 or not mask.any():
        return ""
    exe = _find_potrace()
    if exe is None:
        raise RuntimeError(
            "potrace binary not found; install it (e.g. `brew install potrace`) and ensure it is on PATH"
        )
    h, w = mask.shape
    cmd = [
        exe, "-b", "svg",
        "--alphamax", str(float(curve_smoothness)),
        "--opttolerance", "0.2",
        "--turdsize", str(max(0, int(turdsize))),
        "--flat",
        "-o", "-",
    ]
    proc = subprocess.run(cmd, input=_to_pbm(mask), capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(f"potrace failed: {proc.stderr.decode(errors='replace').strip()}")
    svg = proc.stdout.decode("ascii", errors="replace")

    ds = _PATH_D_RE.findall(svg)
    if not ds:
        return ""
    tm = _TRANSFORM_RE.search(svg)
    if not tm:
        raise RuntimeError("unexpected potrace SVG output (no group transform)")
    tx, ty, sx, sy = (float(v) for v in tm.groups())
    # viewBox units -> pixels (viewBox width corresponds to the mask width)
    vb = _VIEWBOX_RE.search(svg)
    vb_scale = (w / float(vb.group(3))) if vb else 1.0
    k = vb_scale / float(px_per_mm)  # viewBox units -> mm
    ox, oy = float(offset_mm[0]), float(offset_mm[1])
    return "".join(
        _rel_to_abs_mm(d, sx * k, sy * k, tx * k, ty * k, ox, oy) for d in ds
    )
