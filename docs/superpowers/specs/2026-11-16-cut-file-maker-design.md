# Cut File Maker — design

## Intent

A second app in the same tool, next to the Stencil Creator. The user picks between them with an app switcher in the
UI. It reproduces the image-editing capabilities of cutecutter.com/dashboard (photo → layered SVG cut file
for vinyl/HTV/cardstock on a cutting machine). Account management and login are out of scope. Everything else the site's editor does is
in scope. The user said "make reasonable assumptions and keep going until done", so the calls below are mine.

## What the reference site does (researched from its public pages and its served app bundle)

1. **Dashboard ("My Projects")**: "Upload New Image" plus drag & drop or paste anywhere. Accepted inputs: jpg/jpeg/png/gif.
   Each project card can be opened, renamed ("New name for project") or deleted ("Are you sure you want to delete this
   project? This action cannot be undone."). Projects autosave.
2. **Editor, Photo mode**:
   - The image becomes a black/white line-art raster using a *flow-based extended difference of Gaussians* (FDoG/XDoG).
   - Sliders: **Blur** (0–6, default 2), **Edge Contrast** (0–200, default 5). The Edge Contrast slider shows `200·(v/200)^0.25` and stores `200·(s/200)^4`. Also **Threshold** (0–1, default 0.35) and **Remove Speckles** (0–40, default 5; the tracer drops paths with area ≤ this many px).
   - **Remove Background** switches to Background mode. Once a background mask exists, a **Background Color** picker appears.
   - **Touchups** (collapsible):
     - tools: Paintbrush, Fill (flood fill of a same-colour region), Erase Touchups;
     - **Brush Size** 1–30;
     - **Touchup Color** palette, where used colours carry a heart;
     - **Erase All Touchups**.
     - Painting with a colour that is not yet used creates a new layer of that colour.
   - **Layers** (collapsible), listed top to bottom. Each layer has:
     - a thumbnail;
     - a **Layered/Inlay** toggle;
     - **Move Up** / **Move Down**;
     - hovering highlights that layer on the canvas.
   - **Download** opens the download step.
   - Top bar:
     - My Projects;
     - Undo / Redo;
     - Rotate clockwise;
     - zoom out, a log zoom slider (scale 0.55–6.05) and zoom in;
     - an **Original ↔ Cutout** crossfade slider, disabled in Background mode.
3. **Editor, Background mode**:
   - tools: **Mark Foreground** (green), **Mark Background** (red), **Erase Marks**;
   - Brush Size;
   - **Start Over** clears the marks; **Done** returns to Photo mode;
   - instruction text: "Mark part of the foreground and part of the background. The computer will try to find the boundary.";
   - a yellow line shows the computed boundary. Removed pixels become the background colour.
4. **Layers model**:
   - Default layers, bottom to top: background pink `[241,177,193]`, white, black. All are Layered.
   - The colours in use are the background colour, black, white, and every touchup colour.
   - Layer *k*'s cut shape is the set of pixels of its colour. If the layer is Layered (stacked), the shape also includes the pixels of every colour of the layers above it, so the layer extends under them.
   - Inlay layers contain only their own colour.
   - Paths are filled, `fill-rule: evenodd`, `stroke: none`.
5. **Download**: a "File Name" field, then an SVG with `width`/`height` equal to the image px, `viewBox="0 0 W H"`, `<title>` = name, and one path per layer from bottom to top.

## Goals

- Every capability listed above works in our app, behind an app switcher. The Stencil Creator keeps working unchanged (its tests and E2E pass).
- Projects persist locally on disk, with no accounts.
- Live preview: the traced result updates within about 0.5 s of a slider change on a 1600 px image.

## Non-goals

- Login, accounts, email, the "buy us a coffee" link, iPad download instructions, the mobile-browser block, and analytics.
- Pixel-identical output to the reference site. The algorithm family and the controls match; exact pixels need not.
- Using the reference site's name or branding. Our app is called **Cut File Maker**.

## Anti-goals

- The download must not differ from what the canvas shows. Both are built from the same traced paths.
- Undo must never lose touchup or mark strokes.

## Approaches considered

- **A. Server-side processing (chosen).** Python/OpenCV does XDoG, background segmentation, potrace tracing and storage, in the existing FastAPI app. React does the UI, painting, undo and SVG assembly.
  - This reuses the existing stack: potrace, the OpenCV venv, the FastAPI app, and Playwright E2E.
  - Painting stays instant because strokes are drawn locally; the server re-traces when a stroke ends.
- B. Client-side WebGL plus a JS potrace port, like the reference site. It is more responsive, but it duplicates tracing in a second language and diverges from the stack.
- C. A separate app or server. It is simpler to isolate, but the user asked for a switcher in one UI.

## Decisions (my calls)

- **Name and switcher:**
  - The global app bar holds plain links `Stencil Creator` and `Cut File Maker`, with `aria-current="page"` on the active one. They are deliberately not `role="tab"`, because the stencil E2E counts tabs.
  - Hash routes: `#/stencil` (default), `#/cut`, `#/cut/p/<id>`, `#/cut/p/<id>/download`.
  - The last-used app is remembered in localStorage.
- **Working resolution:** uploads are EXIF-transposed, flattened onto white, and resized so the long side is at most **1600 px**. Blur and brush sizes are in working-image px.
- **Background segmentation:** marks are brush strokes. A marker-seeded watershed runs on the image, then OpenCV grabCut refines it (at most 800 px, 3 iterations) and the result is upscaled. Marked pixels always keep their mark. With no foreground or no background marks there is no mask, and everything is kept.
- **Persistence:**
  - Data lives in `data/cutfile/<id>/` (gitignored). `CUTFILE_DATA_DIR` overrides the location.
  - The mark and touchup rasters are content-addressed PNG blobs, so undo and redo only swap hashes and never re-upload.
- **Rotation:** `rotations` (0–3, ×90° clockwise) is part of the state. The server serves and renders the rotated image. Mark and touchup blobs are in rotated coordinates, and the client rotates its rasters when you rotate.
- **Painting** uses hard-edged disc stamping into ImageData, with no anti-aliasing, so it never creates stray in-between colours or layers.
- **Extras beyond the reference site** (cheap and useful):
  - a per-layer visibility (eye) toggle, where hidden layers are left out of the download;
  - an optional "Width (mm)" on download, so the SVG gets physical units for ScanNCut/CanvasWorkspace;
  - keyboard Undo/Redo.

## API contract (backend ⇄ frontend)

All routes are under `/api/cut`. JSON uses snake_case. Colours are `[r,g,b]` ints.

```
ProjectState {
  blur: float 0..6 = 2
  edge_contrast: float 0..200 = 5
  threshold: float 0..1 = 0.35
  remove_speckles: float 0..40 = 5
  rotations: int 0..3 = 0
  background_color: [r,g,b] = [241,177,193]
  layers: Layer[] = [{color:[241,177,193]}, {color:[255,255,255]}, {color:[0,0,0]}]   // bottom → top
  marks: str | null = null      // blob hash; RGBA PNG: opaque red = background mark, opaque green = foreground mark, alpha 0 = none
  touchups: str | null = null   // blob hash; RGBA PNG: alpha 255 = touchup pixel of that RGB, else none
}
Layer { color: [r,g,b], stacked: bool = true, visible: bool = true }
ProjectSummary { id, name, created, updated, width, height }   // ISO-8601 times; width/height of the unrotated working image
Project = ProjectSummary + { state: ProjectState }
RenderResult {
  width, height                 // rotated working image px
  layers: [{ color, stacked, visible, d }]   // d = SVG path data in image px, absolute coords; same order as state.layers
  raster_png: str               // base64 PNG (RGB) of the palette composite BEFORE touchups (classes → colours, background colour where masked)
  mask_outline_d: str           // SVG path of the background-mask boundary ("" if no mask)
  timing_ms: {stage: ms}
}
MaskResult { mask_png: str | null /* base64 L PNG, 255 keep / 0 removed */, mask_outline_d: str }
```

| Method & path | Body | Returns |
|---|---|---|
| `GET /projects` | | `ProjectSummary[]`, newest `updated` first |
| `POST /projects` | multipart `file` (+ optional form `name`; default is the filename stem) | `Project` (default state). 413 if > 50 MB, 400 if not an image |
| `GET /projects/{id}` | | `Project`. 404 if unknown |
| `PATCH /projects/{id}` | `{name}` | `Project` |
| `DELETE /projects/{id}` | | 204 |
| `PUT /projects/{id}/state` | `ProjectState` | `Project` (persists, bumps `updated`). 400 if it references an unknown blob |
| `GET /projects/{id}/image?rot=0..3` | | PNG of the working image rotated `rot`×90° clockwise |
| `POST /projects/{id}/blobs` | raw PNG bytes (`Content-Type: image/png`) | `{hash}` (sha1 of the bytes). 400 if it is not a PNG |
| `GET /projects/{id}/blobs/{hash}` | | PNG. 404 if unknown |
| `POST /projects/{id}/render` | `ProjectState` | `RenderResult`. 409 `{"detail":"superseded"}` when a newer render for the same project arrived. 400 when a blob's size ≠ the rotated image size |
| `POST /projects/{id}/mask` | `{rotations, marks}` | `MaskResult` |
| `PUT /projects/{id}/preview` | SVG text (`image/svg+xml`) | 204. This is the dashboard thumbnail |
| `GET /projects/{id}/preview.svg` | | the stored SVG, or 404 |

## Left to the builder

The internal cache layout, the exact layout of the CSS and sidebar, the palette's exact shades (14 columns × 5: 13 hues × 5 shades plus a grey column), and the canvas pan/zoom mechanics.
