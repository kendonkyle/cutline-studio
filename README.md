# Stencil Creator + Cut File Maker

Two tools in one local app; switch between them with the links in the top bar.

- **Stencil Creator** — turn a photo or artwork into a set of **multi-layer spray-paint
  stencils** you can cut on a Brother ScanNCut (or any cutter that imports SVG). It separates the
  image into tone/colour layers, cleans them up so they survive a blade in cardstock, adds bridges
  that hold floating islands in place, previews the sprayed result live, and exports one SVG per
  layer.
- **Cut File Maker** — turn a photo into a bold line-art **layered SVG cut file** (vinyl decals,
  HTV, layered cardstock): remove the background, touch up with colours, and download one SVG with a
  path per colour layer. See [Cut File Maker](#cut-file-maker) below.

## Install (macOS)

```bash
brew install potrace                      # vector tracing
python3.12 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt
npm --prefix frontend install
```

## Run

```bash
./run.sh            # builds the frontend on first run, then serves http://127.0.0.1:8000
```

For frontend development with hot reload: run `./run.sh` in one terminal and
`npm --prefix frontend run dev` in another (Vite on :5173 proxies `/api` to :8000).

## How it works

- **Layers are sprayed lightest → darkest** (Layer 1 first). Each layer's cut-out covers its
  tone *and everything darker*, so later layers paint over earlier ones. That makes the result
  forgiving of slight misalignment and lets bridges hide under later layers.
- **Photo mode** splits by brightness into N tones (adjust the tone cut sliders, or *Auto* for
  equal areas). **Graphic mode** picks N colours (k-means) for flat artwork.
- All cleanup values are in **mm / mm²** at the output size you set:

| Control | What it does | Default |
|---|---|---|
| Width / Margin | Output image width; card margin around it (holds registration marks) | 250 / 15 mm |
| Pre-blur | Softens the image before separation (fewer tiny regions) | 0.5 mm |
| Smooth edges | Rounds off jagged outlines | 0.5 mm |
| Curve smoothness | How freely the tracer uses curves vs corners | 1.0 |
| Min cut width | Cut-outs thinner than this are widened | 1.5 mm |
| Min wall width | Card strips thinner than this are removed (they'd tear) | 2.0 mm |
| Speck size | Cut-outs and card bits smaller than this are dropped | 3 mm² |
| Bridge width | Width of the card bridges holding islands | 2.0 mm |
| Bridges per island | 1–3 | 1 |
| Bridge hiding | How far a bridge may detour to stay under a later layer (1 = shortest) | 6 |

- **Bridges** shown blue in the layer view are hidden by a later layer; **red** ones will show in
  the final piece (the darkest layer has nothing covering it, so its bridges always show). The
  layer list and warnings panel report visible bridge area per layer.
- A warning appears if the sheet won't fit a ScanNCut mat (305×305 or 305×610 mm).
- **Invert** (per layer, in the layer list) swaps cut and card inside the image area: the
  shapes stay as card and everything around them is cut away, so you spray *around* them.
  Shapes that would fall out are bridged to the sheet like any other island, and inverted
  layers export as `layer-N-<colour>-inv.svg`.

## Export

*Download all (zip)* or per-layer *SVG*. Each SVG is the full sheet at real size
(`width="…mm"`): filled cut shapes, an outer frame, and identical **registration crosses** in the
four corners of every layer — line the crosses up when stacking layers to spray. Import into
CanvasWorkspace / ScanNCut; the size is preserved.

## Cut File Maker

Open it from the top bar (or `http://127.0.0.1:8000/#/cut`).

1. **My Projects** — *Upload New Image* (or drag & drop / paste an image anywhere on the page).
   Projects save automatically to `data/cutfile/` (override with `CUTFILE_DATA_DIR`); cards can be
   renamed or deleted. Images are scaled so the long side is at most 1600 px.
2. **Adjust** the line art:

| Control | What it does | Range (default) |
|---|---|---|
| Blur | Amount of detail — higher is more abstract | 0–6 (2) |
| Edge Contrast | Emphasises where dark and light meet (good for fur/hair; keep low for faces) | 0–200 (≈80 on the slider) |
| Threshold | Balance of black vs white | 0–1 (0.35) |
| Remove Speckles | Drops specks up to this many px² from every layer | 0–40 (5) |

3. **Remove Background** — paint *Mark Foreground* (green) on the subject and *Mark Background*
   (red) on what to drop; the yellow line shows the boundary the computer found. *Done* returns;
   removed areas become the **Background Color** layer (pick its colour once marks exist).
4. **Touchups** — *Paintbrush*, *Fill* and *Erase Touchups* with a brush size and a palette
   (♥ marks colours already used). Painting with a new colour adds a new layer.
5. **Layers** — listed top to bottom. **Layered** pieces extend underneath the layers above them
   (forgiving to stack); **Inlay** pieces are exactly their own colour (puzzle-style). Reorder with
   ▲/▼, hide with the eye (hidden layers are left out of the download), hover to highlight.
6. Top bar: Undo/Redo (also ⌘/Ctrl+Z, ⇧⌘/Ctrl+Z), rotate, zoom (⌘/Ctrl+wheel; wheel or
   Space-drag pans), and an **Original ↔ Cutout** crossfade.
7. **Download** — choose a file name and, optionally, a width in mm (otherwise the SVG is in image
   pixels). The SVG has one filled path per visible layer, bottom to top — exactly what the canvas
   shows. In your cutter software delete the background layer if you don't want it cut.

## Tests

```bash
.venv/bin/python -m pytest -q                         # backend unit + API tests (both apps)
node frontend/e2e/unit-raster.mjs                     # Cut File Maker pixel/layer logic
node frontend/e2e/smoke.mjs   path/to/photo.jpg out/  # Stencil Creator browser test (needs ./run.sh + Google Chrome)
node frontend/e2e/cutfile.mjs path/to/photo.jpg out/  # Cut File Maker browser test
```

## Not yet

FCM export and manual touch-up for the Stencil Creator (hand-placed bridges, erasing) are deferred.
