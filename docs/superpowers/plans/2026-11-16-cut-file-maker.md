# Cut File Maker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a second app, "Cut File Maker", that turns a photo into a layered SVG cut file. It covers XDoG line art, background removal, touchups, Layered/Inlay layers and projects. An app switcher sits next to the existing Stencil Creator.

**Architecture:**
- A new Python package `backend/cutfile/` does the image processing, project storage and an `APIRouter` mounted into the existing FastAPI app.
- A new React area, `frontend/src/cutfile/`, does painting, undo, layer bookkeeping and SVG assembly.
- A new `Shell` switches between the two apps by URL hash.

**Tech Stack:** Python 3.12, FastAPI, numpy, opencv-python-headless, Pillow, the potrace CLI (all already present). React 18.3.1 + TypeScript + Vite (present). Playwright 1.64.1 via installed Chrome (`channel: "chrome"`) for E2E.

**Spec:** `docs/superpowers/specs/2026-11-16-cut-file-maker-design.md`. Read it first. Its **API contract** section is binding for both tracks.

## Global Constraints

- The Stencil Creator must keep working. `.venv/bin/python -m pytest -q` (currently 80 pass) and `node frontend/e2e/smoke.mjs <img>` must still pass.
- Do not use `role="tab"` anywhere in the shell or the Cut app. The stencil E2E counts tabs.
- Do not use the reference site's name or branding anywhere. The app is named "Cut File Maker".
- Working image: long side ≤ 1600 px. Defaults: blur 2, edge_contrast 5, threshold 0.35, remove_speckles 5, background `[241,177,193]`, layers bottom→top pink/white/black, all stacked and visible.
- Ranges: blur 0–6, edge_contrast 0–200, threshold 0–1, remove_speckles 0–40, brush 1–30, zoom scale 0.55–6.05.
- Edge Contrast slider mapping: displayed `s = 200*(ec/200)**0.25`, stored `ec = 200*(s/200)**4`.
- No new runtime dependencies. Python stays within the current requirements; the frontend keeps react/react-dom only.
- Data dir: `data/cutfile/` (add `data/` to `.gitignore`), overridable with env `CUTFILE_DATA_DIR`.
- Builders do **not** commit. The orchestrator commits after integration. The two tracks touch disjoint files: backend = `backend/**`, `.gitignore`; frontend = `frontend/**`.

## Review Focus

1. **Huge or odd uploads** (a 6000×4000 phone JPEG with an EXIF rotation, an RGBA PNG, an animated GIF). Expect an upright, ≤ 1600 px RGB working image, with transparency flattened to white. Owner: B3.
2. **Painting at image edges and at brush size 1.** Stamps clip to the canvas without errors, and size 1 paints exactly one disc of radius 1. Owner: F2 (unit test of `stampLine`).
3. **Undo after rotate.** It restores the previous rotation *and* the previous mark/touchup rasters, not rotated copies. Owner: F3 (E2E).
4. **Rapid slider drags.** No error banner. Superseded renders (409) are ignored silently, and the last state wins. Owner: B4 (409 test), F3 (abort plus ignore).
5. **Only foreground marks, or only background marks.** No mask, nothing removed, no error. Owner: B2.

---

## Backend track

### Task B1: XDoG line art (`backend/cutfile/xdog.py`)

**Files:** create `backend/cutfile/__init__.py` and `backend/cutfile/xdog.py`. Test: `backend/tests/test_cutfile_xdog.py`.

**Interfaces (produces):**
- `lab_normalized(img: np.ndarray[H,W,3] uint8) -> np.ndarray[H,W,3] float32`. Channels are `(L/100, 0.5+0.5*a/127, 0.5+0.5*b/127)`, from `cv2.cvtColor(img.astype(float32)/255, COLOR_RGB2Lab)`.
- `edge_tangent_flow(lab: float32[H,W,3]) -> tuple[float32[H,W], float32[H,W]]`. Returns unit tangent `(tx, ty)`.
- `fdog(lab_l: float32[H,W], tx, ty, blur: float, edge_contrast: float, fg: np.ndarray[bool] | None) -> float32[H,W]`. Values are clipped to ≤ 1.
- `classify(field: float32[H,W], threshold: float, fg: bool[H,W] | None) -> uint8[H,W]`. Values: 0 = black (`field <= threshold`), 1 = white, 255 = background (`~fg`).

