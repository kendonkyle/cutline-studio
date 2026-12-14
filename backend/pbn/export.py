"""Printable SVG sheets (real mm size), palette CSV and zip for a paint-by-numbers result.

The picture keeps the pipeline's pixel geometry inside a group scaled to mm, so the export
draws exactly what the preview shows. Number sizing mirrors frontend/src/pbn/render.ts:
    size = min(font_mm * ppm, max(fit, MIN_FONT_MM * ppm)),  baseline = y + BASELINE_EM * size
"""
from __future__ import annotations

import math
from xml.sax.saxutils import escape, quoteattr

from .params import Style
from .pipeline import DIGIT_H_EM, Result

MARGIN_MM = 10.0
MIN_FONT_MM = 1.0
BASELINE_EM = DIGIT_H_EM / 2  # shifts the baseline so the numeral is centred on (x, y)
FONT_FAMILY = "Arial, Helvetica, sans-serif"
SEAM_PX = 0.6  # painted sheet: same-colour stroke that hides hairline seams between fills

# Colour key below the picture (mm)
KEY_GAP_MM = 8.0
KEY_CELL_W_MM = 32.0
KEY_CELL_H_MM = 11.0
KEY_SWATCH_MM = 8.0
KEY_NUMBER_MM = 4.0
KEY_HEX_MM = 2.6


def _f(v: float) -> str:
    s = f"{v:.3f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def colors_for(res: Result, style: Style) -> list[str]:
    auto = [e.color for e in res.palette]
    if style.palette and len(style.palette) == len(auto):
        return list(style.palette)
    return auto


def font_px(res: Result, style: Style, fit: float) -> float:
    ppm = res.px_per_mm
    return min(style.font_mm * ppm, max(fit, MIN_FONT_MM * ppm))


def _paths_by_color(res: Result) -> list[str]:
    """One combined path per palette colour (regions never overlap, so nonzero fill holds)."""
    parts: list[list[str]] = [[] for _ in res.palette]
    for r in res.regions:
        parts[r.c].append(r.d)
    return ["".join(p) for p in parts]


def _key_rows(res: Result) -> tuple[int, int]:
    cols = max(1, int(res.image_w_mm // KEY_CELL_W_MM))
    return cols, math.ceil(len(res.palette) / cols)


def _sheet(res: Result, with_key: bool) -> tuple[float, float]:
    w = res.image_w_mm + 2 * MARGIN_MM
    h = res.image_h_mm + 2 * MARGIN_MM
    if with_key and res.palette:
        h += KEY_GAP_MM + _key_rows(res)[1] * KEY_CELL_H_MM
    return w, h


def _open(res: Result, title: str, with_key: bool) -> list[str]:
    w, h = _sheet(res, with_key)
    W, H = _f(w), _f(h)
    return [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        f'<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="{W}mm" height="{H}mm" '
        f'viewBox="0 0 {W} {H}">\n',
        f"<title>{escape(title)}</title>\n",
        f'<rect x="0" y="0" width="{W}" height="{H}" fill="#ffffff"/>\n',
        f'<g id="picture" transform="translate({_f(MARGIN_MM)} {_f(MARGIN_MM)}) '
        f'scale({_f(1 / res.px_per_mm)})">\n',
    ]


def template_svg(res: Result, style: Style) -> str:
    colors = colors_for(res, style)
    ppm = res.px_per_mm
    out = _open(res, "Paint by numbers — template", style.legend)
    if style.tint > 0:
        out.append(f'<g id="tint" fill-opacity="{_f(style.tint)}">')
        for color, d in zip(colors, _paths_by_color(res)):
            if d:
                out.append(f"<path d={quoteattr(d)} fill={quoteattr(color)}/>")
        out.append("</g>\n")
    out.append(
        f'<path id="outlines" d={quoteattr(res.outline_d)} fill="none" '
        f'stroke={quoteattr(style.line_color)} stroke-width="{_f(style.line_mm * ppm)}" '
        'stroke-linejoin="round" stroke-linecap="round"/>\n'
    )
    out.append(f'<g id="numbers" font-family={quoteattr(FONT_FAMILY)} text-anchor="middle" '
               f'fill={quoteattr(style.line_color)}>\n')
    for r in res.regions:
        size = font_px(res, style, r.fit)
        out.append(f'<text x="{_f(r.x)}" y="{_f(r.y + BASELINE_EM * size)}" '
                   f'font-size="{_f(size)}">{r.c + 1}</text>\n')
    out.append("</g>\n</g>\n")
    if style.legend and res.palette:
        out.append(_key(res, colors, style))
    out.append("</svg>\n")
    return "".join(out)


def _key(res: Result, colors: list[str], style: Style) -> str:
    cols, _ = _key_rows(res)
    top = MARGIN_MM + res.image_h_mm + KEY_GAP_MM
    out = [f'<g id="key" font-family={quoteattr(FONT_FAMILY)}>\n']
    for i, (e, color) in enumerate(zip(res.palette, colors)):
        x = MARGIN_MM + (i % cols) * KEY_CELL_W_MM
        y = top + (i // cols) * KEY_CELL_H_MM
        tx = x + KEY_SWATCH_MM + 2
        out.append(
            f'<rect x="{_f(x)}" y="{_f(y)}" width="{_f(KEY_SWATCH_MM)}" height="{_f(KEY_SWATCH_MM)}" '
            f'rx="1" fill={quoteattr(color)} stroke="#555555" stroke-width="0.2"/>'
            f'<text x="{_f(tx)}" y="{_f(y + KEY_NUMBER_MM)}" font-size="{_f(KEY_NUMBER_MM)}" '
            f'font-weight="bold" fill="#222222">{e.number}</text>'
            f'<text x="{_f(tx)}" y="{_f(y + KEY_SWATCH_MM - 0.2)}" font-size="{_f(KEY_HEX_MM)}" '
            f'fill="#555555">{escape(color)}</text>\n'
        )
    out.append("</g>\n")
    return "".join(out)


def painted_svg(res: Result, style: Style) -> str:
    """The finished look: every region filled with its colour (no lines, no numbers)."""
    colors = colors_for(res, style)
    out = _open(res, "Paint by numbers — painted", False)
    for color, d in zip(colors, _paths_by_color(res)):
        if d:
            out.append(f"<path d={quoteattr(d)} fill={quoteattr(color)} stroke={quoteattr(color)} "
                       f'stroke-width="{_f(SEAM_PX)}" stroke-linejoin="round"/>\n')
    out.append("</g>\n</svg>\n")
    return "".join(out)


def palette_csv(res: Result, style: Style) -> str:
    rows = ["number,hex,r,g,b,area_percent,regions"]
    for e, color in zip(res.palette, colors_for(res, style)):
        r, g, b = (int(color[i:i + 2], 16) for i in (1, 3, 5))
        rows.append(f"{e.number},{color},{r},{g},{b},{e.area_pct:.2f},{e.regions}")
    return "\n".join(rows) + "\n"
