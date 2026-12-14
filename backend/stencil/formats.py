"""More export formats: one combined SVG, DXF (R12) per sheet, PNG per sheet at a chosen DPI.

All take the same absolute path data in sheet mm (y-down) as the per-layer SVGs, so every
format cuts exactly what the preview shows.
"""
from __future__ import annotations

import io
import math
from dataclasses import dataclass
from xml.sax.saxutils import escape, quoteattr

import cv2
import numpy as np
from PIL import Image

from .export import FRAME_STROKE_MM, _fmt, registration_marks_d
from .printpdf import _walk

# Curves are flattened to straight segments no further than this from the true curve.
FLATTEN_TOL_MM = 0.02
MAX_PNG_PIXELS = 80_000_000
PNG_TOO_LARGE = "PNG too large at this DPI (max 80 megapixels): choose a lower DPI"
INKSCAPE_NS = "http://www.inkscape.org/namespaces/inkscape"


@dataclass
class Sheet:
    """One cut sheet: a layer or a layer's touch-up sheet."""

    stem: str  # file name without extension, e.g. "layer-2-3a3a3a" or "layer-2-3a3a3a-touchup"
    label: str  # "Layer 2 #3a3a3a", "Layer 2 touch-up #3a3a3a"
    index: int
    color: str
    paint_d: str
    touchup: bool = False


# ---------------------------------------------------------------------- flattening
def _cubic(p0, p1, p2, p3, tol: float) -> list[tuple[float, float]]:
    """Points after p0 on a cubic Bezier, uniform steps with chord error <= tol."""
    dd = max(math.hypot(p0[0] - 2 * p1[0] + p2[0], p0[1] - 2 * p1[1] + p2[1]),
             math.hypot(p1[0] - 2 * p2[0] + p3[0], p1[1] - 2 * p2[1] + p3[1]))
    # |B''| <= 6 dd and the chord error of n uniform steps is <= max|B''| / (8 n^2)
    n = max(1, min(256, math.ceil(math.sqrt(3 * dd / (4 * tol))))) if dd > 0 else 1
    out = []
    for i in range(1, n + 1):
        t = i / n
        u = 1 - t
        a, b, c, d = u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t
        out.append((a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
                    a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]))
    return out


def flatten(d: str, tol: float = FLATTEN_TOL_MM) -> list[list[tuple[float, float]]]:
    """Path data -> closed polygons (one per subpath, without the repeated first point)."""
    polys: list[list[tuple[float, float]]] = []
    cur: list[tuple[float, float]] = []

    def close():
        nonlocal cur
        while len(cur) > 1 and math.isclose(cur[-1][0], cur[0][0], abs_tol=1e-9) \
                and math.isclose(cur[-1][1], cur[0][1], abs_tol=1e-9):
            cur.pop()
        if len(cur) >= 3:
            polys.append(cur)
        cur = []

    for op, v in _walk(d):
        if op == "M":
            close()
            cur = [(v[0], v[1])]
        elif op == "L":
            cur.append((v[0], v[1]))
        elif op == "C":
            p0 = cur[-1] if cur else (v[4], v[5])
            cur.extend(_cubic(p0, (v[0], v[1]), (v[2], v[3]), (v[4], v[5]), tol))
        else:  # Z
            close()
    close()
    return polys


# ---------------------------------------------------------------------- combined SVG
def build_combined_svg(sheets: list[Sheet], sheet_w: float, sheet_h: float, margin: float,
                       title: str) -> str:
    """One SVG holding every sheet as its own named group (an Inkscape layer). Each group has
    the full sheet frame, so the sheets stay aligned when a cutting app lays them out on
    separate mats. Cut areas are filled in the layer's colour, lightest layer first, so the
    file previews like the composite."""
    W, H = _fmt(sheet_w), _fmt(sheet_h)
    reg_d = registration_marks_d(sheet_w, sheet_h, margin)
    groups = []
    for s in sheets:
        gid = f"layer-{s.index + 1}" + ("-touchup" if s.touchup else "")
        col = quoteattr(s.color)
        parts = [f'<rect x="0" y="0" width="{W}" height="{H}" fill="none" stroke={col} '
                 f'stroke-width="{_fmt(FRAME_STROKE_MM)}"/>']
        if s.paint_d:
            parts.append(f'<path d={quoteattr(s.paint_d)} fill={col} fill-rule="evenodd"/>')
        if reg_d:
            parts.append(f'<path d="{reg_d}" fill={col} fill-rule="evenodd"/>')
        touch = ' data-touchup="true"' if s.touchup else ""
        groups.append(
            f'<g id="{gid}" inkscape:groupmode="layer" inkscape:label={quoteattr(s.label)} '
            f'data-layer="{s.index}" data-color={col}{touch}>\n'
            f"<title>{escape(s.label)}</title>\n" + "\n".join(parts) + "\n</g>"
        )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="{INKSCAPE_NS}" version="1.1" '
        f'width="{W}mm" height="{H}mm" viewBox="0 0 {W} {H}">\n'
        f"<title>{escape(title)}</title>\n" + "\n".join(groups) + "\n</svg>\n"
    )