Algorithm. Implement with vectorised `cv2.remap` (INTER_LINEAR, BORDER_REPLICATE) and `cv2.GaussianBlur`. Do not loop per pixel.
1. **Structure tensor.** Sobel (ksize 3) of all 3 Lab channels, summed: `E=Σgx²`, `F=Σgx·gy`, `G=Σgy²`. Gaussian-smooth each with `sigma_c = 0.005*sqrt(W*H)`. Then `λ1 = 0.5*(E+G+sqrt((G−E)²+4F²))` and `t = normalize((E−λ1, F))`. If the length is 0, use `t = (0, 1)`.
2. **dog1, across edges.**
   - Direction: `n = (ty, −tx)`.
   - Spreads: `σe = blur`, `σr = max(1.2, 1.6·blur)`.
   - Sampling: at distances `d = k·ds`, where `ds = 1/max(|nx|,|ny|)`, up to `2σr`, on both sides of the centre. The centre has weight 1.
   - Weights: `we = exp(−d²/2σe²)` (0 when `σe < 1e-3`) and `wr = exp(−d²/2σr²)`.
   - When `fg` is given, background samples are skipped (their weight is 0).
   - Output: `diff = (1+p)·Ge − p·Gr`, where `p = edge_contrast`.
3. **dog2, along edges (line integral convolution).**
   - `σm = 4·blur`, with steps of 1 px up to `2σm` in each direction, following `t`.
   - Flip `t` when `dot(t_prev, t) < 0`.
   - Stop a direction once it leaves `fg` or the image bounds. Weights are `exp(−d²/2σm²)`, and the centre has weight 1.
   - With `blur == 0`, dog2 is the identity.
   - Cap the work at 16 iterations per side: use a step length of `max(1, 2σ/16)` and compute weights at the true distance.

- [ ] **Step 1: Write failing tests** in `test_cutfile_xdog.py`:
  - `test_dark_square_is_black`: on a 200×200 white image with a 60×60 black square in the centre and defaults (blur 2, ec 5, threshold 0.35), `classify(...)[100,100] == 0` and `[10,10] == 1`.
  - `test_threshold_extremes`: threshold 0 makes most pixels white (more than 95% equal to 1) on a mid-grey gradient; threshold 1 makes every pixel 0.
  - `test_background_mask_is_255`: `fg` false on the left half means `classes[:, :100] == 255` everywhere.
  - `test_blur_zero_runs`: `blur=0` returns the same shape, finite values.
  - `test_edge_contrast_adds_dark_edge_pixels`: on a smooth gradient with a soft step, black-pixel count at ec=50 is greater than at ec=0.
  - `test_speed_1600px`: `fdog` on a random 1600×1067 image at blur 6 takes under 2.0 s (mark `@pytest.mark.slow` is not needed, so keep it fast).
- [ ] **Step 2:** Run `.venv/bin/python -m pytest backend/tests/test_cutfile_xdog.py -q`. Expect FAIL (module missing).
- [ ] **Step 3:** Implement `xdog.py` per the algorithm above.
- [ ] **Step 4:** Run the tests again. Expect PASS.

### Task B2: background segmentation (`backend/cutfile/bgremove.py`)

**Files:** create `backend/cutfile/bgremove.py`. Test: `backend/tests/test_cutfile_bgremove.py`.

**Interfaces (produces):**
- `decode_marks(rgba: uint8[H,W,4]) -> uint8[H,W]`. 0 = background mark (`a>0 and r>=g`), 1 = foreground mark (`a>0 and g>r`), 3 = none.
- `compute_mask(img: uint8[H,W,3], marks: uint8[H,W]) -> bool[H,W] | None`. Returns None unless both mark kinds are present.
- `mask_outline_d(mask: bool[H,W] | None) -> str`. Uses `cv2.findContours` (RETR_LIST, CHAIN_APPROX_SIMPLE) to build `"M x y L x y … Z"` in px, or `""`.

