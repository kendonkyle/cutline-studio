# Stencil Creator

Turn a photo or artwork into a set of **multi-layer spray-paint stencils** you can cut on a
Brother ScanNCut (or any cutter that imports SVG). It separates the image into tone/colour
layers, cleans them up so they survive a blade in cardstock, adds bridges that hold floating
islands in place, previews the sprayed result live, and exports one SVG per layer.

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

## Tests

```bash
.venv/bin/python -m pytest -q                       # backend unit + API tests
node frontend/e2e/smoke.mjs path/to/photo.jpg out/  # browser smoke test (needs ./run.sh running + Google Chrome)
```

## Not yet

FCM export and manual touch-up (hand-placed bridges, erasing) are deferred.
