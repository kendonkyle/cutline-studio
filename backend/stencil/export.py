"""Per-layer SVG documents (real mm units), frame, registration marks, zip."""
from __future__ import annotations

import io
import zipfile
from xml.sax.saxutils import escape, quoteattr

MARK_SPAN_MM = 8.0  # max span; shrinks to margin - 4 mm (2 mm clearance each side)
MARK_ARM_MM = 2.0  # max arm width; at most span / 4
MARK_MIN_SPAN_MM = 3.0  # below this, no marks
FRAME_STROKE_MM = 0.2


def _fmt(v: float) -> str:
    s = f"{v:.3f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def _plus_d(cx: float, cy: float, span: float = MARK_SPAN_MM, arm: float = MARK_ARM_MM) -> str:
    """A plus sign as one closed 12-vertex outline (no self-overlap, evenodd-safe)."""
    s, a = span / 2, arm / 2
    pts = [
        (-a, -s), (a, -s), (a, -a), (s, -a), (s, a), (a, a),
        (a, s), (-a, s), (-a, a), (-s, a), (-s, -a), (-a, -a),
    ]
    coords = [f"{_fmt(cx + x)} {_fmt(cy + y)}" for x, y in pts]
    return "M" + coords[0] + "".join("L" + c for c in coords[1:]) + "Z"


def registration_marks_d(sheet_w_mm: float, sheet_h_mm: float, margin_mm: float) -> str:
    """Four plus-shaped marks centred in the margin at each sheet corner.

    Span = min(8, margin - 4) so a mark keeps >= 2 mm clear of the sheet edge and the
    image; no marks ("") when that is below 3 mm. Arm width = min(2, span / 4).
    """
    span = min(MARK_SPAN_MM, margin_mm - 4.0)
    if span < MARK_MIN_SPAN_MM:
        return ""
    arm = min(MARK_ARM_MM, span / 4.0)
    h = margin_mm / 2
    centres = [
        (h, h),
        (sheet_w_mm - h, h),
        (h, sheet_h_mm - h),
        (sheet_w_mm - h, sheet_h_mm - h),
    ]
    return "".join(_plus_d(x, y, span, arm) for x, y in centres)


def build_layer_svg(
    paint_d: str,
    image_w_mm: float,
    image_h_mm: float,
    margin_mm: float,
    layer_index: int,
    color_hex: str,
    touchup: bool = False,
) -> str:
    """One layer's stencil sheet (or its touch-up sheet). `paint_d` must already be offset by
    the margin."""
    W = _fmt(image_w_mm + 2 * margin_mm)
    H = _fmt(image_h_mm + 2 * margin_mm)
    w_f, h_f = float(W), float(H)
    title = f"Layer {layer_index + 1}{' touch-up' if touchup else ''} {color_hex}"
    touchup_attr = ' data-touchup="true"' if touchup else ""
    cuts = (
        f'<path d={quoteattr(paint_d)} fill="black" fill-rule="evenodd"/>' if paint_d else ""
    )
    reg_d = registration_marks_d(w_f, h_f, margin_mm)
    reg = f'<path d="{reg_d}" fill="black" fill-rule="evenodd"/>' if reg_d else ""
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg xmlns="http://www.w3.org/2000/svg" version="1.1" '
        f'width="{W}mm" height="{H}mm" viewBox="0 0 {W} {H}" '
        f"data-color={quoteattr(color_hex)} data-layer=\"{layer_index}\"{touchup_attr}>\n"
        f"<title>{escape(title)}</title>\n"
        f'<rect x="0" y="0" width="{W}" height="{H}" fill="none" stroke="black" '
        f'stroke-width="{_fmt(FRAME_STROKE_MM)}"/>\n'
        f'<g id="cuts">{cuts}</g>\n'
        f'<g id="registration">{reg}</g>\n'
        "</svg>\n"
    )


def build_zip(files: dict[str, str] | dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for name, content in files.items():
            z.writestr(name, content.encode("utf-8") if isinstance(content, str) else content)
    return buf.getvalue()