Algorithm:
1. Run `cv2.watershed` on the image with markers bg=1, fg=2, unknown=0. Assign watershed boundary pixels (-1) to fg.
2. Refine with grabCut on a copy downscaled to a long side ≤ 800. The init mask is GC_BGD/GC_FGD at marks and GC_PR_BGD/GC_PR_FGD from the watershed; run 3 iterations with GC_INIT_WITH_MASK.
3. Upscale the fg probability with INTER_LINEAR and threshold at 0.5.
4. Morphological open then close (3×3), then force marked pixels to their mark.
5. If grabCut raises (for example on degenerate colours), fall back to the watershed result.

- [ ] **Step 1: Write failing tests:**
  - `test_disc_segmented`: a 300×300 noisy grey background with a noisy red disc (r=80) at the centre. A short fg stroke inside the disc and a short bg stroke near a corner give IoU with the true disc > 0.9.
  - `test_marks_honoured`: every fg-marked pixel is True in the result and every bg-marked pixel is False.
  - `test_missing_kind_returns_none`: only fg marks gives None; only bg marks gives None; no marks gives None.
  - `test_decode_marks`: red opaque → 0, green opaque → 1, transparent → 3.
  - `test_outline`: the disc mask outline starts with `M`, contains `Z`, and `mask_outline_d(None) == ""`.
- [ ] **Step 2:** Run them. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run them. Expect PASS.

### Task B3: layers, tracing, project store (`layers.py`, `store.py`, `trace.py` turdsize)

**Files:**
- Create `backend/cutfile/layers.py` and `backend/cutfile/store.py`.
- Modify `backend/stencil/trace.py`: add the kwarg `turdsize: int = 2` to `trace_mask`, passed to `--turdsize`. The default keeps stencil behaviour unchanged.
- Modify `.gitignore`: add `data/`.
- Test: `backend/tests/test_cutfile_layers.py` and `backend/tests/test_cutfile_store.py`.

**Interfaces (produces):**
- `layers.py`:
  - `compose_raster(classes: uint8[H,W], background_color, touchups: uint8[H,W,4] | None) -> uint8[H,W,3]`. Class 0 → black, 1 → white, 255 → background_color. Touchup pixels with alpha == 255 override.
  - `layer_masks(raster: uint8[H,W,3], layers: list[Layer]) -> list[bool[H,W]]`. Mask k = (raster == color_k) | (stacked_k & raster ∈ {color_j : j > k}).
  - `trace_layers(masks, remove_speckles) -> list[str]`. Calls `trace_mask(m, 1.0, 1.0, turdsize=int(round(remove_speckles)))`, giving px coordinates.
- `store.py`:
  - pydantic models `Layer`, `ProjectState`, `ProjectSummary`, `Project`, exactly as in the spec contract, with the ranges as `Field(ge, le)`.
  - `ProjectStore(root: Path)` with these methods:
    - `create(data: bytes, name: str) -> Project`. Uses PIL: `ImageOps.exif_transpose`, takes the first frame, flattens RGBA onto white, converts to RGB, resizes the long side to ≤ 1600 with LANCZOS, and saves `image.png`. Raises `ValueError` if the bytes are not an image.
    - `list() -> list[ProjectSummary]`, `get(id) -> Project` (KeyError if unknown), `rename(id, name)`, `delete(id)`.
    - `save_state(id, state) -> Project`, which raises ValueError on an unknown blob hash.
    - `image(id, rot) -> uint8[H,W,3]`, using `np.rot90(img, k=-rot)` for clockwise rotation.
    - `put_blob(id, png: bytes) -> str`, which validates via PIL that the bytes are PNG and stores `blobs/<sha1>.png`.
    - `get_blob(id, hash) -> bytes`, `blob_array(id, hash) -> uint8[H,W,4]` (RGBA), `put_preview(id, svg: str)`, `get_preview(id) -> str | None`.
  - Ids are `uuid4().hex`. Every method validates ids against `^[0-9a-f]{32}$` and hashes against `^[0-9a-f]{40}$`, so paths can't traverse.

