# Stencil Creator + Cut File Maker + Paint by Numbers

Three tools in one local app; switch between them with the links in the top bar.

- **Stencil Creator** — turn a photo or artwork into a set of **multi-layer spray-paint
  stencils** you can cut on a Brother ScanNCut (or any cutter that imports SVG). It separates the
  image into tone/colour layers, cleans them up so they survive a blade in cardstock, adds bridges
  that hold floating islands in place, previews the sprayed result live, and exports SVG (one per
  layer, or all in one), DXF, PNG or a print-and-cut-by-hand PDF.
- **Cut File Maker** — turn a photo into a bold line-art **layered SVG cut file** (vinyl decals,
  HTV, layered cardstock): remove the background, touch up with colours, and download one SVG with a
  path per colour layer. See [Cut File Maker](#cut-file-maker) below.
- **Paint by Numbers** — turn a photo into a printable **paint-by-numbers template**: outlined
  regions, each with the number of its paint, plus a colour key, a painted reference and a palette
  list. See [Paint by Numbers](#paint-by-numbers) below.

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
- **Photo** adjustments come first, before anything is separated: *Left* / *Right* turn a quarter
  turn, *Mirror* flips left to right, *Straighten* turns by a small angle (±45°, the corners are
  cropped off so nothing is empty), *Crop…* opens a frame on the Original tab (drag it, its
  handles, or draw a new one outside it), and *Brightness*, *Contrast* and *Gamma* change the
  tones (try contrast when tones blend together). The Original and Compare tabs show the adjusted
  photo, the width stays what you set and the height follows the crop. Turning or mirroring
  keeps your crop on the same part of the picture. *Reset photo* undoes all of it; *Reset to
  defaults* and presets leave it alone, and opening another image clears it.
- **Background** removal: *Mark background…* opens the Original tab for painting. Paint a
  stroke on the subject with *Keep* (green) and one on what to drop with *Remove* (red); the
  removed area is tinted red. Add strokes where it went wrong (later strokes win), *Undo* /
  *Redo* (Ctrl/⌘ Z, Shift Ctrl/⌘ Z) or *Clear marks*; drag outside the picture or with the middle
  button to pan while painting. It uses the Cut File Maker's watershed + grabCut. The removed
  background is *Unpainted* (card on every layer, so the surface shows) or *Layer 1 colour* (only
  the base layer paints it). Tone cuts and layer colours then come from the subject alone. Marks
  are stored in the photo's own pixels, so they stay put when you crop or turn.
- **Text** stencils: *Text…* under *Image & size* takes up to 8 lines of lettering, a font
  (*Bold sans*, *Stencil*, *Condensed*, *Rounded*, *Serif* or *Typewriter*; each uses the
  closest font installed, so *Stencil* falls back to a bold sans without one) and letter spacing. *Create text stencil*
  draws it in the browser at about 4000 px on its long side and opens it as the image (named
  after the first line) with the *Single sheet* preset and a 50% tone cut, so you get one
  black-and-white sheet. The centres of O, A, D, R and so on are islands, so bridges hold them on.
- **Saved stencils**: every image you open (or text you create) becomes a saved stencil, and
  your work on it saves itself as you go: every setting, the photo adjustments, background
  marks, hand edits, tone cuts, layer colours and which layers are on. The sidebar shows its
  name (click to rename it) and *Saved* / *Saving…* next to it. The address
  (`#/stencil/p/<id>`) names the stencil, so a reload, a bookmark or the browser's Back button
  brings it back as you left it. *My stencils…* (or the link on the empty page) lists them
  newest first with a picture of each stencil; click one to open it, or *Delete* it. They live
  in `data/stencil/` (override with `STENCIL_DATA_DIR`): the original file, the settings and a
  thumbnail per stencil. Export and print choices are kept in the browser, not per stencil.
- **Start from** a preset, then fine-tune. Presets keep the width, margin, detail, substrate and
  touch-up setting, and stay highlighted until you change something:
  - *Single sheet* — one black-and-white stencil: two tones with the light base layer off (the
    surface shows through) and the dark layer black. Move *Cut 1* to set the threshold.
  - *Portrait* — three tones (highlights, mid-tones, shadows) with a little extra smoothing.
  - *Detailed* — five tones with finer cleanup, for larger stencils.
  - *Logo / graphic* — graphic mode, three colours, sharper corners.
- **Preview tabs**: *Composite* (the finished piece), one tab per layer (card, cuts and bridges),
  *Compare* (the composite over your photo with a divider you drag, or move with the arrow keys,
  to wipe between them; the picture pans and zooms under it) and *Original* (the adjusted photo).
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
| Touch-up sheets | Extra sheet per layer whose bridges show, to fill the gaps (see below) | on |

- **Bridges** shown blue in the layer view are hidden by a later layer; **red** ones will show in
  the final piece (the darkest layer has nothing covering it, so its bridges always show). The
  layer list and warnings panel report visible bridge area per layer.
- **Touch-up sheets** fill in the bridges that show. For each layer with visible bridges there is
  an extra sheet with holes only where they show (grown by 0.75 mm, and never outside the area
  that layer was meant to paint). Spray it right after its layer, in the same colour, before the
  next layer. The composite then shows the gaps filled; the layer view outlines the holes in
  green, and the layer list offers a *Touch-up* download. Touch-up sheets are added to every
  export (`layer-N-<colour>-touchup.svg`, after their layer) and to the print PDF, where a sheet
  split across pages only prints the pages that have holes. Turn them off in the Bridges group.
- **Hand edits**: on a layer's tab, *Edit layer N* opens a toolbar. *Cut* paints more cut-out;
  *Card* paints card back (draw it across a cut to make your own bridge, e.g. where an automatic
  one would show); *Flip* is a click: on a card island it drops the island out (cut), on a cut
  shape it fills the shape in (card). Card that reaches the edge of the picture holds the stencil
  together, so a flip never cuts it. Edits are applied after cleanup and before bridging, so
  islands you create are still bridged and the checks and touch-up sheets still run. They share
  *Undo* / *Redo* (Ctrl/⌘ Z) with the background marks; *Clear* removes the layer's edits, and the
  layer list counts them. Like the marks they are stored in the photo's pixels, so they survive a
  crop or a change of detail; changing the number of layers or the mode (or applying a preset)
  clears them, with a notice.
- A warning appears if the sheet won't fit a ScanNCut mat (305×305 or 305×610 mm).
- **Invert** (per layer, in the layer list) swaps cut and card inside the image area: the
  shapes stay as card and everything around them is cut away, so you spray *around* them.
  Shapes that would fall out are bridged to the sheet like any other island, and inverted
  layers export as `layer-N-<colour>-inv.svg`.

## Export

Pick a **Format** under the layer list, then *Download all* or a layer's own button. Every format
is the full sheet at real size with the same geometry as the preview: the cut shapes, an outer
frame, and identical **registration crosses** in the four corners of every layer — line the
crosses up when stacking layers to spray.

| Format | What you get | For |
|---|---|---|
| SVG, one per sheet | `layer-N-<colour>.svg` per layer (zip for all), `width="…mm"` | ScanNCut / CanvasWorkspace, Cricut, Inkscape |
| SVG, all in one | `stencils-combined.svg`: each sheet is a named group (an Inkscape layer) with its own copy of the frame, filled in the layer colour | Cricut Design Space, Silhouette Studio, CanvasWorkspace multi-layer import. The shared frame keeps the layers aligned: in Design Space, *Attach* each group before *Make it* so the cuts keep their place on the mat |
| DXF | `layer-N-<colour>.dxf` per layer (zip for all): AutoCAD R12, millimetres, closed polylines (curves flattened to 0.02 mm) on layer `CUT`, the sheet outline on `FRAME`, the crosses on `MARKS` | Laser cutters, CNC, Silhouette Studio Basic (which has no SVG import) |
| PNG | `layer-N-<colour>-<dpi>dpi.png` per layer (zip for all), black cut areas on white at 150, 300 or 600 dpi, with the DPI stored so it prints at true size | Apps that trace images; printing from an image viewer |

Touch-up sheets come after their layer in every format. A sheet over 80 megapixels as PNG is
refused: pick a lower DPI.

## Printing (cut by hand)

No cutting machine? The **Print (PDF)** panel makes one PDF with every enabled layer at true
size, ready to print, cut with a craft knife and spray:

- **Paper** A4, Letter, A3 or Tabloid; **orientation** Auto (fewest pages; on a tie the paper
  follows the sheet's long side), Portrait or Landscape.
- A sheet bigger than the paper is **split across pages** with the chosen **overlap** (default
  10 mm). Pages are labelled by row letter and column number (A1 is top left). A dashed trim line
  runs down the middle of each overlap with half crosses on it: trim each page along the dashed
  line at its left and top edges, lay it over its neighbour so the crosses and the drawing line
  up, and tape it.
- **Page margin** (default 8 mm) is your printer's unprintable edge; nothing is drawn there.
- **Ink saver** outlines the cut areas instead of filling them black.
- **Show pages on the preview** draws the page grid over the sheet, and the panel shows how many
  pages the PDF will have.
- The first page is a cover: print instructions, a **50 mm square to check the scale** (print at
  100 % / Actual size, never "Fit to page"), the layers in spraying order with their page
  numbers, and an assembly map.

The PDF uses exactly the preview's geometry, like the SVGs.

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

## Paint by Numbers

Open it from the top bar (or `http://127.0.0.1:8000/#/pbn`), then open or drop an image. The
preview updates as you move the sliders; *Template* is what you print, *Painted* is the finished
look, *Compare* puts the painted picture over the template with a divider you drag (or move with
the arrow keys) to wipe between them, and *Original* is your photo. Wheel zooms, drag pans,
double-click fits.

How it works: the photo is smoothed with an edge-preserving filter (texture flattens, edges stay),
reduced to N colours with k-means in CIE Lab, and then every region that is too small to paint or
too narrow to hold a number is merged into its neighbours (thin slivers such as whiskers are
trimmed off bigger regions too). Borders are traced along pixel edges and each border between two
regions is smoothed **once and shared** by both, so outlines are single lines and filled regions
meet without gaps. Each number sits at the point of its region farthest from the border, sized to
fit. Paints are numbered lightest (1) to darkest.

| Control | What it does | Default |
|---|---|---|
| Width | Printed width of the picture; the region limits are measured at this size | 400 mm |
| Detail | Processing resolution (long side) | 1200 px |
| Colours | Number of paints (unused ones are dropped) | 16 |
| Smoothing | Edge-preserving smoothing before colours are picked; more = simpler areas | 1.0 mm |
| Min region size | Smaller areas are merged into their neighbours | 10 mm² |
| Min region width | Narrower areas are merged, so every region fits a number | 2.0 mm |
| Outline smoothing | 0 follows the pixels; higher = rounder outlines | 2 |
| Line width / Number size / Colour hint | Template style only (no reprocessing); numbers shrink to fit small regions, never below 1 mm; the hint tints regions with a pale version of their paint | 0.25 mm / 3 mm / 0 % |

**Palette** (right): click a colour to highlight its regions; click the swatch to change the paint
colour (e.g. to match paints you own) — this changes the key, painted view and downloads, not the
regions. Changes are kept until the colours are re-picked (Colours, Smoothing, Width or Detail).

**Download** (real size, 10 mm margin): *Template* SVG (outlines, numbers and, unless turned off,
the colour key below the picture), *Painted* SVG, *Palette CSV* (number, hex, RGB, coverage,
regions) or all three as a zip. Downloads use exactly the geometry shown in the preview. Print the
SVG at 100 % from a browser or a vector editor.

## Tests

```bash
.venv/bin/python -m pytest -q                         # backend unit + API tests (both apps)
node frontend/e2e/unit-raster.mjs                     # Cut File Maker pixel/layer logic
node frontend/e2e/smoke.mjs   path/to/photo.jpg out/  # Stencil Creator browser test (needs ./run.sh + Google Chrome)
node frontend/e2e/cutfile.mjs path/to/photo.jpg out/  # Cut File Maker browser test
node frontend/e2e/pbn.mjs     path/to/photo.jpg out/  # Paint by Numbers browser test
```

## Not yet

FCM export for the Stencil Creator is deferred.
Paint by Numbers has no PDF export, fixed paint sets or manual region editing yet.
