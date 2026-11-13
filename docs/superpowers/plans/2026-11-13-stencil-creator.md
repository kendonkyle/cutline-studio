# Multi-Layer Stencil Creator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local web app that separates an image into cumulative colour layers, cleans them up for blade cutting (mm-based thresholds), adds hidden bridges, previews live, and exports one SVG per layer.

**Architecture:** Python package `stencil` (FastAPI + OpenCV + scikit-image + potrace CLI) does all processing and returns traced SVG path data in mm; a Vite + React + TS frontend renders sliders and draws the preview from those same paths (so preview == export).

**Tech Stack:** Python 3.12 (`.venv`), fastapi, uvicorn, python-multipart, pydantic v2, numpy, opencv-python-headless, scikit-image, pillow, pytest, httpx, svgelements (tests); potrace (Homebrew CLI); Node 26, Vite, React 18, TypeScript.

**Spec:** `docs/superpowers/specs/2026-11-13-stencil-creator-design.md`

## Global Constraints

- All user-facing thresholds are in **mm / mm²**; convert with `px_per_mm` inside functions. Never expose pixel units in the UI.
- Layer index 0 = lightest = sprayed first. Paint mask of layer k = `classes >= k` (cumulative).
- "Paint" = cut-out region (hole in the card). "Card" = the stencil material that remains.
- Defaults (exact): `width_mm=250`, `margin_mm=15`, `num_layers=4`, `pre_blur_mm=0.5`, `smooth_mm=0.5`, `min_cut_mm=1.5`, `min_wall_mm=2.0`, `speck_mm2=3.0`, `bridge_mm=2.0`, `bridges_per_island=1`, `curve_smoothness=1.0`, `substrate_color="#ffffff"`, `preview_max_px=1500` (export uses the same resolution as the preview).
- ScanNCut mats: 305×305 mm and 305×610 mm (sheet incl. margins must fit one, either orientation, else warning).
- SVG: `width="{W}mm" height="{H}mm" viewBox="0 0 W H"`, cut regions as filled paths (`fill-rule="evenodd"`), frame as unfilled stroked rect.
- Run all Python with `.venv/bin/python -m pytest` from repo root; package lives in `backend/stencil/`, tests in `backend/tests/`.
- `/api/process` at preview resolution must complete in < 1.5 s for a 1500 px image (excluding first upload).

## Review Focus

1. **Images with alpha / EXIF rotation / greyscale / 16-bit PNG** → load as 8-bit RGB, upright, transparency composited on white. Test in Task 2 (`test_load_image_variants`).
2. **Uniform or near-uniform image (all one colour)** → no crash; layers may be empty; empty layers yield empty path and no warnings spam. Tests in Task 2 (`test_separate_uniform`) and Task 6 (`test_process_uniform_image`).
3. **Empty masks / masks touching image edge** in cleanup, bridges, tracing → no exceptions, edge-touching paint still bridged correctly (margin pads card). Tests in Tasks 3, 4, 5 (`*_empty`, `test_bridges_edge_touching`).
4. **Slider changes arriving faster than processing** → frontend debounces (250 ms) and aborts stale requests; only latest result rendered. Covered in Task 8 code + Task 9 E2E.
5. **Extreme slider values** (min_cut huge, speck huge, num_layers 8, tiny width_mm) → valid (possibly empty) output, no 500s. Test in Task 7 (`test_process_extreme_params`).

---

### Task 1: Scaffold + params model (done by orchestrator)

**Files:** `backend/requirements.txt`, `backend/stencil/__init__.py`, `backend/stencil/params.py`, `backend/tests/test_params.py`, `pytest.ini`, `.gitignore`

**Produces:**
- `stencil.params.Params` (pydantic BaseModel) with fields/defaults per Global Constraints plus `mode: Literal["photo","graphic"]="photo"`, `tone_cuts: list[float] | None = None`, `layer_colors: list[str] | None = None`, `layers_enabled: list[bool] | None = None`.
- `stencil.params.MAT_SIZES_MM = [(305, 305), (305, 610)]`.

---

### Task 2: Separation (`backend/stencil/separation.py`)

