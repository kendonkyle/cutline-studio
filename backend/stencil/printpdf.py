"""Print-ready PDF of stencil sheets at true size, split across pages when needed.

No dependencies: a small PDF writer with vector paths (the traced path data, in mm),
Flate-compressed streams and the base-14 Helvetica fonts. Each sheet's cut shapes are one Form
XObject that every page of that sheet reuses, clipped to the page's printable area.

Coordinates: pages are drawn in mm, y-down, origin at the paper's top-left (one `cm` per page
converts to PDF points, y-up). A page shows the sheet region whose top-left is its tile's
(x, y); that is negative when a sheet smaller than the paper is centred on one page.

`plan_pages` is mirrored by frontend/src/printLayout.ts (page grid on the preview, page count).
"""
from __future__ import annotations

import math
import re
import zlib
from dataclasses import dataclass

from .params import PrintOptions

PT_PER_MM = 72.0 / 25.4
PAPERS_MM: dict[str, tuple[float, float]] = {  # portrait width, height
    "a4": (210.0, 297.0),
    "letter": (215.9, 279.4),
    "a3": (297.0, 420.0),
    "tabloid": (279.4, 431.8),
}
PAPER_NAMES = {"a4": "A4", "letter": "Letter", "a3": "A3", "tabloid": "Tabloid"}
HEADER_MM = 7.0  # label band at the top of the printable area
FONT_MM = 3.0
FRAME_MM = 0.2
INK_SAVER_LINE_MM = 0.3
GUIDE_LINE_MM = 0.25
GUIDE_DASH_MM = (2.0, 1.5)
GUIDE_GREY = 0.4
CROSS_MAX_MM = 6.0
CROSS_MIN_OVERLAP_MM = 3.0
SCALE_SQUARE_MM = 50.0
MAP_GRID_RGB = (0.16, 0.42, 1.0)

# Helvetica advance widths (1/1000 em), ASCII 32..126, for wrapping and right-aligning text.
_HELV = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
]


@dataclass(frozen=True)
class Tile:
    row: int
    col: int
    x: float  # sheet mm shown at the printable area's top-left
    y: float
    label: str


@dataclass(frozen=True)
class Layout:
    paper: str
    orientation: str  # "portrait" | "landscape"
    paper_w: float
    paper_h: float
    area_x: float  # printable area below the header, on the paper (mm)
    area_y: float
    area_w: float
    area_h: float
    overlap: float
    rows: int
    cols: int
    tiles: tuple[Tile, ...]

    @property
    def pages(self) -> int:
        return self.rows * self.cols


@dataclass(frozen=True)
class PrintSheet:
    title: str  # "Layer 2 of 4"
    color: str  # hex, shown as a swatch and in the header
    paint_d: str  # cut shapes, sheet mm (absolute M/L/C/Z)
    note: str = ""  # extra header text, e.g. when to spray it
    # only print the pages that hold some of its shapes (touch-up sheets: a few small holes)
    partial: bool = False