- [ ] **Step 1: Write failing tests:**
  - layers:
    - `test_stacked_includes_above` and `test_inlay_only_own_color`: a 3-colour raster with the default layers.
    - `test_touchup_overrides_and_new_color`: a touchup pixel of `(255,0,0)` appears in the raster and in a layer list that includes red.
    - `test_trace_turdsize_drops_speck`: a 3×3 speck plus a 40×40 square, traced with remove_speckles 20, has 1 subpath (count `M`); with 0 it has 2.
  - store:
    - `test_create_resizes_and_exif`: a 3200×1000 JPEG with EXIF orientation 6 is stored as 500×1600.
    - `test_rgba_flattened_white`.
    - `test_crud_roundtrip`: create, list, rename, get, delete; get afterwards raises KeyError.
    - `test_state_unknown_blob_rejected`.
    - `test_blob_roundtrip_and_png_validation`.
    - `test_bad_ids_rejected`: `"../x"` raises.
- [ ] **Step 2:** Run them. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run them, plus the full suite, so stencil trace stays unchanged. Expect all PASS.

### Task B4: renderer + API router

**Files:**
- Create `backend/cutfile/render.py` and `backend/cutfile/api.py`.
- Modify `backend/stencil/api.py`: `app.include_router(cutfile_router)` before the static mount, and set the store from `CUTFILE_DATA_DIR` or `<repo>/data/cutfile`.
- Test: `backend/tests/test_cutfile_api.py`.

**Interfaces:**
- `render.py`: `Renderer(store)` with `render(project_id, state, should_run=None) -> dict` (a RenderResult dict) and `mask(project_id, rotations, marks_hash) -> dict` (a MaskResult).
  - LRU caches keyed by parameter subsets:
    - image: `(id, rot)`;
    - mask: `(id, rot, marks)`;
    - Lab and flow: `(id, rot)`;
    - fdog field: `(id, rot, marks, blur, edge_contrast)`;
    - classes: `+ (threshold,)`.
  - Raise `Superseded` (as in the stencil pipeline) when `should_run()` turns false between stages.
  - A blob whose size ≠ the rotated image size raises `ValueError("blob size mismatch")`.
  - `timing_ms` records per-stage times.
- `api.py`: `router = APIRouter(prefix="/api/cut")` implementing every row of the spec table, with the same status codes:
  - the 50 MB cap → 413;
  - a non-image → 400;
  - unknown project or blob → 404;
  - superseded → 409 (per-project sequence counter, as in `stencil/api.py`);
  - blob size mismatch → 400.
  - Sync endpoints, so they run in the threadpool. Make the store and renderer overridable, so tests can point them at `tmp_path`, e.g. `get_store()` via `app.dependency_overrides` or a module-level `configure(root)`.

- [ ] **Step 1: Write failing tests** using `fastapi.testclient.TestClient(app)` with a tmp data dir:
  - `test_upload_render_defaults`: POST a 400×300 photo-like image (a gradient plus a dark ellipse). Render gives width 400, height 300, 3 layers whose colours match the defaults, a non-empty `d` for the black layer, and a `raster_png` that decodes to 400×300.
  - `test_state_roundtrip_and_list_order`: two projects; saving state on the first makes it first in `GET /projects`.
  - `test_blobs_and_touchup_layer`: upload a touchups PNG with a red 20×20 block, then render with layers plus red. The red layer's `d` is non-empty.
  - `test_marks_mask_endpoint`: green marks in the centre and red at the corner give a `mask_png` and a non-empty `mask_outline_d`. Rendering with those marks puts the background-colour layer outline in the result.
  - `test_rotation_dims`: `rotations=1` renders 300×400, and `GET image?rot=1` is a 300×400 PNG.
  - `test_blob_size_mismatch_400`.
  - `test_errors`: 404 unknown id, 400 non-image upload, 413 oversized upload (monkeypatch the cap smaller), 400 non-PNG blob.
  - `test_superseded_409`: call `render` with a `should_run` that returns False, and assert `Superseded` (unit level, like the stencil test).
  - `test_preview_roundtrip` and `test_delete_204`.