**Interfaces — Produces:**
- `load_image(data: bytes) -> np.ndarray` — HxWx3 uint8 RGB; EXIF-transposed; alpha composited on white; raises `ValueError("unsupported image")` on garbage.
- `resize_max(img: np.ndarray, max_px: int) -> np.ndarray` — long side ≤ max_px (INTER_AREA), never upscales.
- `@dataclass Separation: classes: np.ndarray (HxW uint8, 0..N-1, 0 = lightest); colors: list[str] (hex "#rrggbb", mean RGB per class, len N; class with no pixels gets a grey from an even ramp); tone_cuts: list[float] (photo: ascending N-1 luminance cuts in [0,1] actually used; graphic: [])`
- `separate(img: np.ndarray, mode: str, num_layers: int, tone_cuts: list[float] | None, blur_px: float) -> Separation`
  - photo: luminance L = Rec.601 grey / 255 after Gaussian blur (sigma=blur_px, skip if 0). Auto cuts = quantiles of L at j/N, j=1..N-1 (made strictly ascending by ≥1e-3). class = number of cuts > L (so brightest → 0, darkest → N-1). Provided cuts: sorted, clipped to [0,1], length must be N-1 else fall back to auto.
  - graphic: k-means (cv2.kmeans, K=N, Lab space, fixed seed via cv2.setRNGSeed(0), on a ≤200k-pixel subsample then assign all pixels to nearest centre), clusters ordered by L* descending → class 0 lightest.
- `layer_masks(classes: np.ndarray, num_layers: int) -> list[np.ndarray]` — `[classes >= k for k in range(num_layers)]` (bool).

**Tests (`backend/tests/test_separation.py`):**
- `test_load_image_variants`: RGBA PNG with transparent half → transparent half is (255,255,255); greyscale PNG → shape (H,W,3); 16-bit PNG → uint8; JPEG with EXIF orientation 6 → transposed shape; `load_image(b"nope")` raises ValueError.
- `test_photo_gradient_equal_area`: horizontal 0→255 gradient 400×100, N=4, auto cuts → each class covers 25% ± 3% of pixels; leftmost (darkest) column class 3, rightmost class 0.
- `test_photo_custom_cuts`: cuts [0.25,0.5,0.75] on gradient → returned tone_cuts == those; class fractions ≈ 25% each.
- `test_layer_masks_cumulative`: masks[k+1] ⊆ masks[k]; masks[0] all True.
- `test_graphic_three_colours`: image of three flat blocks (white, red, navy) N=3 → exactly 3 classes, white block class 0, navy class 2, colors[0] ≈ "#ffffff".
- `test_separate_uniform`: solid grey image, both modes, N=4 → no exception, classes shape correct, len(colors)==4.
- `test_resize_max`: 3000×1000 → 1500×500; 800×600 unchanged.

- [ ] Write tests → run (fail) → implement → run (pass) → commit `feat: colour/tone separation`.

---

### Task 3: Cleanup (`backend/stencil/cleanup.py`)

**Interfaces — Produces** (all take/return bool HxW masks, paint=True):
- `smooth_mask(mask, px_per_mm, smooth_mm) -> mask` — Gaussian blur of float mask (sigma = smooth_mm*px_per_mm/2), threshold 0.5; no-op if 0.
- `remove_specks(mask, px_per_mm, speck_mm2) -> mask` — drop paint components AND fill card holes with area < speck_mm2 (use skimage.morphology remove_small_objects / remove_small_holes, connectivity 8 for paint).
- `widen_thin(mask, px_per_mm, min_cut_mm) -> mask` — thin parts = mask & ~opening(mask, disk(r)), r = round(min_cut_mm*px_per_mm/2); result = mask | dilate(thin, disk(r)). Only adds paint.
- `remove_thin_walls(mask, px_per_mm, min_wall_mm) -> mask` — card = ~mask; thin_card = card & ~opening(card, disk(r)); result = mask | thin_card (cut the thin wall away). Card touching the image border is treated as connected to the margin (pad with card before opening, crop after).
- `cleanup_mask(mask, px_per_mm, smooth_mm, min_cut_mm, min_wall_mm, speck_mm2) -> mask` — order: smooth → remove_specks → widen_thin → remove_thin_walls → remove_specks.