def row_label(r: int) -> str:
    return chr(65 + r) if r < 26 else chr(64 + r // 26) + chr(65 + r % 26)


def _axis(size: float, avail: float, overlap: float) -> list[float]:
    """Start positions (sheet mm) of the pages along one axis."""
    eps = 1e-6
    if size <= avail + eps:
        return [-(avail - size) / 2.0]  # fits: centred
    step = avail - overlap
    n = math.ceil((size - overlap) / step - eps)
    return [i * step for i in range(n)]


def _layout(sheet_w: float, sheet_h: float, opts: PrintOptions, landscape: bool) -> Layout:
    pw, ph = PAPERS_MM[opts.paper]
    if landscape:
        pw, ph = ph, pw
    m = float(opts.page_margin_mm)
    aw = pw - 2 * m
    ah = ph - 2 * m - HEADER_MM
    ov = min(float(opts.overlap_mm), aw / 2, ah / 2)
    xs = _axis(sheet_w, aw, ov)
    ys = _axis(sheet_h, ah, ov)
    tiles = tuple(
        Tile(r, c, xs[c], ys[r], f"{row_label(r)}{c + 1}")
        for r in range(len(ys)) for c in range(len(xs))
    )
    return Layout(
        paper=opts.paper, orientation="landscape" if landscape else "portrait",
        paper_w=pw, paper_h=ph, area_x=m, area_y=m + HEADER_MM, area_w=aw, area_h=ah,
        overlap=ov, rows=len(ys), cols=len(xs), tiles=tiles,
    )


def plan_pages(sheet_w: float, sheet_h: float, opts: PrintOptions) -> Layout:
    """Page grid for one sheet. Auto orientation: fewer pages; on a tie, the paper's long side
    follows the sheet's long side."""
    if opts.orientation == "portrait":
        return _layout(sheet_w, sheet_h, opts, False)
    if opts.orientation == "landscape":
        return _layout(sheet_w, sheet_h, opts, True)
    por = _layout(sheet_w, sheet_h, opts, False)
    lan = _layout(sheet_w, sheet_h, opts, True)
    if por.pages != lan.pages:
        return por if por.pages < lan.pages else lan
    return lan if sheet_w > sheet_h else por


# ---------------------------------------------------------------------------- PDF helpers
def _n(v: float) -> str:
    s = f"{v:.3f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def _rgb(hex_color: str, fallback=(0.0, 0.0, 0.0)) -> tuple[float, float, float]:
    m = re.fullmatch(r"#?([0-9a-fA-F]{6})", hex_color.strip())
    if not m:
        return fallback
    v = int(m.group(1), 16)
    return ((v >> 16) / 255.0, ((v >> 8) & 255) / 255.0, (v & 255) / 255.0)


def _pdf_str(s: str) -> str:
    """PDF string literal (WinAnsi), ASCII-only via octal escapes."""
    out = []
    for b in s.encode("cp1252", errors="replace"):
        c = chr(b)
        if c in "\\()":
            out.append("\\" + c)
        elif 32 <= b < 127:
            out.append(c)
        else:
            out.append(f"\\{b:03o}")
    return "(" + "".join(out) + ")"


def text_width(s: str, size: float, bold: bool = False) -> float:
    w = sum(_HELV[ord(c) - 32] if 32 <= ord(c) < 127 else 556 for c in s)
    return w / 1000.0 * size * (1.06 if bold else 1.0)


def _wrap(s: str, size: float, width: float) -> list[str]:
    lines: list[str] = []
    cur = ""
    for word in s.split(" "):
        cand = word if not cur else cur + " " + word
        if cur and text_width(cand, size) > width:
            lines.append(cur)
            cur = word
        else:
            cur = cand
    if cur:
        lines.append(cur)
    return lines


def _text(x: float, y: float, s: str, size: float = FONT_MM, bold: bool = False) -> str:
    """Text with its baseline at (x, y) in the y-down mm page space."""
    font = "/F2" if bold else "/F1"
    return f"BT {font} {_n(size)} Tf 1 0 0 -1 {_n(x)} {_n(y)} Tm {_pdf_str(s)} Tj ET"


_TOK = re.compile(r"[A-Za-z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")
_ARGS = {"M": 2, "L": 2, "C": 6}
_OPS = {"M": "m", "L": "l", "C": "c"}


def _walk(d: str):
    """Yield ("M"|"L"|"C", absolute coords) and ("Z", []) for SVG path data (M/L/C/Z,
    absolute or relative, implicit repeats)."""
    toks = _TOK.findall(d)
    cmd: str | None = None
    cx = cy = sx = sy = 0.0
    i, n = 0, len(toks)
    while i < n:
        t = toks[i]
        if t.isalpha():
            cmd = t
            i += 1
            if cmd in "Zz":
                yield "Z", []
                cx, cy = sx, sy
                continue
            if cmd.upper() not in _ARGS:
                raise ValueError(f"unsupported path command {cmd!r}")
        elif cmd is None or cmd in "Zz":
            raise ValueError("path data must start with a command")
        up = cmd.upper()
        k = _ARGS[up]
        if i + k > n:
            raise ValueError("truncated path data")
        vals = [float(v) for v in toks[i:i + k]]
        i += k
        if cmd.islower():
            for j in range(0, k, 2):
                vals[j] += cx
                vals[j + 1] += cy
        yield up, vals
        cx, cy = vals[-2], vals[-1]
        if up == "M":
            sx, sy = cx, cy
            cmd = "l" if cmd.islower() else "L"  # implicit pairs after a moveto are linetos


def path_ops(d: str) -> str:
    """SVG path data (M/L/C/Z, absolute or relative) -> PDF path construction operators."""
    return "\n".join("h" if op == "Z" else " ".join(_n(v) for v in vals) + " " + _OPS[op]
                     for op, vals in _walk(d))


def subpath_boxes(d: str) -> list[tuple[float, float, float, float]]:
    """(x0, y0, x1, y1) of every subpath, control points included (never too small)."""
    boxes: list[list[float]] = []
    for op, vals in _walk(d):
        if op == "M":
            boxes.append([vals[0], vals[1], vals[0], vals[1]])
        for j in range(0, len(vals), 2):
            b = boxes[-1]
            b[0], b[1] = min(b[0], vals[j]), min(b[1], vals[j + 1])
            b[2], b[3] = max(b[2], vals[j]), max(b[3], vals[j + 1])
    return [(b[0], b[1], b[2], b[3]) for b in boxes]


def sheet_tiles(lay: Layout, sheet: PrintSheet) -> list[Tile]:
    """The pages a sheet is printed on: all of them, or for a partial sheet only those whose
    printable area meets one of its shapes."""
    if not sheet.partial or lay.pages == 1:
        return list(lay.tiles)
    boxes = subpath_boxes(sheet.paint_d)
    return [t for t in lay.tiles
            if any(x0 < t.x + lay.area_w and x1 > t.x and y0 < t.y + lay.area_h and y1 > t.y
                   for x0, y0, x1, y1 in boxes)]


def _cross(cx: float, cy: float, size: float) -> str:
    h = size / 2
    return f"{_n(cx - h)} {_n(cy)} m {_n(cx + h)} {_n(cy)} l {_n(cx)} {_n(cy - h)} m {_n(cx)} {_n(cy + h)} l S"


class _Writer:
    def __init__(self) -> None:
        self._objs: list[bytes | None] = []

    def reserve(self) -> int:
        self._objs.append(None)
        return len(self._objs)

    def put(self, num: int, body: bytes | str) -> int:
        self._objs[num - 1] = body.encode("latin-1") if isinstance(body, str) else body
        return num

    def add(self, body: bytes | str) -> int:
        return self.put(self.reserve(), body)

    def stream(self, head: str, data: str) -> int:
        z = zlib.compress(data.encode("latin-1"), 6)
        return self.add(f"<< {head} /Length {len(z)} /Filter /FlateDecode >>\nstream\n".encode()
                        + z + b"\nendstream")

    def finish(self, root: int, info: int) -> bytes:
        out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
        offsets = []
        for i, body in enumerate(self._objs, 1):
            assert body is not None, f"object {i} reserved but never written"
            offsets.append(len(out))
            out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
        xref = len(out)
        size = len(self._objs) + 1
        out += f"xref\n0 {size}\n0000000000 65535 f \n".encode()
        out += b"".join(f"{o:010d} 00000 n \n".encode() for o in offsets)
        out += (f"trailer\n<< /Size {size} /Root {root} 0 R /Info {info} 0 R >>\n"
                f"startxref\n{xref}\n%%EOF\n").encode()
        return bytes(out)


# ---------------------------------------------------------------------------- document
def build_print_pdf(
    sheets: list[PrintSheet],
    sheet_w: float,
    sheet_h: float,
    marks_d: str,
    opts: PrintOptions,
    composite: list[tuple[str, str]],
    substrate: str,
    title: str = "Stencil",
) -> bytes:
    """Cover page (instructions, scale check, sheet list, assembly map) + every sheet's pages.

    `composite`: (colour, paint_d) of the layers that make up the finished picture, lightest
    first, for the assembly map. `marks_d`: registration marks in sheet mm."""
    lay = plan_pages(sheet_w, sheet_h, opts)
    w = _Writer()
    catalog = w.reserve()
    pages_obj = w.reserve()
    resources = w.reserve()
    f1 = w.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    f2 = w.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold "
               "/Encoding /WinAnsiEncoding >>")

    bbox = f"/BBox [0 0 {_n(sheet_w)} {_n(sheet_h)}]"
    forms: dict[tuple[str, str], str] = {}  # (paint_d, paint op) -> resource name
    xobjects: dict[str, int] = {}

    def form(d: str, op: str) -> str | None:
        if not d:
            return None
        key = (d, op)
        if key not in forms:
            name = f"X{len(forms)}"
            xobjects[name] = w.stream(f"/Type /XObject /Subtype /Form {bbox} /Resources << >>",
                                      path_ops(d) + "\n" + op)
            forms[key] = name
        return forms[key]

    sheet_op = "S" if opts.ink_saver else "f*"
    sheet_forms = [form(s.paint_d, sheet_op) for s in sheets]
    map_forms = [(c, form(d, "f*")) for c, d in composite]
    marks = path_ops(marks_d) + "\nf*" if marks_d else ""

    k = PT_PER_MM
    page_w_pt, page_h_pt = lay.paper_w * k, lay.paper_h * k
    to_mm = f"{_n(k)} 0 0 {_n(-k)} 0 {_n(page_h_pt)} cm"
    page_ids: list[int] = []

    def add_page(content: list[str]) -> None:
        c = w.stream("", "q " + to_mm + "\n" + "\n".join(content) + "\nQ")
        page_ids.append(w.add(
            f"<< /Type /Page /Parent {pages_obj} 0 R /MediaBox [0 0 {_n(page_w_pt)} "
            f"{_n(page_h_pt)}] /Resources {resources} 0 R /Contents {c} 0 R >>"))

    tiles = [sheet_tiles(lay, s) for s in sheets]
    first_pages = []
    p = 2
    for ts in tiles:
        first_pages.append(p)
        p += len(ts)
    total_pages = p - 1
    add_page(_cover(lay, sheets, tiles, first_pages, total_pages, sheet_w, sheet_h, opts,
                    map_forms, substrate, title))
    for s, fname, ts in zip(sheets, sheet_forms, tiles):
        for i, t in enumerate(ts):
            add_page(_sheet_page(lay, t, i, len(ts), s, fname, marks, sheet_w, sheet_h, opts))

    xo = " ".join(f"/{name} {num} 0 R" for name, num in xobjects.items())
    w.put(resources, f"<< /Font << /F1 {f1} 0 R /F2 {f2} 0 R >> /XObject << {xo} >> >>")
    w.put(pages_obj, f"<< /Type /Pages /Kids [{' '.join(f'{i} 0 R' for i in page_ids)}] "
                     f"/Count {len(page_ids)} >>")
    w.put(catalog, f"<< /Type /Catalog /Pages {pages_obj} 0 R >>")
    info = w.add(f"<< /Title {_pdf_str(title)} /Producer (Cutline Studio) >>")
    return w.finish(catalog, info)