- [ ] **Step 2:** Run them. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the full suite: `.venv/bin/python -m pytest -q`. Expect all PASS (80 old plus the new ones).

---

## Frontend track

### Task F1: Shell + app switcher

**Files:**
- Create `frontend/src/Shell.tsx`.
- Move `App.tsx` to `frontend/src/stencil/StencilApp.tsx`, keeping the component and fixing its imports. If moving is risky, keep `App.tsx` and just rename the export usage.
- Modify `main.tsx` to render `<Shell/>`. Modify `styles.css` (app bar styles).

**Interfaces:** `Shell` reads `location.hash` and renders the global `header.appbar` with brand links `<a href="#/stencil">Stencil Creator</a>` and `<a href="#/cut">Cut File Maker</a>` (`aria-current="page"` on the active one). Below it goes `<StencilApp/>` or `<CutApp route={…}/>`. It remembers the last app in localStorage (`app`), and an empty hash goes to the last app. The stencil app's existing `<header className="topbar">` content moves into the app bar's subtitle area, or stays as is; just avoid two stacked headers that waste height.

- [ ] Implement, then run `npm --prefix frontend run build`. Expect a clean typecheck and build.

### Task F2: Cut app core — API client, palette, raster tools

**Files:** create:
- `frontend/src/cutfile/api.ts`: typed client for every contract route, with `AbortSignal` support for render and a `ApiError` with status.
- `frontend/src/cutfile/types.ts`: `ProjectState`, `Layer`, `Project`, `ProjectSummary`, `RenderResult`, `MaskResult`, and `DEFAULT_STATE`.
- `frontend/src/cutfile/palette.ts`: `PALETTE: {name, rgb}[]`, 70 entries = 14 columns × 5. The 13 hues are Red, Deep Orange, Orange, Yellow, Lime Green, Green, Aquamarine, Sky Blue, Blue, Purple, Magenta, Pink and Brown, each as Lighter / Light / base / Dark / Darker. The last column is White / Light Gray / Gray / Dark Gray / Black.
- `frontend/src/cutfile/raster.ts`: pure functions on `ImageData`:
  - `stampLine(img, x0,y0,x1,y1, radius, rgba: [r,g,b,a]) -> void`: hard-edged discs every ≤ 1 px along the segment, clipped. `rgba[3] = 0` erases.
  - `floodFill(target: ImageData, composite: ImageData, x, y, rgb) -> boolean`: a 4-connected scanline fill over the region of `composite` with the seed's colour, writing `rgb` at alpha 255 into `target`. Returns false when the seed colour already equals `rgb`.
  - `compositeOver(base: ImageData, top: ImageData) -> ImageData`.
  - `usedColors(img: ImageData) -> [r,g,b][]`: unique RGB where alpha == 255.
  - `rotateCW(img: ImageData) -> ImageData`.
  - `encodePng(img) -> Promise<Blob>` and `decodePng(blob|url) -> Promise<ImageData>`.
- `frontend/src/cutfile/layers.ts`:
  - `syncLayers(layers, backgroundColor, oldBackground, touchupColors) -> Layer[]`. The colours in use are bg, black, white and the touchup colours. Drop unused layers and append new colours as stacked, visible layers on top (end). Changing the background replaces the old bg colour's layer colour in place, merging if the new colour already has a layer.
  - `buildSvg(result: RenderResult, name: string, widthMm?: number) -> string`: visible layers bottom→top, `fill="rgb(r,g,b)" stroke="none" fill-rule="evenodd"`, `<title>`. With `widthMm`, `width="{mm}mm" height="{mm*h/w}mm"`; otherwise px.