**Tests (`backend/tests/test_cleanup.py`)**, px_per_mm=10 unless noted:
- `test_widen_thin_line`: 0.5 mm (5 px) wide, 60 mm long line → after widen_thin(min_cut 1.5) its minimum width ≥ 14 px (check via distance transform: max of EDT along the line's medial axis ≥ 7); a 20 mm square elsewhere keeps area within 5%.
- `test_remove_specks`: 1 mm² paint dot removed; 1 mm² card hole inside a 30 mm square filled; 10 mm² dot kept (speck 3).
- `test_remove_thin_walls`: two 20 mm squares separated by a 1 mm card gap → after min_wall 2.0 they form one component; separated by 4 mm → still two.
- `test_smooth_reduces_jaggies`: staircase-edged shape → perimeter (skimage.measure.perimeter) decreases; area within 5%.
- `test_cleanup_empty`: all-False and all-True masks returned unchanged in shape and without exception.

- [ ] Write tests → fail → implement → pass → commit `feat: mask cleanup in mm units`.

---

### Task 4: Bridges (`backend/stencil/bridges.py`)

**Interfaces — Produces:**
- `@dataclass BridgeResult: paint: np.ndarray; bridges: np.ndarray; visible_bridges: np.ndarray; islands_found: int; islands_bridged: int`
- `find_islands(paint: np.ndarray, pad_px: int) -> tuple[np.ndarray, int]` — labels of card components NOT connected to the outer margin (image padded by `pad_px` of card); returns (label image same shape as paint, count).
- `add_bridges(paint: np.ndarray, hidden: np.ndarray | None, px_per_mm: float, bridge_mm: float, bridges_per_island: int) -> BridgeResult`

**Algorithm (add_bridges):**
```
pad = 2 px of card around image (the sheet margin); work on padded arrays, crop at end.
cost = where(card, 0.01, where(hidden, 1.0, 50.0))   # hidden=None -> all paint visible (50)
repeat up to 10 iterations while islands remain:
    mainland = card component touching the pad
    mcp = skimage.graph.MCP_Geometric(cost); cum, _ = mcp.find_costs(starts=mainland pixels (subsample boundary pixels of mainland adjacent to paint for speed))
    for each island (largest first):
        boundary = island pixels adjacent to paint
        pick boundary pixel with min cum -> traceback path (mcp.traceback)
        for extra bridges (bridges_per_island-1): pick next min-cum boundary pixel at
            distance >= max(5 mm, island_equiv_diameter/2) from previous chosen ends; traceback
        bridge pixels = dilate(path, disk(round(bridge_mm*px_per_mm/2))) & paint
        paint &= ~bridge pixels
    recompute islands; stop if none
visible_bridges = bridges & ~hidden (all bridges if hidden is None)
```

**Tests (`backend/tests/test_bridges.py`)**, px_per_mm=10:
- `test_ring_gets_bridged`: paint = annulus (outer r 30 mm, inner r 15 mm) in 100×100 mm → islands_found == 1, after bridging `find_islands` count == 0, bridges.sum() > 0, bridges ⊆ original paint.
- `test_bridge_prefers_hidden`: same ring; hidden = right half of image → ≥ 90% of bridge pixels lie in hidden; visible_bridges.sum() small (< 10% of bridges).
- `test_hidden_none_all_visible`: hidden=None → visible_bridges == bridges.
- `test_two_bridges`: bridges_per_island=2 on ring → bridges form ≥ 2 connected components.
- `test_bridge_width`: bridge_mm=3 → bridge strip width ≈ 30 px ± 4 (EDT max × 2 on bridge pixels).
- `test_bridges_edge_touching`: paint rect touching the left image edge with a card island inside → island bridged, no exception.
- `test_bridges_empty`: all-False paint → islands_found 0, unchanged.

- [ ] Write tests → fail → implement → pass → commit `feat: hidden bridge routing`.

---

### Task 5: Tracing + SVG export (`backend/stencil/trace.py`, `backend/stencil/export.py`)

**Interfaces — Produces:**
- `trace_mask(mask: np.ndarray, px_per_mm: float, curve_smoothness: float, offset_mm: tuple[float,float] = (0,0)) -> str` — SVG path `d` in **mm**, y-down, absolute coords, translated by offset. Implementation: write mask as PBM (P4, paint=black), run `potrace -b svg --alphamax {curve_smoothness} --opttolerance 0.2 --turdsize 2 --flat -o - ` (subprocess, stdin), parse the `<path d>` and its group `transform` and convert coordinates to mm (or use potrace's `--unit`/`--resolution` flags so output maps to px, then scale by 1/px_per_mm). Empty mask → `""`. Raise `RuntimeError` with a clear message if `potrace` binary missing.
- `build_layer_svg(paint_d: str, image_w_mm: float, image_h_mm: float, margin_mm: float, layer_index: int, color_hex: str) -> str` — sheet W = image_w + 2·margin, H likewise. Contents: `<rect>` frame (fill none, stroke black, 0.2 mm) at sheet bounds; `<g id="cuts">` with `<path d=paint_d fill="black" fill-rule="evenodd">` (paint_d must already be offset by margin); registration marks = plus-shaped filled paths, 8 mm span, 2 mm arm width, centred at (margin/2, margin/2) in each of the 4 corners; `<title>` "Layer {i+1} {color}"; `data-color` attribute on root.
- `registration_marks_d(sheet_w_mm, sheet_h_mm, margin_mm) -> str` (used by build_layer_svg; exposed for preview).
- `build_zip(files: dict[str, str]) -> bytes`.

**Tests (`backend/tests/test_trace_export.py`):**
- `test_trace_square_mm`: 20 mm square at (10,10) mm, px_per_mm=10 → parse with svgelements `Path(d).bbox()` ≈ (10,10,30,30) ± 0.3.
- `test_trace_offset`: offset (15,15) → bbox ≈ (25,25,45,45).
- `test_trace_ring_has_hole`: annulus traces to a path with ≥ 2 subpaths (`M` count ≥ 2).
- `test_trace_empty`: empty mask → "".
- `test_layer_svg_dimensions`: build_layer_svg for 200×100 mm, margin 15 → root width "230mm", height "130mm", viewBox "0 0 230 130"; contains 4 registration subpaths; parses as XML.
- `test_build_zip`: zip contains given names with identical contents.

- [ ] Write tests → fail → implement → pass → commit `feat: potrace tracing and SVG export`.

---

### Task 6: Pipeline (`backend/stencil/pipeline.py`)

**Consumes:** Tasks 1–5 interfaces.

**Interfaces — Produces:**
- `@dataclass LayerResult: index: int; color: str; enabled: bool; paint_d: str; bridges_d: str; visible_bridges_d: str; islands_found: int; islands_bridged: int; visible_bridge_mm2: float; cut_area_mm2: float` (all `_d` already offset by margin, i.e. in sheet coordinates).
- `@dataclass ProcessResult: image_w_mm: float; image_h_mm: float; margin_mm: float; sheet_w_mm: float; sheet_h_mm: float; px_per_mm: float; tone_cuts: list[float]; auto_colors: list[str]; layers: list[LayerResult]; warnings: list[str]; timing_ms: dict[str, float]`
- `class Pipeline: __init__(self, img: np.ndarray)`; `process(self, params: Params, should_run: Callable[[], bool] | None = None) -> ProcessResult` (always at params.preview_max_px; optional `should_run` callback raises `Superseded` when false); `export_svgs(self, params: Params) -> dict[str, str]` (filenames `layer-{i+1}-{hex without #}.svg`, enabled layers only, processed exactly as `process(params)`, i.e. identical to the preview).
- px_per_mm = working_width_px / width_mm. Stage caches keyed on the param subsets they depend on (resize: max_px; separation: mode, num_layers, tone_cuts, pre_blur_mm; cleanup+bridges+trace per layer: everything else except colours/enabled). Colour/enabled-only changes must not reprocess (assert via timing or a call counter).
- Bridges processed darkest → lightest; `hidden` for layer k = final paint of layer k+1 (None for darkest).
- Warnings (exact copy): `"Sheet {W:.0f}×{H:.0f} mm does not fit a ScanNCut mat (305×305 or 305×610 mm)."`; per layer with visible bridges: `"Layer {i+1}: {n} bridge(s) visible ({a:.1f} mm²) — not covered by a later layer."`; per layer with unbridged islands: `"Layer {i+1}: {n} island(s) could not be bridged."`

**Tests (`backend/tests/test_pipeline.py`):** synthetic 600×400 photo-like image (radial gradient + a dark ring).
- `test_process_defaults`: returns 4 layers, sheet = image + 2×15 mm, layer 0 paint_d non-empty, timing_ms present.
- `test_hidden_bridges_lower_layers`: for layers < last, visible_bridge_mm2 ≤ bridges total (sanity) and no unbridged islands.
- `test_colour_change_uses_cache`: second process with only layer_colors changed is ≥ 5× faster or a counter shows no recompute.
- `test_mat_warning`: width_mm=400 → mat warning present; width_mm=200 (sheet 230×~183) → absent.
- `test_process_uniform_image`: solid image → no exception.
- `test_export_svgs`: returns one SVG per enabled layer; disabling layer 0 → 3 files.

- [ ] Write tests → fail → implement → pass → commit `feat: processing pipeline with stage caching`.

---

### Task 7: API (`backend/stencil/api.py`)

**Interfaces — Produces** (FastAPI `app`):
- `POST /api/image` (multipart `file`) → `{"image_id": str, "width_px": int, "height_px": int}`; 400 on unsupported image. Images held in-memory dict `{id: Pipeline}` (keep last 10).
- `GET /api/image/{id}` → original as PNG (downscaled to ≤ 1500 px).
- `POST /api/process` body `{"image_id": str, "params": Params}` → ProcessResult as JSON (dataclasses → dict); 404 unknown id; 422 invalid params.
- `POST /api/export` body `{"image_id", "params", "layer": int | null}` → `layer` null: `application/zip` (`stencils.zip`); else that layer's `image/svg+xml` with Content-Disposition attachment.
- Serves `frontend/dist` at `/` if it exists (StaticFiles, html=True).
- `run.sh` at repo root: builds frontend if `frontend/dist` missing, starts `uvicorn stencil.api:app --app-dir backend --port 8000`, prints URL.

**Tests (`backend/tests/test_api.py`)** with TestClient and a generated PNG:
- `test_upload_process_export`: upload → process → export zip (valid zip, ≥ 1 .svg) → export layer 0 (starts with `<svg` or `<?xml`).
- `test_upload_garbage_400`, `test_process_unknown_404`.
- `test_process_extreme_params`: num_layers 8, min_cut_mm 10, speck_mm2 100, width_mm 20 → 200.

- [ ] Write tests → fail → implement → pass → commit `feat: HTTP API and run script`.

---

### Task 8: Frontend (`frontend/`)

**Consumes:** API contract from Task 7; `Params` fields and defaults from Global Constraints; ProcessResult shape from Task 6.

**Files:** Vite React TS app: `src/api.ts` (typed client), `src/types.ts` (Params, ProcessResult mirrors), `src/App.tsx`, `src/components/{Controls,LayerList,Preview,Warnings}.tsx`, `src/styles.css`. `vite.config.ts` proxies `/api` → `http://localhost:8000`.

**Behaviour:**
- Open image via file picker + drag-and-drop onto the preview. Shows filename + px size.
- Controls (labelled sliders with numeric readout and units): Width (mm, 20–1000), Margin (mm, 5–50), Mode (Photo/Graphic toggle), Layers (2–8), Tone cut sliders (photo only; N-1 sliders initialised from `tone_cuts` in last result; "Auto" button resets to null), Pre-blur (0–5 mm), Smooth edges (0–5 mm), Curve smoothness (0–1.33), Min cut width (0–10 mm), Min wall width (0–10 mm), Speck size (0–100 mm²), Bridge width (0.5–10 mm), Bridges per island (1–3). Substrate colour picker. "Reset to defaults".
- Layer list: per layer swatch colour picker (default `auto_colors`), enable checkbox, stats (islands bridged, visible bridges mm²) with red badge if visible > 0, per-layer "SVG" download button; "Download all (zip)".
- Preview (SVG, viewBox = sheet in mm, fit to panel, zoom with wheel/pan with drag optional): tabs **Composite** (substrate rect + enabled layers' `paint_d` filled with their colour in order 0→N-1), **Layer n** (card colour #d9c7a7 sheet, cut regions dark #222, bridges blue overlay, visible bridges red, registration marks, frame), **Original** (`<img>` of `/api/image/{id}`).
- Processing: any param change → debounce 250 ms → POST /api/process with AbortController (abort previous); show subtle "processing…" indicator and timing; keep last result visible meanwhile. Colour/enabled changes re-render locally without waiting.
- Warnings panel lists `warnings`.
- Errors from API shown in a dismissible banner.

**Verification:** `npm run build` succeeds with no TS errors; `npx tsc --noEmit` clean.

- [ ] Scaffold → implement → build passes → commit `feat: React frontend with live preview`.

---

### Task 9: Integration + E2E verification (orchestrator)

- [ ] `.venv/bin/python -m pytest` all green.
- [ ] Build frontend, run `./run.sh`, open in browser: upload a real photo, move each slider, check composite/layer/original views, check warnings, download zip; open an exported SVG and confirm mm size, cut shapes, registration marks.
- [ ] Measure `/api/process` timing at 1500 px (< 1.5 s); profile and optimise if over.
- [ ] Fix any defects found (loop until clean), write `README.md` (install: `brew install potrace`, venv, `npm install`, `./run.sh`), commit.