def _guides(lay: Layout, t: Tile) -> list[str]:
    """Dashed trim lines along the middle of each overlap shared with a neighbour, with crosses
    on them. Drawn in sheet mm, so both neighbours print them at the same place."""
    ov = lay.overlap
    if lay.pages == 1 or ov <= 0:
        return []
    aw, ah = lay.area_w, lay.area_h
    lines: list[tuple[float, float, float, float]] = []
    crosses: list[tuple[float, float]] = []
    for has, xm in ((t.col > 0, t.x + ov / 2), (t.col < lay.cols - 1, t.x + aw - ov / 2)):
        if has:
            lines.append((xm, t.y, xm, t.y + ah))
            crosses += [(xm, t.y + ah / 4), (xm, t.y + 3 * ah / 4)]
    for has, ym in ((t.row > 0, t.y + ov / 2), (t.row < lay.rows - 1, t.y + ah - ov / 2)):
        if has:
            lines.append((t.x, ym, t.x + aw, ym))
            crosses += [(t.x + aw / 4, ym), (t.x + 3 * aw / 4, ym)]
    g = _n(GUIDE_GREY)
    out = [f"{g} G {_n(GUIDE_LINE_MM)} w 0 J [{_n(GUIDE_DASH_MM[0])} {_n(GUIDE_DASH_MM[1])}] 0 d"]
    out += [f"{_n(a)} {_n(b)} m {_n(c)} {_n(d)} l S" for a, b, c, d in lines]
    size = min(CROSS_MAX_MM, ov - 1.0)
    if ov >= CROSS_MIN_OVERLAP_MM:
        out.append("[] 0 d")
        out += [_cross(x, y, size) for x, y in crosses]
    return out