# ---------------------------------------------------------------------- DXF (R12)
def _dxf_polyline(out: list[str], layer: str, pts: list[tuple[float, float]], sheet_h: float):
    out += ["0", "POLYLINE", "8", layer, "66", "1", "70", "1",
            "10", "0.0", "20", "0.0", "30", "0.0"]
    for x, y in pts:
        # DXF is y-up: flip about the sheet so the drawing reads the same way round
        out += ["0", "VERTEX", "8", layer, "10", _fmt(x), "20", _fmt(sheet_h - y), "30", "0.0"]
    out += ["0", "SEQEND", "8", layer]


DXF_LAYERS = (("CUT", 7), ("FRAME", 5), ("MARKS", 1))  # (name, ACI colour)


def build_dxf(paint_d: str, sheet_w: float, sheet_h: float, margin: float) -> str:
    """AutoCAD R12 ASCII DXF in millimetres: closed polylines on layer CUT (curves flattened to
    FLATTEN_TOL_MM), the sheet outline on FRAME and the registration marks on MARKS."""
    out: list[str] = [
        "0", "SECTION", "2", "HEADER",
        "9", "$ACADVER", "1", "AC1009",
        "9", "$INSBASE", "10", "0.0", "20", "0.0", "30", "0.0",
        "9", "$EXTMIN", "10", "0.0", "20", "0.0", "30", "0.0",
        "9", "$EXTMAX", "10", _fmt(sheet_w), "20", _fmt(sheet_h), "30", "0.0",
        "0", "ENDSEC",
        "0", "SECTION", "2", "TABLES",
        "0", "TABLE", "2", "LTYPE", "70", "1",
        "0", "LTYPE", "2", "CONTINUOUS", "70", "0", "3", "Solid line", "72", "65", "73", "0",
        "40", "0.0",
        "0", "ENDTAB",
        "0", "TABLE", "2", "LAYER", "70", str(len(DXF_LAYERS)),
    ]
    for name, aci in DXF_LAYERS:
        out += ["0", "LAYER", "2", name, "70", "0", "62", str(aci), "6", "CONTINUOUS"]
    out += ["0", "ENDTAB", "0", "ENDSEC", "0", "SECTION", "2", "ENTITIES"]
    for poly in flatten(paint_d):
        _dxf_polyline(out, "CUT", poly, sheet_h)
    _dxf_polyline(out, "FRAME", [(0, 0), (sheet_w, 0), (sheet_w, sheet_h), (0, sheet_h)], sheet_h)
    for poly in flatten(registration_marks_d(sheet_w, sheet_h, margin)):
        _dxf_polyline(out, "MARKS", poly, sheet_h)
    out += ["0", "ENDSEC", "0", "EOF"]
    return "\r\n".join(out) + "\r\n"


# ---------------------------------------------------------------------- PNG
def png_size(sheet_w: float, sheet_h: float, dpi: int) -> tuple[int, int]:
    s = dpi / 25.4
    return max(1, round(sheet_w * s)), max(1, round(sheet_h * s))


def build_png(paint_d: str, sheet_w: float, sheet_h: float, margin: float, dpi: int) -> bytes:
    """Black cut areas, registration marks and sheet outline on white, at `dpi` (stored in the
    file, so it prints at true size). ValueError(PNG_TOO_LARGE) above MAX_PNG_PIXELS."""
    w, h = png_size(sheet_w, sheet_h, dpi)
    if w * h > MAX_PNG_PIXELS:
        raise ValueError(PNG_TOO_LARGE)
    img = np.full((h, w), 255, np.uint8)
    s = dpi / 25.4
    shift = 4  # sub-pixel precision: 1/16 px
    k = s * (1 << shift)

    def fill(d: str):
        polys = [np.round(np.asarray(p, np.float64) * k).astype(np.int32) for p in flatten(d)]
        if polys:
            # several contours in one call fill with the even-odd rule, like the SVG
            cv2.fillPoly(img, polys, 0, lineType=cv2.LINE_8, shift=shift)

    fill(paint_d)
    fill(registration_marks_d(sheet_w, sheet_h, margin))
    t = max(1, round(FRAME_STROKE_MM * s))
    img[:t, :] = 0
    img[-t:, :] = 0
    img[:, :t] = 0
    img[:, -t:] = 0
    buf = io.BytesIO()
    Image.fromarray(img).save(buf, format="PNG", dpi=(dpi, dpi), optimize=False)
    return buf.getvalue()