- `frontend/e2e/unit-raster.mjs`: a node script that imports the compiled logic of `raster.ts`/`layers.ts`. Simplest is to keep those two files dependency-free and run them through Vite with `vite-node`-free plain `tsc` output to a tmp dir; or test them in the browser page via `page.evaluate`. It asserts:
  - `stampLine` with radius 1 at (0,0) clips without throwing and sets only pixels within distance ≤ 1;
  - `floodFill` fills exactly the 4-connected region;
  - `syncLayers` adds red on top and removes it when unused;
  - background swap replaces the colour in place.

- [ ] Implement, then run the build and `node frontend/e2e/unit-raster.mjs`. Expect PASS.

### Task F3: Cut app UI — dashboard, editor, download

**Files:** create:
- `frontend/src/cutfile/CutApp.tsx`: routes `#/cut` → Dashboard, `#/cut/p/<id>` → Editor, `#/cut/p/<id>/download` → Download.
- `frontend/src/cutfile/Dashboard.tsx`.
- `frontend/src/cutfile/Editor.tsx`: state, history, render/autosave effects, toolbar.
- `frontend/src/cutfile/Canvas.tsx`: zoom/pan viewport, SVG layers, overlays, pointer painting.
- `frontend/src/cutfile/Sidebar.tsx`: Photo and Background sidebars, Touchups and Layers disclosures.
- `frontend/src/cutfile/ColorPicker.tsx`, `frontend/src/cutfile/Slider.tsx` (a labelled `<input type="range">` with an accessible name equal to the label), `frontend/src/cutfile/Download.tsx`.
- Styles go in `frontend/src/cutfile/cutfile.css`, imported by `CutApp`.

Behaviour (exact copy and labels from the spec. Accessible names are used by the E2E, so keep them verbatim):
- **Dashboard:**
  - heading "My Projects", "Step 1: Upload Your Photo", and a button "Upload New Image" (hidden `input[type=file]` accepting `image/*`);
  - the hint "You can also drag and drop or paste an image onto this page.";
  - drop and paste handlers; the wrong-type messages are "It looks like you tried to drop a file that is not supported. Images must be .jpg, .jpeg, .png, or .gif." and "It looks like you tried to paste something that is not an image.";
  - cards (`li.project-card`) show `preview.svg`, falling back to the `image` URL, plus name and date, and buttons "Rename" (`prompt("New name for project")`) and "Delete" (confirm with the spec text);
  - clicking a card opens the editor; uploading navigates to the new project's editor.
- **Editor toolbar:**
  - link "My Projects";
  - buttons "Undo" and "Redo" (disabled when unavailable), "Rotate clockwise" (aria-label), "Zoom out" and "Zoom in";
  - a range "Zoom" (log scale; scale 0.55–6.05);
  - a range "Original / Cutout" (0 = original, 1 = cutout, default 1, disabled in background mode);
  - Ctrl/Cmd+Z undoes and Shift+Ctrl/Cmd+Z redoes;
  - the canvas fits the viewport when opened or rotated, with Ctrl+wheel zoom and wheel or space-drag pan.
- **Photo sidebar:**
  - sliders "Blur", "Edge Contrast" (mapped per Global Constraints), "Threshold" and "Remove Speckles";
  - a button "Remove Background", and a "Background Color" picker shown only when `state.marks` is set;
  - a disclosure button "Touchups":
    - tool buttons "Paintbrush", "Fill" and "Erase Touchups" (`aria-pressed`);
    - a slider "Brush Size";
    - a "Touchup Color" picker that opens the palette popover; each swatch is a button whose aria-label is the colour name, and used colours show ♥;
    - a button "Erase All Touchups".
  - a disclosure button "Layers" listing layers top→bottom (`li.cut-layer`). Each row has:
    - a thumbnail SVG;
    - a toggle button whose text is "Layered" or "Inlay";
    - "Move Up" and "Move Down" (disabled at the ends);
    - an eye button with aria-label "Hide layer" / "Show layer";
    - hovering highlights the path on the canvas.
  - a primary button "Download".