def _sheet_page(lay: Layout, t: Tile, i: int, count: int, s: PrintSheet, fname: str | None,
                marks: str, sheet_w: float, sheet_h: float, opts: PrintOptions) -> list[str]:
    m = float(opts.page_margin_mm)
    parts = [s.title, s.color]
    if s.note:
        parts.append(s.note)
    if lay.pages > 1:
        parts.append(f"page {t.label} ({i + 1} of {count})")
    header = " · ".join(parts)
    r, g, b = _rgb(s.color)
    sw = 4.0
    out = [
        f"{_n(r)} {_n(g)} {_n(b)} rg 0 G 0.15 w {_n(m)} {_n(m + 0.6)} {_n(sw)} {_n(sw)} re B",
        "0 g", _text(m + sw + 2, m + 4.0, header),
        # everything below is clipped to the printable area and drawn in sheet mm
        f"q {_n(lay.area_x)} {_n(lay.area_y)} {_n(lay.area_w)} {_n(lay.area_h)} re W n",
        f"1 0 0 1 {_n(lay.area_x - t.x)} {_n(lay.area_y - t.y)} cm",
    ]
    if fname:
        if opts.ink_saver:
            out.append(f"0 G {_n(INK_SAVER_LINE_MM)} w 1 j [] 0 d /{fname} Do")
        else:
            out.append(f"0 g /{fname} Do")
    if marks:
        out += ["0 g", marks]
    out.append(f"0 G {_n(FRAME_MM)} w [] 0 d 0 0 {_n(sheet_w)} {_n(sheet_h)} re S")
    out += _guides(lay, t)
    out.append("Q")
    return out


