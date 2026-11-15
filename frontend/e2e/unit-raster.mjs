// Unit tests for the Cut File Maker's pure logic (src/cutfile/raster.ts and src/cutfile/layers.ts).
//
// Usage (from the repo root or frontend/):   node frontend/e2e/unit-raster.mjs
//
// Mechanism (no extra dependencies): the two dependency-free TS files are compiled with the repo's own
// `tsc` into a temp dir as ES modules, then imported here and exercised on plain {width,height,data}
// rasters. Exit code 0 = all pass.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const frontend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "cutfile-unit-"));
const tsc = path.join(frontend, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
try {
  execFileSync(
    tsc,
    [
      "--ignoreConfig",
      "--outDir", out,
      "--rootDir", path.join(frontend, "src", "cutfile"),
      "--target", "ES2022",
      "--module", "ESNext",
      "--moduleResolution", "bundler",
      "--lib", "ES2022,DOM,DOM.Iterable",
      "--strict",
      "--skipLibCheck",
      path.join(frontend, "src", "cutfile", "raster.ts"),
      path.join(frontend, "src", "cutfile", "layers.ts"),
    ],
    { stdio: "inherit" },
  );
} catch {
  console.error("FAIL tsc compile of raster.ts/layers.ts");
  process.exit(1);
}
fs.writeFileSync(path.join(out, "package.json"), '{"type":"module"}');
const R = await import(pathToFileURL(path.join(out, "raster.js")).href);
const L = await import(pathToFileURL(path.join(out, "layers.js")).href);

const failures = [];
const check = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) failures.push(msg);
};
const img = (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
const px = (im, x, y) => Array.from(im.data.slice((y * im.width + x) * 4, (y * im.width + x) * 4 + 4));
const setPx = (im, x, y, rgba) => im.data.set(rgba, (y * im.width + x) * 4);
const opaque = (im) => {
  const pts = [];
  for (let y = 0; y < im.height; y++) for (let x = 0; x < im.width; x++) if (px(im, x, y)[3] !== 0) pts.push([x, y]);
  return pts;
};

// ---- stampLine: brush size 1 at the corner clips, sets only pixels whose centre is within distance ≤ 1
{
  const im = img(10, 10);
  let threw = false;
  try {
    R.stampLine(im, 0, 0, 0, 0, 1, [255, 0, 0, 255]);
  } catch {
    threw = true;
  }
  const pts = opaque(im);
  check(!threw, "stampLine radius 1 at (0,0) does not throw");
  check(pts.length >= 1, `stampLine radius 1 at (0,0) paints something (${pts.length} px)`);
  check(pts.every(([x, y]) => Math.hypot(x + 0.5, y + 0.5) <= 1 + 1e-9), "every painted pixel centre is within distance 1");
  check(pts.every(([x, y]) => px(im, x, y).join() === "255,0,0,255"), "painted pixels have exactly the brush colour (hard edge)");
}
{
  const im = img(20, 20);
  R.stampLine(im, 10, 10, 10, 10, 1, [0, 0, 255, 255]);
  const pts = opaque(im);
  check(pts.every(([x, y]) => Math.hypot(x + 0.5 - 10, y + 0.5 - 10) <= 1), `radius-1 disc in the middle stays within distance 1 (${pts.length} px)`);
  check(pts.length === 4, `radius-1 disc centred on a pixel corner paints the 4 surrounding pixels (got ${pts.length})`);
}
{
  const im = img(30, 30);
  R.stampLine(im, -5, 15, 40, 15, 3, [10, 20, 30, 255]);
  const pts = opaque(im);
  const colours = new Set(pts.map(([x, y]) => px(im, x, y).join()));
  check(pts.length > 0 && colours.size === 1, "line crossing the whole image clips and uses one colour only");
  check(px(im, 0, 15)[3] === 255 && px(im, 29, 15)[3] === 255, "line reaches both edges");
  check(px(im, 15, 10)[3] === 0 && px(im, 15, 20)[3] === 0, "line thickness is bounded by the radius");
  // continuity: every column 0..29 has the row-15 pixel set
  let gaps = 0;
  for (let x = 0; x < 30; x++) if (px(im, x, 15)[3] !== 255) gaps++;
  check(gaps === 0, "no gaps along the stroke");
  R.stampLine(im, 0, 15, 29, 15, 5, [0, 0, 0, 0]);
  check(opaque(im).length === 0, "rgba alpha 0 erases");
  check(R.stampLine(img(5, 5), 100, 100, 120, 100, 2, [1, 1, 1, 255]) === null, "fully outside stroke returns null and does not throw");
}

// ---- floodFill: exactly the 4-connected region
{
  // 6x5 composite: a white background with a black wall; a diagonal-only neighbour must not be filled.
  const W = [255, 255, 255, 255], K = [0, 0, 0, 255];
  const comp = img(6, 5);
  const grid = [
    "..#...",
    "..#...",
    "###...",
    "...#..",
    "...#..",
  ];
  grid.forEach((row, y) => [...row].forEach((ch, x) => setPx(comp, x, y, ch === "#" ? K : W)));
  const target = img(6, 5);
  const ok = R.floodFill(target, comp, 0, 0, [255, 0, 0]);
  const filled = opaque(target).map(([x, y]) => `${x},${y}`).sort();
  const expected = ["0,0", "1,0", "0,1", "1,1"].sort();
  check(ok === true, "floodFill returns true when it fills");
  check(JSON.stringify(filled) === JSON.stringify(expected), `floodFill fills exactly the 4-connected top-left region (${filled.join(" ")})`);
  check(px(target, 0, 0).join() === "255,0,0,255", "fill writes rgb at alpha 255");
  const t2 = img(6, 5);
  R.floodFill(t2, comp, 5, 0, [0, 255, 0]);
  const n2 = opaque(t2).length;
  // right region: rows 0-2 x3-5 (9) + rows 3-4 x4-5 (4) = 13; the bottom-left 3x2 block touches it only diagonally
  check(n2 === 13, `floodFill of the right region covers 13 px, not crossing walls or diagonals (got ${n2})`);
  check(px(t2, 3, 3)[3] === 0 && px(t2, 0, 0)[3] === 0 && px(t2, 2, 3)[3] === 0, "walls, other regions and the diagonal-only neighbour untouched");
  const t3 = img(6, 5);
  check(R.floodFill(t3, comp, 0, 0, [255, 255, 255]) === false && opaque(t3).length === 0, "floodFill returns false when the seed already has the colour");
  check(R.floodFill(t3, comp, -1, 0, [1, 2, 3]) === false, "floodFill outside the image returns false");
}

// ---- compositeOver, usedColors, rotateCW
{
  const base = img(2, 1);
  setPx(base, 0, 0, [1, 2, 3, 255]);
  setPx(base, 1, 0, [4, 5, 6, 255]);
  const top = img(2, 1);
  setPx(top, 1, 0, [9, 9, 9, 255]);
  const c = R.compositeOver(base, top);
  check(px(c, 0, 0).join() === "1,2,3,255" && px(c, 1, 0).join() === "9,9,9,255", "compositeOver: opaque top overrides, transparent shows base");
  check(px(base, 1, 0).join() === "4,5,6,255", "compositeOver does not mutate its inputs");
  const u = img(3, 1);
  setPx(u, 0, 0, [255, 0, 0, 255]);
  setPx(u, 1, 0, [255, 0, 0, 255]);
  setPx(u, 2, 0, [0, 0, 255, 128]);
  check(JSON.stringify(R.usedColors(u)) === JSON.stringify([[255, 0, 0]]), "usedColors: unique RGB where alpha == 255");
  const r = img(3, 2);
  setPx(r, 0, 0, [1, 0, 0, 255]); // top-left → top-right after CW
  setPx(r, 2, 1, [2, 0, 0, 255]); // bottom-right → bottom-left
  const rr = R.rotateCW(r);
  check(rr.width === 2 && rr.height === 3, "rotateCW swaps width and height");
  check(px(rr, 1, 0)[0] === 1 && px(rr, 0, 2)[0] === 2, "rotateCW moves top-left to top-right and bottom-right to bottom-left");
  const back = R.rotateCW(R.rotateCW(R.rotateCW(rr)));
  check(Array.from(back.data).join() === Array.from(r.data).join(), "four rotations are the identity");
}

// ---- syncLayers
{
  const PINK = [241, 177, 193], WHITE = [255, 255, 255], BLACK = [0, 0, 0], RED = [229, 57, 53], BLUE = [30, 99, 233];
  const def = [
    { color: PINK, stacked: true, visible: true },
    { color: WHITE, stacked: true, visible: true },
    { color: BLACK, stacked: true, visible: true },
  ];
  const cols = (ls) => ls.map((l) => l.color.join(",")).join(" | ");
  const same = L.syncLayers(def, PINK, PINK, []);
  check(cols(same) === cols(def), "syncLayers with no touchups keeps the default layers");
  const withRed = L.syncLayers(def, PINK, PINK, [RED]);
  check(withRed.length === 4 && withRed[3].color.join() === RED.join(), "syncLayers adds a new touchup colour on top");
  check(withRed[3].stacked === true && withRed[3].visible === true, "new layer is stacked and visible");
  const inlayRed = withRed.map((l, i) => (i === 3 ? { ...l, stacked: false } : l));
  const kept = L.syncLayers(inlayRed, PINK, PINK, [RED, BLUE]);
  check(kept[3].stacked === false && kept[4].color.join() === BLUE.join(), "existing layer settings are kept; further colours append");
  const removed = L.syncLayers(withRed, PINK, PINK, []);
  check(cols(removed) === cols(def), "syncLayers removes the red layer when red is no longer used");
  const reordered = [def[1], def[0], def[2]];
  check(cols(L.syncLayers(reordered, PINK, PINK, [])) === cols(reordered), "syncLayers keeps the user's order");
  check(cols(L.syncLayers([], PINK, PINK, [])) === cols(def), "syncLayers rebuilds pink/white/black bottom→top from nothing");

  // background swap: replaces the colour in place
  const swapped = L.syncLayers(withRed, BLUE, PINK, [RED]);
  check(cols(swapped) === [BLUE, WHITE, BLACK, RED].map((c) => c.join()).join(" | "), "background swap replaces the colour in place");
  // background swap onto an existing layer colour merges
  const merged = L.syncLayers(withRed, RED, PINK, [RED]);
  check(cols(merged) === [WHITE, BLACK, RED].map((c) => c.join()).join(" | "), "background swap onto an existing layer colour merges");
  // swapping away from a background that is also white keeps white and adds bg at the bottom
  const fromWhite = L.syncLayers([def[1], def[2]], BLUE, WHITE, []);
  check(cols(fromWhite) === [BLUE, WHITE, BLACK].map((c) => c.join()).join(" | "), "swapping away from a white background keeps the white layer");
  check(withRed[0] !== swapped[0] && def[0].color.join() === PINK.join(), "syncLayers does not mutate its input");
}

// ---- buildSvg
{
  const result = {
    width: 400,
    height: 300,
    layers: [
      { color: [241, 177, 193], stacked: true, visible: true, d: "M0 0 L400 0 L400 300 Z" },
      { color: [255, 255, 255], stacked: true, visible: false, d: "M1 1 L2 2 Z" },
      { color: [0, 0, 0], stacked: true, visible: true, d: "M10 10 L20 10 L20 20 Z" },
      { color: [229, 57, 53], stacked: false, visible: true, d: "" },
    ],
    raster_png: "",
    mask_outline_d: "",
    timing_ms: {},
  };
  const svg = L.buildSvg(result, 'Cat & "Dog"');
  check(svg.includes('width="400" height="300"') && svg.includes('viewBox="0 0 400 300"'), "buildSvg: px size and viewBox");
  check(svg.includes("<title>Cat &amp; &quot;Dog&quot;</title>"), "buildSvg: escaped title");
  const paths = svg.match(/<path /g) ?? [];
  check(paths.length === 2 && L.exportedLayerCount(result) === 2, "buildSvg: one path per visible non-empty layer");
  check(svg.indexOf("rgb(241,177,193)") < svg.indexOf("rgb(0,0,0)"), "buildSvg: bottom → top order");
  check(/fill-rule="evenodd"/.test(svg) && /stroke="none"/.test(svg), "buildSvg: evenodd fill, no stroke");
  const mm = L.buildSvg(result, "x", 200);
  check(mm.includes('width="200mm" height="150mm"'), "buildSvg: physical units with Width (mm)");
}

fs.rmSync(out, { recursive: true, force: true });
console.log(failures.length ? `\n${failures.length} FAILURE(S)` : "\nALL CHECKS PASSED");
process.exit(failures.length ? 1 : 0);