- **Background sidebar:**
  - tools "Mark Foreground", "Mark Background" and "Erase Marks";
  - "Brush Size";
  - "Start Over" (sets marks to null) and "Done";
  - the instruction text.
  - The canvas shows the original image with removed areas washed out, the marks overlay, and the yellow `mask_outline_d` stroke (from `POST /mask` after each mark stroke).
- **History:**
  - A checkpoint is taken after each discrete action and each stroke end; the max depth is 100.
  - A checkpoint is the full `ProjectState`.
  - When restoring, any marks/touchups hash that differs from the canvas raster reloads that raster from `GET /blobs/{hash}`, cached in a `Map<hash, ImageData>`.
- **Strokes:**
  - pointerdown/move uses `stampLine` into the in-memory ImageData and repaints the overlay canvas immediately;
  - on pointerup, `encodePng` → `POST /blobs` → `setState({touchups|marks: hash})`, plus `syncLayers` for touchups, then a checkpoint;
  - Fill calls `floodFill` on `compositeOver(decoded raster_png, touchups)` and commits the same way;
  - "Erase All Touchups" sets touchups to null and clears the raster.
- **Rotate:** rotate both rasters with `rotateCW`, upload them, then set `{rotations: (r+1)%4, marks, touchups}` in one checkpoint.
- **Render:**
  - 150 ms debounce on state change, `POST /render` with an AbortController;
  - ignore 409 and AbortError; keep the last result on screen with an "Updating…" pill while busy;
  - show an error banner (`role="alert"`) on other errors.
- **Autosave:** `PUT /state` 1 s after the last change, and `PUT /preview` with `buildSvg(result, name)` after each successful render (debounced 1 s).
- **Download view:**
  - the preview SVG;
  - an input "File Name" (default: project name), an input "Width (mm)" (optional);
  - a button "Download SVG", which triggers a Blob download of `<File Name>.svg` from `buildSvg` using the latest render;
  - a link "Back to editor".

- [ ] Implement, then run `npm --prefix frontend run build`. Expect a clean build.

### Task F4: Cut app E2E (`frontend/e2e/cutfile.mjs`)

**Usage:** `node e2e/cutfile.mjs <image> [outDir] [baseUrl]`, with the same structure as `smoke.mjs` (check/fail list, screenshots, page-error capture, exit code). Checks, in order:
1. Click the "Cut File Maker" link; the dashboard is shown.
2. Upload via the file input. The editor opens, and the first render response has 3 layers.
3. Each of the 4 sliders, when filled, triggers a new 200 render.
4. "Remove Background": drag a fg stroke at the image centre and a bg stroke near the top-left corner. The `/mask` response has a non-empty `mask_outline_d`. Click "Done". The render's layer 0 `d` is non-empty.
5. Open "Touchups", pick "Red" (aria-label), and drag a stroke. The next render has 4 layers, including red.
6. Undo gives a render with 3 layers; Redo gives 4.
7. Pick "Fill" and click a region. A render follows with no error.
8. Open "Layers": "Move Up" on a layer changes the order in the next render request; the "Layered" toggle becomes "Inlay".
9. "Rotate clockwise" swaps the render's width and height. Undo restores them.
10. "Download" → "Download SVG". The downloaded file parses as SVG (it contains `<svg` and as many `<path` elements as there are visible layers).
11. "My Projects": the project card is present. Rename it via the prompt (handle `page.on('dialog')`). Delete it (accept the confirm), and the card disappears.
12. No page errors and no `role=alert` banner.

- [ ] Write the script. The orchestrator runs it against the integrated server.

---

## Integration (orchestrator)

- [ ] Restart the server (`./run.sh`, with the frontend rebuilt). Run the full pytest suite, `smoke.mjs` (the stencil app must still pass) and `cutfile.mjs` on astronaut and cat. Fix the failures.
- [ ] Add a README section covering the Cut File Maker and the switcher. Commit.