def _cover(lay: Layout, sheets: list[PrintSheet], tiles: list[list[Tile]], first_pages: list[int],
           total_pages: int, sheet_w: float, sheet_h: float, opts: PrintOptions,
           map_forms: list[tuple[str, str | None]], substrate: str, title: str) -> list[str]:
    m = float(opts.page_margin_mm)
    width = lay.paper_w - 2 * m
    out = ["0 g", _text(m, m + 6, f"{title} – print at 100 % (Actual size)", 6.0, bold=True)]
    y = m + 14

    paper = f"{PAPER_NAMES[lay.paper]} {lay.orientation}"
    if lay.pages == 1:
        per = f"each sheet fits on one {paper} page"
    else:
        per = (f"each sheet is split across {lay.pages} {paper} pages "
               f"({lay.rows} row{'s' if lay.rows > 1 else ''} × {lay.cols} "
               f"column{'s' if lay.cols > 1 else ''}, {_n(lay.overlap)} mm overlap)")
    paras = [
        f"Sheet {sheet_w:.0f} × {sheet_h:.0f} mm: {per}. {total_pages} pages including "
        f"this one.",
        "Print at 100 % / Actual size, not “Fit to page”, and check the square below "
        "before cutting.",
        ("Ink saver: cut along the outlines; everything inside an outline is cut away."
         if opts.ink_saver else "Cut out the black areas of each sheet.")
        + " The crosses in the sheet corners line up the layers.",
    ]
    if any(s.partial for s in sheets):
        paras.append("Touch-up sheets: spray each one right after its layer, in the same colour, "
                     "to fill the gaps its bridges left."
                     + (" Only the pages with holes are printed: line each one up over the gaps "
                        "you can see through its holes." if lay.pages > 1 else ""))
    if lay.pages > 1:
        paras.append("Assembling: trim each page along the dashed line at its left and top edges, "
                     "lay it over its neighbour so the half crosses and the drawing line up, and "
                     "tape it. Page labels are row letter and column number (A1 is top left).")
    size = 3.4
    for para in paras:
        for line in _wrap(para, size, width):
            out.append(_text(m, y, line, size))
            y += size * 1.45
        y += 1.2

    # scale check square and the sheet list side by side
    y += 2
    sq = SCALE_SQUARE_MM
    out += [
        f"0 G 0.3 w [] 0 d {_n(m)} {_n(y)} {_n(sq)} {_n(sq)} re S",
        _text(m + 3, y + 7, "50 mm", 4.0, bold=True),
        _text(m + 3, y + 12, "Measure this square:", 2.8),
        _text(m + 3, y + 16, "each side should be 50 mm", 2.8),
        _text(m + 3, y + 20, f"({sq / 25.4:.2f} in).", 2.8),
    ]
    lx = m + sq + 8
    ly = y + 3
    out.append(_text(lx, ly, "Sheets, in spraying order", 3.4, bold=True))
    ly += 6
    for s, ts, first in zip(sheets, tiles, first_pages):
        r, g, b = _rgb(s.color)
        out.append(f"{_n(r)} {_n(g)} {_n(b)} rg 0 G 0.15 w {_n(lx)} {_n(ly - 3.6)} 4.5 4.5 re B")
        pages = f"page {first}" if len(ts) == 1 else f"pages {first}–{first + len(ts) - 1}"
        if s.partial and lay.pages > 1:
            pages += f" ({', '.join(t.label for t in ts)})"
        line = f"{s.title} · {s.color} · {pages}"
        if s.note:
            line += f" · {s.note}"
        out += ["0 g", _text(lx + 7, ly, line, 3.2)]
        ly += 6.5
    y = max(y + sq, ly) + 8

    # assembly map: the finished picture with the page grid
    out.append(_text(m, y, "Assembly map" if lay.pages > 1 else "Finished picture", 3.4, bold=True))
    y += 4
    box_w = width
    box_h = lay.paper_h - m - y
    xs = [0.0, sheet_w] + [t.x for t in lay.tiles] + [t.x + lay.area_w for t in lay.tiles]
    ys = [0.0, sheet_h] + [t.y for t in lay.tiles] + [t.y + lay.area_h for t in lay.tiles]
    if lay.pages == 1:
        xs, ys = [0.0, sheet_w], [0.0, sheet_h]
    x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
    if box_h > 20 and x1 > x0 and y1 > y0:
        s = min(box_w / (x1 - x0), box_h / (y1 - y0))
        ox = m + (box_w - (x1 - x0) * s) / 2 - x0 * s
        oy = y - y0 * s
        r, g, b = _rgb(substrate, (1.0, 1.0, 1.0))
        out += [
            "q", f"{_n(s)} 0 0 {_n(s)} {_n(ox)} {_n(oy)} cm",
            f"{_n(r)} {_n(g)} {_n(b)} rg 0 0 {_n(sheet_w)} {_n(sheet_h)} re f",
        ]
        for color, fname in map_forms:
            if fname:
                r, g, b = _rgb(color)
                out.append(f"{_n(r)} {_n(g)} {_n(b)} rg /{fname} Do")
        out.append(f"0 G {_n(0.25 / s)} w 0 0 {_n(sheet_w)} {_n(sheet_h)} re S")
        if lay.pages > 1:
            r, g, b = MAP_GRID_RGB
            fs = 3.2 / s
            out.append(f"{_n(r)} {_n(g)} {_n(b)} RG {_n(r)} {_n(g)} {_n(b)} rg {_n(0.3 / s)} w "
                       f"[{_n(1.5 / s)} {_n(1.0 / s)}] 0 d")
            for t in lay.tiles:
                out.append(f"{_n(t.x)} {_n(t.y)} {_n(lay.area_w)} {_n(lay.area_h)} re S")
                out.append(_text(t.x + 1.2 / s, t.y + 1.2 / s + fs, t.label, fs, bold=True))
        out.append("Q")
    return out
