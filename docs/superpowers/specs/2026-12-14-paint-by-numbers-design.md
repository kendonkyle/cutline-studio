# Paint by Numbers — design

## Intent

A third app next to the Stencil Creator and the Cut File Maker: turn a photo into a printable
paint-by-numbers picture — outlined regions, each labelled with the number of its paint, a colour
key, and a painted reference. Reached from the app switcher (`#/pbn`).

## Shape

Follows the Stencil Creator's architecture, not the Cut File Maker's:

- in-memory image store (6 most recent images), no projects on disk;
- `POST /api/pbn/process` returns geometry; the browser draws the preview; `POST /api/pbn/export`
  draws the same geometry server-side (template / painted SVG, palette CSV, zip);
- debounced, abortable requests; a request superseded on the server returns 409 and is ignored;
- staged caching in `pbn/pipeline.py`: resize → smooth → quantize → regions → vectorize.

Style (line width, number size, colour hint, colour key, paint colour overrides) never reaches the
pipeline: it is drawn in the browser and sent with the export. Downloads use the params of the
result on screen, so a download always equals the preview.

## Algorithm (`backend/pbn`)

1. **Smooth** (`segment.smooth_image`): repeated bilateral filtering (+ small median) with a radius
   in mm — flattens texture, keeps edges.
2. **Quantize**: k-means in float CIE Lab on a 120k-pixel sample, deterministic seed.
3. **Clean regions** (`segment.clean_regions`), in rounds:
   - 4-connected regions of equal colour;
   - regions below the area threshold (schedule ⅛ → ½ → 1 × min area, so specks go first) or whose
     inscribed radius is below half the min width are removed;
   - in two rounds, thin parts of every region are trimmed by a global morphological opening at
     0.6 × that radius (whiskers, slivers) — trimming at the full radius broke fur into Voronoi-like
     cells and lost eye outlines;
   - removed pixels take the colour of the nearest kept pixel (`distanceTransformWithLabels`), so a
     thin strip is split between its neighbours.
4. **Finish**: palette = mean image colour per surviving index, numbered lightest first; each
   label goes to its region's pole of inaccessibility (max of the inside distance transform).
5. **Vectorize** (`vectorize.py`): borders along pixel edges; corners with ≥ 3 regions (and the
   image corners) are nodes; node-to-node runs are chains, each the border of exactly two regions.
   Each chain is smoothed once (midpoints, then [1 2 1] passes, endpoints fixed) and simplified;
   the outline draws every chain once and each region's path is assembled from its chains with the
   region always on the left, so neighbours share identical edges and `nonzero` fill keeps holes.
   Tests check, with smoothing off, that every region's signed area equals its pixel count.

Number size: `min(font_mm, max(fit, 1 mm))`, where `fit` (from the inscribed radius and the digit
count, Arial digit metrics) is computed by the backend and the clamp is shared by
`export.font_px` and `frontend/src/pbn/render.ts`.

## Preview (`frontend/src/pbn/Preview.tsx`)

Tabs: *Template*, *Painted*, *Compare*, *Original*, sharing one pan/zoom view. *Compare* stacks
the painted SVG over the template SVG (same viewBox, so they line up exactly) and clips the painted
copy at a vertical divider. The divider is fixed to the viewport, not the picture, so the picture
pans and zooms under it; the clip (`clip-path: inset(...)` on the top SVG) is measured from the
two bounding boxes after layout and on resize, and written straight to the DOM so dragging does
not re-render the SVGs. The divider is a `role="slider"`: pointer drag (which does not pan),
arrow keys (Shift for bigger steps), Home/End, double-click to centre. The divider and the clip
live in `frontend/src/components/CompareSplit.tsx`, shared with the Stencil Creator's Compare tab
(stencil composite over the original photo).

## Defaults

400 mm wide, 1200 px detail, 16 colours, 1 mm smoothing, 10 mm² min region, 2 mm min width,
outline smoothing 2 — a few hundred regions for a typical photo, ~0.5 s per full run.

## Non-goals

PDF output, fixed paint sets (choosing from a manufacturer's palette), mixing recipes, saved
projects, manual region editing.
