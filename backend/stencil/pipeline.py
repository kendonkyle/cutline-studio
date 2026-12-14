"""Params -> full result (traced layers, warnings), with per-stage caching.

Stages and the params each depends on:
  resize     max_px, adjust (turn, mirror, straighten, crop, then brightness / contrast / gamma)
  background + background strokes (keep / remove marks -> keep mask; none without both kinds)
  separate   + background fill, mode, num_layers, tone_cuts (photo only), pre_blur_mm, width_mm (blur in px)
  cleanup    + smooth_mm, min_cut_mm, min_wall_mm, speck_mm2          (per layer, independent)
  edit       + hand edits (cut / card strokes, flips), in order
  bridges    + bridge_mm, bridges_per_island, bridge_hide_bias, enabled flags of layers 2..N
             (chain, darkest -> lightest; only enabled darker layers hide bridges)
  trace      + curve_smoothness, margin_mm                            (per layer)
             also derives each layer's touch-up mask from its visible bridges
Colours and the touch-up export flag are applied last and never trigger recomputation.
Export uses exactly the preview processing (same resolution, same caches).
"""
from __future__ import annotations

import re
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Callable

import cv2
import numpy as np

from cutfile.bgremove import MARK_BG, MARK_FG, MARK_NONE, compute_mask

from .adjust import Geometry, adjust_image
from .bridges import BridgeResult, add_bridges
from .cleanup import cleanup_mask
from .export import build_layer_svg, build_zip, registration_marks_d
from .formats import Sheet, build_combined_svg, build_dxf, build_png
from .params import MAT_SIZES_MM, Adjust, Background, Params, PrintOptions
from .printpdf import PrintSheet, build_print_pdf
from .separation import Separation, layer_masks, separate
from .strokes import apply_edits, draw_strokes, strokes_key
from .trace import trace_mask

_CACHE_SIZE = 4
# Visible-bridge slivers thinner than this (bridge edges grazing a later layer's outline)
# are within misregistration tolerance: not reported, not drawn.
_VISIBLE_MIN_MM = 0.5
# Touch-up holes are the visible bridges grown by this much (covers the soft edge a spray
# leaves along a bridge), clipped to the area the layer was meant to paint.
TOUCHUP_GROW_MM = 0.75
_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="stencil")
NEED_BOTH_WARNING = ("Background: mark some of what to keep (green) and some of what to remove "
                     "(red) — nothing is removed until both are marked.")
IDENTICAL_WARNING = ("Layers {a} and {b} are identical — the image has fewer distinct tones "
                     "than layers. Try fewer layers.")


class Superseded(Exception):
    """Raised by Pipeline.process when its `should_run` check fails after taking the lock."""


class NoTouchup(Exception):
    """The requested layer has no touch-up sheet (none of its bridges show)."""


@dataclass
class LayerResult:
    index: int
    color: str
    enabled: bool
    inverted: bool
    paint_d: str
    bridges_d: str
    visible_bridges_d: str
    islands_found: int
    islands_bridged: int
    visible_bridge_mm2: float
    cut_area_mm2: float
    touchup_d: str  # touch-up sheet holes ("" when no bridge shows)
    touchup_mm2: float


@dataclass
class ProcessResult:
    image_w_mm: float
    image_h_mm: float
    margin_mm: float
    sheet_w_mm: float
    sheet_h_mm: float
    px_per_mm: float
    tone_cuts: list[float]
    auto_colors: list[str]
    layers: list[LayerResult]
    warnings: list[str]
    timing_ms: dict[str, float]
    # background removal: "off" (no marks), "need_both" (only one kind marked) or "removed"
    background_status: str = "off"
    background_pct: float = 0.0  # share of the picture removed
    background_d: str = ""  # outline of the removed area, sheet mm


@dataclass
class _Traced:
    paint_d: str
    bridges_d: str
    visible_bridges_d: str
    visible_bridge_count: int
    visible_bridge_mm2: float
    cut_area_mm2: float
    touchup_d: str
    touchup_mm2: float


