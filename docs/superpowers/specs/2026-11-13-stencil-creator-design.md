# Multi-Layer Stencil Creator — Design

Date: 2026-11-13

## Intent

Turn a photo or piece of art into a set of multi-layer spray-paint stencils that can
actually be cut on a **Brother ScanNCut blade cutter in cardstock**. Existing tools
(`gmic`) can separate colours, but the resulting layers have lines too fine to cut, no
bridges for floating islands, and no preview. This app separates, cleans up, bridges,
previews and exports — all driven by sliders with a live preview.

## Goals

- Open/upload an image (PNG/JPEG).
- Two separation modes:
  - **Photo mode** — reduce to N tones (2–8, default 4) by luminance; adjustable tone
    boundaries (default: evenly spaced quantiles); optional pre-blur/denoise.
  - **Graphic mode** — k-means (Lab space) to N colours, ordered light→dark; similar
    colours merge by lowering N.
- Output a stack of layers, sprayed **lightest → darkest**. Layers are **cumulative**:
  layer k's paint region = every pixel at tone k *or darker*, so later layers overpaint
  earlier ones (forgiving of misregistration, and enables hidden bridges).
- Physical size set up front (width in mm; height follows aspect). Warn if it exceeds
  the ScanNCut mat (305×305 mm standard, 305×610 mm large).
- All cleanup thresholds in **mm**, each a slider:
  - Smoothing (pixel-level smoothing + curve tracing tolerance).
  - Minimum cut width (default 1.5 mm) — paint regions thinner than this are widened
    to the minimum (or removed if very small).
  - Minimum wall width (default 2.0 mm) — card strips between cuts thinner than this
    are removed (cut away) so they don't tear.
  - Speck removal (default 3 mm²) — paint specks and card specks below this area removed.
  - Bridge width (default 2.0 mm) and bridges per island (1–3, default 1).
- **Bridges**: any card island (card not connected to the outer frame) gets bridged to
  the main sheet. Bridges are routed by least-cost path through the paint region, where
  pixels that a *later* layer will paint over are cheap and visible pixels are expensive.
  Bridges that land in visible areas are flagged (red in preview, counted in warnings).
  The darkest layer has nothing covering it; its bridges are always flagged.
- Preview:
  - **Composite**: simulated spray result (each layer's colour painted in order over the
    substrate colour, including the effect of bridges).
  - **Single layer**: the stencil sheet (card vs cut-out), islands/bridges highlighted,
    visible bridges in red.
  - **Original** image.
  - Per-layer colour pickers (defaults from the separated colours / grey ramp) and
    per-layer enable toggle (e.g. skip a base coat).
- Export: one **SVG per layer** (and a zip of all), filled closed paths for the cut-out
  regions, real mm units (`width="…mm"`), plus an outer frame and identical
  **registration marks** on every layer. Imports into CanvasWorkspace/ScanNCut at size.

## Non-goals (for now)

- FCM export (explicitly deferred; the export layer is pluggable so it can be added).
- Manual touch-up (painting bridges, erasing blobs) — later.
- Multi-user/hosted deployment, accounts, cloud storage.

## Anti-goals

- A preview that doesn't match the export. The preview is rendered from the same
  processed masks / traced paths that the SVG exporter uses.
- Sliders that feel dead: processing must return in well under ~1.5 s for a typical
  image at default working resolution, so the preview keeps up with debounced slider moves.
- SVGs that import at the wrong size or as strokes instead of cut shapes.

## Constraints

- macOS, local only. Python 3.12, Node 26 available. `potrace` installed via Homebrew.
- Blade cutter in cardstock: thin features tear; minimums above are defaults, all adjustable.

## Approaches considered

1. **Local web app: Python (FastAPI + OpenCV/scikit-image + potrace) backend, browser
   UI (Vite + React + TypeScript).** — *Chosen.* Python has the best image-morphology
   and path-finding libraries; the browser gives a rich slider/preview UI; one command
   to run locally.
2. Pure in-browser app (OpenCV.js / WASM potrace). No backend, but heavier to build,
   weaker libraries for least-cost routing, slower on large images.
3. Desktop Python GUI (Qt). Single process, but a clunkier preview/slider UI and harder
   to iterate on visually.

`gmic` is not used in the live pipeline: spawning it per slider change is too slow and
the separation it does is easily reproduced with OpenCV. (Could be added later as an
alternative separation backend.)

## Architecture

```
backend/ (Python package `stencil`)
  separation.py   image -> ordered tone/colour labels + layer colours
  cleanup.py      mask ops in px with mm->px conversion (specks, widen, walls, smooth)
  bridges.py      island detection + least-cost bridge routing, visibility flags
  trace.py        mask -> SVG path data via potrace (CLI, subprocess) in mm units
  export.py       per-layer SVG documents, frame, registration marks, zip
  pipeline.py     params -> full result (layers, previews, warnings); caching by stage
  api.py          FastAPI: POST /api/image (upload), POST /api/process (params),
                  GET /api/export/{layer}.svg, GET /api/export.zip; serves frontend build
frontend/ (Vite + React + TS)
  Upload / open image, size + mode + sliders panel, layer list (colour, enable),
  preview canvas (composite / layer / original), warnings, export buttons.
```

- Working resolution: px/mm derived from target size, capped so the long side is
  ~1500 px for preview (export may use a higher resolution, e.g. up to 3000 px).
- Pipeline stages are cached by the params they depend on (separation cached per image +
  mode params; cleanup per layer; tracing per layer) so moving a bridge slider doesn't
  redo separation.
- Process darkest → lightest for bridges, so "hidden" for layer k uses the final
  (post-bridge) paint mask of layer k+1.
- Params are a single JSON object (pydantic model) shared by frontend and backend.

## Testing

- pytest unit tests on synthetic images (known shapes: an "O" for islands, thin lines for
  widening, specks, gradient for tone separation) — assert measurable outcomes (no card
  islands after bridging, min feature width respected, SVG dimensions in mm).
- API tests with FastAPI TestClient.
- End-to-end smoke: start the server, upload a sample photo, move sliders, export zip;
  verified in a real browser (Playwright).

## Left to the builder

Exact morphology recipes, potrace parameters, k-means details, UI layout/styling,
caching mechanism, registration mark design (simple corner crosses/triangles outside
the image area inside the frame).