class _LRU:
    def __init__(self, size: int = _CACHE_SIZE):
        self.size = size
        self.data: OrderedDict = OrderedDict()

    def get(self, key):
        if key in self.data:
            self.data.move_to_end(key)
            return self.data[key]
        return None

    def put(self, key, value):
        self.data[key] = value
        self.data.move_to_end(key)
        while len(self.data) > self.size:
            self.data.popitem(last=False)
        return value


class Pipeline:
    def __init__(self, img: np.ndarray):
        self.img = np.ascontiguousarray(img)
        self._lock = threading.Lock()
        self._resize = _LRU()
        self._bg = _LRU()
        self._bg_trace = _LRU()
        self._sep = _LRU()
        self._edit = _LRU()
        self._clean = _LRU()
        self._bridge = _LRU()
        self._trace = _LRU()
        # adjusted photos for the Original / Compare tabs, separate from processing
        self._photo = _LRU()
        self._photo_lock = threading.Lock()
        # number of times each heavy stage actually ran (for tests / diagnostics)
        self.stage_calls = {"resize": 0, "background": 0, "separate": 0, "cleanup": 0,
                            "edit": 0, "bridges": 0, "trace": 0}

    # ------------------------------------------------------------------ stages
    def _stage_resize(self, max_px: int, adj: Adjust) -> tuple[np.ndarray, Geometry]:
        key = (max_px, adj.key())
        hit = self._resize.get(key)
        if hit is None:
            self.stage_calls["resize"] += 1
            hit = self._resize.put(key, adjust_image(self.img, adj, max_px))
        return hit

    def _stage_background(self, key, work: np.ndarray, g: Geometry,
                          bg: Background) -> tuple[np.ndarray | None, str]:
        """(keep mask or None, status) from the marks, at the processing resolution."""
        if not bg.strokes:
            return None, "off"
        hit = self._bg.get(key)
        if hit is None:
            self.stage_calls["background"] += 1
            marks = np.full(work.shape[:2], MARK_NONE, np.uint8)
            draw_strokes(marks, bg.strokes, g, {"keep": MARK_FG, "remove": MARK_BG})
            keep = compute_mask(work, marks)
            hit = self._bg.put(key, (keep, "need_both" if keep is None else "removed"))
        return hit

    def _stage_separate(self, key, work: np.ndarray, p: Params, cuts, ppm: float,
                        keep: np.ndarray | None) -> Separation:
        hit = self._sep.get(key)
        if hit is None:
            self.stage_calls["separate"] += 1
            sep = separate(work, p.mode, p.num_layers, cuts, p.pre_blur_mm * ppm, keep)
            if keep is not None and p.background.fill == "base":
                sep.classes = sep.classes.copy()
                sep.classes[~keep] = 0  # only the base layer (class >= 0) paints the background
            hit = self._sep.put(key, sep)
        return hit

    def _stage_cleanup(self, key, sep: Separation, p: Params, ppm: float,
                       inverted: list[bool], keep: np.ndarray | None) -> list[np.ndarray]:
        hit = self._clean.get(key)
        if hit is None:
            self.stage_calls["cleanup"] += 1
            masks = layer_masks(sep.classes, p.num_layers)
            # inverted layer: cut the image area outside the tone region instead; cleanup
            # then applies min-cut / min-wall to the new holes and card correctly
            masks = [~m if inv else m for m, inv in zip(masks, inverted)]
            if keep is not None:
                # removed background stays card (fill "base": except on the base layer)
                base = p.background.fill == "base"
                masks = [m if (base and k == 0) else (m & keep) for k, m in enumerate(masks)]
            hit = list(_POOL.map(
                lambda m: cleanup_mask(m, ppm, p.smooth_mm, p.min_cut_mm, p.min_wall_mm,
                                       p.speck_mm2),
                masks,
            ))
            self._clean.put(key, hit)
        return hit

    def _stage_edit(self, key, cleaned: list[np.ndarray], p: Params,
                    g: Geometry) -> list[np.ndarray]:
        edits = [e for e in p.edits if e.layer < len(cleaned)]
        if not edits:
            return cleaned
        hit = self._edit.get(key)
        if hit is None:
            self.stage_calls["edit"] += 1
            hit = self._edit.put(key, apply_edits(cleaned, edits, g))
        return hit

    def _stage_bridges(self, key, cleaned: list[np.ndarray], p: Params, ppm: float,
                       enabled: list[bool]) -> list[BridgeResult]:
        hit = self._bridge.get(key)
        if hit is None:
            self.stage_calls["bridges"] += 1
            n = len(cleaned)
            out: list[BridgeResult | None] = [None] * n
            later: np.ndarray | None = None  # union of final paint of enabled darker layers
            for k in range(n - 1, -1, -1):
                r = add_bridges(cleaned[k], later, ppm, p.bridge_mm, p.bridges_per_island,
                                p.bridge_hide_bias)
                out[k] = r
                if enabled[k]:
                    later = r.paint.copy() if later is None else (later | r.paint)
            hit = self._bridge.put(key, out)
        return hit

    def _stage_trace(self, key, cleaned: list[np.ndarray], bridged: list[BridgeResult],
                     p: Params, ppm: float) -> list[_Traced]:
        hit = self._trace.get(key)
        if hit is None:
            self.stage_calls["trace"] += 1
            off = (p.margin_mm, p.margin_mm)
            vis_masks = [_significant(r.visible_bridges, ppm) for r in bridged]
            touch_masks = list(_POOL.map(
                lambda vc: touchup_mask(vc[0], vc[1], ppm, p.bridge_mm), zip(vis_masks, cleaned)))
            jobs = [
                _POOL.submit(trace_mask, m, ppm, p.curve_smoothness, off)
                for r, v, t in zip(bridged, vis_masks, touch_masks)
                for m in (r.paint, r.bridges, v, t)
            ]
            ds = [j.result() for j in jobs]
            area = 1.0 / (ppm * ppm)
            hit = []
            for i, r in enumerate(bridged):
                vis = vis_masks[i]
                vis_n = 0
                if vis.any():
                    vis_n = cv2.connectedComponents(vis.astype(np.uint8), connectivity=8)[0] - 1
                hit.append(_Traced(
                    paint_d=ds[4 * i], bridges_d=ds[4 * i + 1], visible_bridges_d=ds[4 * i + 2],
                    visible_bridge_count=int(vis_n),
                    visible_bridge_mm2=float(vis.sum() * area),
                    cut_area_mm2=float(r.paint.sum() * area),
                    touchup_d=ds[4 * i + 3],
                    touchup_mm2=float(touch_masks[i].sum() * area),
                ))
            self._trace.put(key, hit)
        return hit

    # ------------------------------------------------------------------ public
    def photo(self, adj: Adjust, max_px: int, full: bool = False) -> np.ndarray:
        """The adjusted photo (as processing sees it, at most max_px); `full` keeps the whole
        straightened picture (to edit the crop)."""
        key = (max_px, adj.key(), full)
        with self._photo_lock:
            hit = self._photo.get(key)
            if hit is None:
                hit = self._photo.put(key, adjust_image(self.img, adj, max_px, full)[0])
            return hit

    def process(self, params: Params,
                should_run: Callable[[], bool] | None = None) -> ProcessResult:
        """Full result at params.preview_max_px. `should_run` is checked once the pipeline
        lock is held; if it returns False, Superseded is raised without computing."""
        with self._lock:
            if should_run is not None and not should_run():
                raise Superseded()
            return self._process(params)

    def _process(self, p: Params) -> ProcessResult:
        max_px = int(p.preview_max_px)
        timing: dict[str, float] = {}
        t_all = time.perf_counter()

        def timed(name, fn, *a):
            t0 = time.perf_counter()
            v = fn(*a)
            timing[name] = round((time.perf_counter() - t0) * 1000, 2)
            return v

        work, geom = timed("resize", self._stage_resize, max_px, p.adjust)
        h, w = work.shape[:2]
        ppm = w / p.width_mm
        n = p.num_layers

        cuts = None
        if p.mode == "photo" and p.tone_cuts is not None and len(p.tone_cuts) == n - 1:
            cuts = tuple(float(c) for c in p.tone_cuts)
        k_bg = (max_px, p.adjust.key(), strokes_key(p.background.strokes))
        keep, bg_status = timed("background", self._stage_background, k_bg, work, geom,
                                p.background)
        k_sep = k_bg + (p.background.fill if keep is not None else "", p.mode, n, cuts,
                        p.pre_blur_mm, p.width_mm)
        enabled = p.layers_enabled if p.layers_enabled and len(p.layers_enabled) == n else [True] * n
        enabled = [bool(e) for e in enabled]
        inverted = p.layers_inverted if p.layers_inverted and len(p.layers_inverted) == n else [False] * n
        inverted = [bool(v) for v in inverted]
        k_clean = k_sep + (p.smooth_mm, p.min_cut_mm, p.min_wall_mm, p.speck_mm2,
                           tuple(inverted))
        k_edit = k_clean + (strokes_key([e for e in p.edits if e.layer < n]),)
        # layer 1's flag hides nothing (no lighter layer), so it is not part of the key
        k_bridge = k_edit + (p.bridge_mm, p.bridges_per_island, p.bridge_hide_bias,
                              tuple(enabled[1:]))
        k_trace = k_bridge + (p.curve_smoothness, p.margin_mm)

        sep = timed("separate", self._stage_separate, k_sep, work, p,
                    list(cuts) if cuts else None, ppm, keep)
        cleaned = timed("cleanup", self._stage_cleanup, k_clean, sep, p, ppm, inverted, keep)
        # from here on "cleaned" is what the layer is meant to cut: cleanup plus hand edits
        cleaned = timed("edit", self._stage_edit, k_edit, cleaned, p, geom)
        bridged = timed("bridges", self._stage_bridges, k_bridge, cleaned, p, ppm, enabled)
        traced = timed("trace", self._stage_trace, k_trace, cleaned, bridged, p, ppm)

        colors = p.layer_colors if p.layer_colors and len(p.layer_colors) == n else sep.colors

        image_w_mm = float(p.width_mm)
        image_h_mm = h / ppm
        sheet_w = image_w_mm + 2 * p.margin_mm
        sheet_h = image_h_mm + 2 * p.margin_mm

        warnings: list[str] = []
        bg_d, bg_pct = "", 0.0
        if keep is not None:
            k_bgt = k_bg + (p.curve_smoothness, p.margin_mm, p.width_mm)
            bg_d = self._bg_trace.get(k_bgt)
            if bg_d is None:
                bg_d = self._bg_trace.put(k_bgt, trace_mask(~keep, ppm, p.curve_smoothness,
                                                            (p.margin_mm, p.margin_mm)))
            bg_pct = round(100.0 * float((~keep).mean()), 1)
        elif bg_status == "need_both":
            warnings.append(NEED_BOTH_WARNING)
        if not _fits_mat(sheet_w, sheet_h):
            warnings.append(
                f"Sheet {sheet_w:.0f}×{sheet_h:.0f} mm does not fit a ScanNCut mat "
                "(305×305 or 305×610 mm)."
            )
        layers: list[LayerResult] = []
        for i in range(n):
            r, t = bridged[i], traced[i]
            layers.append(LayerResult(
                index=i, color=colors[i], enabled=bool(enabled[i]), inverted=inverted[i],
                paint_d=t.paint_d, bridges_d=t.bridges_d, visible_bridges_d=t.visible_bridges_d,
                islands_found=r.islands_found, islands_bridged=r.islands_bridged,
                visible_bridge_mm2=round(t.visible_bridge_mm2, 3),
                cut_area_mm2=round(t.cut_area_mm2, 3),
                touchup_d=t.touchup_d, touchup_mm2=round(t.touchup_mm2, 3),
            ))
            if not enabled[i]:
                continue
            if t.visible_bridge_count > 0:
                fix = (" Its touch-up sheet fills them in." if p.touchup_sheets and t.touchup_d
                       else "")
                warnings.append(
                    f"Layer {i + 1}: {t.visible_bridge_count} bridge(s) visible "
                    f"({t.visible_bridge_mm2:.1f} mm²) — not covered by a later layer.{fix}"
                )
            unbridged = r.islands_found - r.islands_bridged
            if unbridged > 0:
                warnings.append(f"Layer {i + 1}: {unbridged} island(s) could not be bridged.")

        for i in range(n - 1):
            if not (enabled[i] and enabled[i + 1]):
                continue
            a, b = bridged[i].paint, bridged[i + 1].paint
            if np.array_equal(a, b) or np.array_equal(cleaned[i], cleaned[i + 1]) \
                    or (a.any() != b.any()):
                warnings.append(IDENTICAL_WARNING.format(a=i + 1, b=i + 2))

        timing["total"] = round((time.perf_counter() - t_all) * 1000, 2)
        return ProcessResult(
            image_w_mm=image_w_mm, image_h_mm=image_h_mm, margin_mm=float(p.margin_mm),
            sheet_w_mm=sheet_w, sheet_h_mm=sheet_h, px_per_mm=ppm,
            tone_cuts=[float(c) for c in sep.tone_cuts], auto_colors=list(sep.colors),
            layers=layers, warnings=warnings, timing_ms=timing,
            background_status=bg_status, background_pct=bg_pct, background_d=bg_d,
        )

    def _sheets(self, res: ProcessResult, params: Params, index: int | None = None,
                touchup: bool = False) -> list[Sheet]:
        """Sheets to export: every enabled layer, each followed by its touch-up sheet when it
        has one and `touchup_sheets` is on; or only layer `index` (regardless of enabled) or
        its touch-up sheet. IndexError if out of range; NoTouchup if it has none."""
        if index is not None:
            if not 0 <= index < len(res.layers):
                raise IndexError(index)
            layer = res.layers[index]
            if touchup:
                if not layer.touchup_d:
                    raise NoTouchup(index)
                return [_sheet(layer, touchup=True)]
            return [_sheet(layer)]
        out: list[Sheet] = []
        for l in res.layers:
            if not l.enabled:
                continue
            out.append(_sheet(l))
            if params.touchup_sheets and l.touchup_d:
                out.append(_sheet(l, touchup=True))
        return out

    @staticmethod
    def _sheet_svg(res: ProcessResult, s: Sheet) -> str:
        return build_layer_svg(s.paint_d, res.image_w_mm, res.image_h_mm, res.margin_mm,
                               s.index, s.color, touchup=s.touchup)

    def export_svgs(self, params: Params) -> dict[str, str]:
        """One SVG per enabled layer, each followed by its touch-up sheet when it has one and
        `touchup_sheets` is on; identical to the preview (`process(params)`)."""
        res = self.process(params)
        return {s.stem + ".svg": self._sheet_svg(res, s) for s in self._sheets(res, params)}

    def export_layer(self, params: Params, index: int,
                     touchup: bool = False) -> tuple[str, str]:
        """(filename, svg) for one layer, or its touch-up sheet (regardless of enabled).
        IndexError if out of range; NoTouchup if the layer has no touch-up sheet."""
        res = self.process(params)
        (s,) = self._sheets(res, params, index, touchup)
        return s.stem + ".svg", self._sheet_svg(res, s)

    def export_file(self, params: Params, fmt: str, index: int | None = None,
                    touchup: bool = False, dpi: int = 300) -> tuple[str, bytes, str]:
        """(filename, body, media type) for the formats beyond per-layer SVG:
        combined_svg  one SVG with every sheet as a named group (`index` must be None)
        dxf, png      one sheet's file with `index`, else a zip of every sheet
        Same sheets and geometry as the SVGs. IndexError / NoTouchup as `_sheets`;
        ValueError if nothing is enabled (combined_svg) or the PNG would be too large."""
        res = self.process(params)
        sheets = self._sheets(res, params, index, touchup)
        W, H, M = res.sheet_w_mm, res.sheet_h_mm, res.margin_mm
        if fmt == "combined_svg":
            if index is not None:
                raise ValueError("the combined SVG always holds every enabled layer")
            if not sheets:
                raise ValueError("no enabled layers")
            svg = build_combined_svg(sheets, W, H, M, title=f"Stencil, {len(res.layers)} layers")
            return "stencils-combined.svg", svg.encode("utf-8"), "image/svg+xml"
        if fmt == "dxf":
            files = {s.stem + ".dxf": build_dxf(s.paint_d, W, H, M).encode("ascii")
                     for s in sheets}
            media = "application/dxf"
        elif fmt == "png":
            files = {f"{s.stem}-{dpi}dpi.png": build_png(s.paint_d, W, H, M, dpi)
                     for s in sheets}
            media = "image/png"
        else:
            raise ValueError(f"unknown format {fmt!r}")
        if index is not None:
            ((name, body),) = files.items()
            return name, body, media
        suffix = f"png-{dpi}dpi" if fmt == "png" else fmt
        return f"stencils-{suffix}.zip", build_zip(files), "application/zip"

    def export_pdf(self, params: Params, opts: PrintOptions,
                   index: int | None = None) -> tuple[str, bytes]:
        """(filename, pdf) for printing: cover page + every enabled layer (or only layer
        `index`, regardless of enabled), true size, split across pages as needed. Same
        geometry as the preview and the SVGs. IndexError if `index` is out of range;
        ValueError if no layer is enabled."""
        res = self.process(params)
        n = len(res.layers)
        if index is not None:
            if not 0 <= index < n:
                raise IndexError(index)
            chosen = [res.layers[index]]
            name = f"{_layer_stem(res.layers[index])}-{opts.paper}.pdf"
        else:
            chosen = [l for l in res.layers if l.enabled]
            if not chosen:
                raise ValueError("no enabled layers")
            name = f"stencils-{opts.paper}.pdf"
        sheets: list[PrintSheet] = []
        for l in chosen:
            sheets.append(PrintSheet(
                title=f"Layer {l.index + 1} of {n}" + (" (inverted)" if l.inverted else ""),
                color=l.color, paint_d=l.paint_d))
            if params.touchup_sheets and l.touchup_d:
                sheets.append(PrintSheet(
                    title=f"Layer {l.index + 1} touch-up", color=l.color, paint_d=l.touchup_d,
                    note=f"spray right after layer {l.index + 1}, same colour", partial=True))
        composite = [(l.color, l.paint_d) for l in res.layers if l.enabled]
        marks = registration_marks_d(res.sheet_w_mm, res.sheet_h_mm, res.margin_mm)
        pdf = build_print_pdf(sheets, res.sheet_w_mm, res.sheet_h_mm, marks, opts, composite,
                              params.substrate_color, title=f"Stencil, {n} layers")
        return name, pdf


def _sheet(layer: LayerResult, touchup: bool = False) -> Sheet:
    if touchup:
        return Sheet(stem=_layer_stem(layer) + "-touchup",
                     label=f"Layer {layer.index + 1} touch-up {layer.color}", index=layer.index,
                     color=layer.color, paint_d=layer.touchup_d, touchup=True)
    inv = " (inverted)" if layer.inverted else ""
    return Sheet(stem=_layer_stem(layer), label=f"Layer {layer.index + 1}{inv} {layer.color}",
                 index=layer.index, color=layer.color, paint_d=layer.paint_d)


def _layer_stem(layer: LayerResult) -> str:
    hex_part = re.sub(r"[^0-9A-Za-z]", "", layer.color)[:16]  # colours are user input
    suffix = "-inv" if layer.inverted else ""
    return f"layer-{layer.index + 1}-{hex_part}{suffix}"


def touchup_mask(visible: np.ndarray, intended: np.ndarray, ppm: float,
                 bridge_mm: float) -> np.ndarray:
    """Holes of a layer's touch-up sheet: its visible bridges grown by TOUCHUP_GROW_MM and
    clipped to `intended` (the layer's cut area before bridging), so the touch-up only paints
    where that colour was meant to go anyway. Any card the holes enclose is bridged."""
    if not visible.any():
        return np.zeros_like(visible, dtype=bool)
    r = max(1, int(round(TOUCHUP_GROW_MM * ppm)))
    se = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))
    holes = (cv2.dilate(visible.astype(np.uint8), se) > 0) & intended
    return add_bridges(holes, None, ppm, bridge_mm, 1).paint


def _significant(mask: np.ndarray, ppm: float) -> np.ndarray:
    """Morphological opening removing parts thinner than _VISIBLE_MIN_MM (min 3 px)."""
    if not mask.any():
        return mask
    k = max(3, int(round(_VISIBLE_MIN_MM * ppm)) | 1)
    se = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
    return cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_OPEN, se).astype(bool)


def _fits_mat(w: float, h: float) -> bool:
    eps = 1e-6
    return any(
        (w <= mw + eps and h <= mh + eps) or (h <= mw + eps and w <= mh + eps)
        for mw, mh in MAT_SIZES_MM
    )
