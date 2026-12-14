// End-to-end smoke test against a running server (./run.sh).
// Usage: node e2e/smoke.mjs <image> [outDir] [baseUrl]
// Uses the locally installed Google Chrome (channel "chrome") — no browser download needed.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const [image, outDir = "e2e-out", base = "http://127.0.0.1:8000"] = process.argv.slice(2);
if (!image) {
  console.error("usage: node e2e/smoke.mjs <image> [outDir] [baseUrl]");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const failures = [];
const check = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) failures.push(msg);
};

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

const processResponse = () => {
  const p = page.waitForResponse((r) => r.url().endsWith("/api/process") && r.ok(), { timeout: 20000 });
  p.catch(() => {}); // a check that fails before awaiting it reports its own error
  return p;
};
const shot = (name) => page.screenshot({ path: path.join(outDir, `${name}.png`) });

await page.goto(base);
await shot("00-empty");

let resp = processResponse();
await page.setInputFiles("input[type=file]", image);
let result = await (await resp).json();
// every image is saved as a stencil: the URL names it
const photoId = /#\/stencil\/p\/([0-9a-f]{32})$/.exec(page.url())?.[1];
await page.waitForTimeout(300);
check(result.layers.length === 4, `default process returns 4 layers (got ${result.layers.length})`);
check(result.layers.every((l) => typeof l.paint_d === "string"), "every layer has paint_d");
check(result.layers.slice(0, -1).every((l) => l.islands_found === l.islands_bridged), "all islands bridged in non-final layers");
console.log("     timing_ms:", JSON.stringify(result.timing_ms));
await shot("01-composite");

// Layer tabs
const tabs = page.getByRole("tab");
const tabCount = await tabs.count();
check(tabCount === 7, `tabs: composite + 4 layers + compare + original (got ${tabCount})`);
await tabs.nth(2).click();
await page.waitForTimeout(200);
await shot("02-layer2");
await tabs.nth(4).click();
await page.waitForTimeout(200);
await shot("03-layer4");
await tabs.last().click();
await page.waitForTimeout(500);
await shot("04-original");
await tabs.first().click();

// Compare: the stencil over the original, clipped at a divider fixed to the viewport
try {
  await page.getByRole("tab", { name: "Compare", exact: true }).click();
  await page.waitForTimeout(300);
  const top = page.locator(".compare-stack svg.compare-top");
  check((await top.locator("path").count()) >= result.layers.length, "compare shows the stencil composite on top");
  const loaded = await page.locator(".compare-stack svg[data-view=original] image").evaluate(
    (img) => new Promise((res) => {
      const probe = new Image();
      probe.onload = () => res(probe.naturalWidth > 0);
      probe.onerror = () => res(false);
      probe.src = img.getAttribute("href");
    }),
  );
  check(loaded, "compare shows the original photo underneath");
  const divider = page.getByRole("slider", { name: "Stencil / original divider" });
  const vp = await page.locator(".viewport").boundingBox();
  const visibleRight = () =>
    top.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const m = /inset\(0(?:px)? ([\d.]+)%/.exec(el.style.clipPath);
      return r.left + r.width * (1 - +m[1] / 100);
    });
  check(Math.abs((await visibleRight()) - (vp.x + vp.width / 2)) < 2, "stencil ends at the divider");
  const knob = await page.locator(".compare-split-knob").boundingBox();
  await page.mouse.move(knob.x + knob.width / 2, knob.y + knob.height / 2);
  await page.mouse.down();
  await page.mouse.move(vp.x + vp.width * 0.3, knob.y + knob.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(100);
  check(Math.abs(+(await divider.getAttribute("aria-valuenow")) - 30) <= 1, "dragging moves the divider");
  check(Math.abs((await visibleRight()) - (vp.x + vp.width * 0.3)) < 2, "stencil follows the divider");
  await shot("04b-compare");
  await divider.focus();
  await page.keyboard.press("End");
  check((await divider.getAttribute("aria-valuenow")) === "100", "End shows all stencil");
  await tabs.first().click();
} catch (e) {
  check(false, `compare: ${e.message.split("\n")[0]}`);
}

// Photo adjustments: turn, crop, tones, mirror, reset
try {
  const h0 = result.image_h_mm;
  const w0 = result.image_w_mm;
  let r = processResponse();
  await page.getByRole("button", { name: "Rotate right", exact: true }).click();
  let json = await (await r).json();
  check(Math.abs(json.image_h_mm - (w0 * w0) / h0) < 2, `rotate right turns the sheet (${h0.toFixed(0)} → ${json.image_h_mm.toFixed(0)} mm high)`);
  r = processResponse();
  await page.getByRole("button", { name: "Rotate left", exact: true }).click();
  json = await (await r).json();
  check(Math.abs(json.image_h_mm - h0) < 0.5, "rotate left turns it back");

  await page.getByRole("button", { name: "Crop…", exact: true }).click();
  const editor = page.locator("svg.crop-editor");
  await editor.waitFor();
  check((await page.getByRole("tab", { name: "Original", exact: true }).getAttribute("aria-selected")) === "true",
    "Crop… opens the Original tab");
  const box = await editor.locator("image").boundingBox();
  const corner = await editor.locator("[data-handle='4']").boundingBox();
  r = processResponse();
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 8 });
  await page.mouse.up();
  json = await (await r).json();
  const crop = (await editor.getAttribute("data-crop")).split(" ").map(Number);
  check(Math.abs(crop[2] - 0.6) < 0.02 && Math.abs(crop[3] - 0.5) < 0.02, `dragging the corner crops (${crop.join(", ")})`);
  const want = (w0 * 0.5 * h0) / (0.6 * w0);
  check(Math.abs(json.image_h_mm - want) < 2, `cropped sheet keeps the width, height follows (${json.image_h_mm.toFixed(0)} mm, want ${want.toFixed(0)})`);
  await shot("04c-crop-editor");
  // drag inside the frame moves it
  r = processResponse();
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.25);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await r;
  const moved = (await editor.getAttribute("data-crop")).split(" ").map(Number);
  check(Math.abs(moved[0] - 0.2) < 0.02 && Math.abs(moved[2] - crop[2]) < 0.001, `dragging inside moves the frame (x ${moved[0]})`);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  const img = page.locator("img.original");
  await img.waitFor();
  check((await img.getAttribute("src")).includes("adjust="), "Original tab shows the adjusted photo");
  check(await img.evaluate((el) => el.complete && el.naturalWidth > 0 || new Promise((res) => { el.onload = () => res(el.naturalWidth > 0); el.onerror = () => res(false); })),
    "adjusted photo loads");
  const ratio = await img.evaluate((el) => el.naturalWidth / el.naturalHeight);
  check(Math.abs(ratio - json.image_w_mm / json.image_h_mm) < 0.03, `photo aspect matches the sheet (${ratio.toFixed(3)})`);

  r = processResponse();
  await page.getByRole("slider", { name: "Contrast", exact: true }).fill("60");
  json = await (await r).json();
  check(json.layers.length > 0, "contrast reprocesses");
  r = processResponse();
  await page.getByRole("button", { name: "Mirror", exact: true }).click();
  await r;
  check((await page.getByRole("button", { name: "Mirror", exact: true }).getAttribute("aria-pressed")) === "true", "Mirror is on");
  await page.getByRole("tab", { name: "Composite", exact: true }).click();
  await page.waitForTimeout(300);
  await shot("04d-adjusted-composite");
  r = processResponse();
  await page.getByRole("button", { name: "Reset photo", exact: true }).click();
  json = await (await r).json();
  check(Math.abs(json.image_h_mm - h0) < 0.5, "Reset photo restores the sheet");
  result = json;
} catch (e) {
  check(false, `photo adjustments: ${e.message.split("\n")[0]}`);
}

// Background removal: keep / remove strokes on the Original tab, undo / redo, fill, clear
try {
  const plainLayer1 = result.layers[0].cut_area_mm2;
  await page.getByRole("button", { name: "Mark background…", exact: true }).click();
  const editor = page.locator("svg.mark-editor");
  await editor.waitFor();
  const box = await editor.locator("image").boundingBox();
  const stroke = async (pts) => {
    const r = processResponse();
    await page.mouse.move(box.x + box.width * pts[0][0], box.y + box.height * pts[0][1]);
    await page.mouse.down();
    for (const [u, v] of pts.slice(1)) await page.mouse.move(box.x + box.width * u, box.y + box.height * v, { steps: 6 });
    await page.mouse.up();
    return (await r).json();
  };
  let json = await stroke([[0.35, 0.5], [0.65, 0.5]]);
  check(json.background_status === "need_both", "a keep stroke alone removes nothing yet");
  check((await page.locator(".bg-status").getAttribute("data-status")) === "need_both", "status asks for the other kind");
  await page.getByRole("radio", { name: "Remove", exact: true }).click();
  json = await stroke([[0.03, 0.05], [0.97, 0.05], [0.97, 0.2]]);
  check(json.background_status === "removed" && json.background_pct > 3, `background removed (${json.background_pct} %)`);
  check(json.layers[0].cut_area_mm2 < plainLayer1 * 0.99, "layer 1 no longer paints the removed area");
  await page.waitForTimeout(300);
  check((await editor.locator(".bg-removed").count()) === 1, "the removed area is tinted");
  check((await editor.locator("path[data-kind]").count()) === 2, "both strokes are shown");
  await shot("04e-background-marks");
  let r = processResponse();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  json = await (await r).json();
  check(json.background_status === "need_both", "Undo takes the remove stroke back");
  r = processResponse();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+Shift+z");
  json = await (await r).json();
  check(json.background_status === "removed", "Redo (keyboard) puts it back");
  const removedLayer1 = json.layers[0].cut_area_mm2;
  // the shortcut belongs to the app on screen: undo in another app leaves the marks alone
  await page.getByRole("link", { name: "Cut File Maker", exact: true }).click();
  await page.waitForTimeout(300);
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  await page.getByRole("link", { name: "Stencil Creator", exact: true }).click();
  await page.waitForTimeout(400);
  check((await editor.locator("path[data-kind]").count()) === 2, "undo in another app does not touch the stencil marks");
  r = processResponse();
  await page.getByRole("radio", { name: "Layer 1 colour", exact: true }).click();
  json = await (await r).json();
  check(json.layers[0].cut_area_mm2 > removedLayer1 * 1.02, "Layer 1 colour paints the background with layer 1");
  await page.getByRole("tab", { name: "Composite", exact: true }).click();
  await page.waitForTimeout(300);
  await shot("04f-background-composite");
  r = processResponse();
  await page.getByRole("radio", { name: "Unpainted", exact: true }).click();
  await r;
  r = processResponse();
  await page.getByRole("button", { name: "Clear marks", exact: true }).click();
  json = await (await r).json();
  check(json.background_status === "off" && Math.abs(json.layers[0].cut_area_mm2 - plainLayer1) < 1, "Clear marks restores the picture");
  result = json;
} catch (e) {
  check(false, `background: ${e.message.split("\n")[0]}`);
}

// Hand edits on a layer tab: card / cut strokes, flip, undo / redo, clear, cleared with the layers
try {
  const area0 = result.layers[1].cut_area_mm2;
  const paint0 = result.layers[1].paint_d;
  await page.getByRole("tab", { name: "Layer 2", exact: true }).click();
  await page.getByRole("button", { name: "Edit layer 2", exact: true }).click();
  const pad = page.locator("rect.stroke-pad");
  await pad.waitFor();
  const box = await pad.boundingBox();
  const drag = async (pts) => {
    const r = processResponse();
    await page.mouse.move(box.x + box.width * pts[0][0], box.y + box.height * pts[0][1]);
    await page.mouse.down();
    for (const [u, v] of pts.slice(1)) await page.mouse.move(box.x + box.width * u, box.y + box.height * v, { steps: 6 });
    await page.mouse.up();
    return (await r).json();
  };
  const tool = (name) => page.getByRole("radio", { name, exact: true }).click();
  await tool("Card");
  let json = await drag([[0.1, 0.5], [0.9, 0.5]]);
  // (the cut area may even grow: a long card strip can stand in for several automatic bridges)
  check(json.layers[1].paint_d !== paint0, "a card stroke changes the layer");
  const paint1 = json.layers[1].paint_d;
  check((await page.locator(".layers li").nth(1).locator(".badge.edited").innerText()) === "1 edit", "layer list counts the edit");
  await tool("Cut");
  json = await drag([[0.3, 0.2], [0.7, 0.2]]);
  check(json.layers[1].paint_d !== paint1, "a cut stroke changes it again");
  check(json.layers.every((l, i) => i === 1 || l.paint_d === result.layers[i].paint_d), "other layers are untouched");
  await tool("Flip");
  let r = processResponse();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.8);
  await r;
  check((await page.locator(".layers li").nth(1).locator(".badge.edited").innerText()) === "3 edits", "a flip is an edit too");
  check((await page.locator("svg.sheet [data-kind]").count()) === 3, "the edits are drawn on the layer");
  await shot("04g-layer-edits");
  r = processResponse();
  await page.getByRole("button", { name: "Undo", exact: true }).first().click();
  await r;
  check((await page.locator(".layers li").nth(1).locator(".badge.edited").innerText()) === "2 edits", "Undo removes the last edit");
  r = processResponse();
  await page.getByRole("button", { name: "Redo", exact: true }).first().click();
  await r;
  r = processResponse();
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  json = await (await r).json();
  check(json.layers[1].paint_d === paint0 && Math.abs(json.layers[1].cut_area_mm2 - area0) < 0.01 &&
    (await page.locator(".badge.edited").count()) === 0,
    "Clear removes the layer's edits");
  await tool("Card");
  await drag([[0.2, 0.4], [0.4, 0.4]]);
  r = processResponse();
  await page.getByRole("slider", { name: "Layers", exact: true }).fill("5");
  await r;
  check((await page.locator(".banner.info").innerText()).includes("Hand edits were cleared"), "changing the layer count clears edits, with a notice");
  check((await page.locator(".badge.edited").count()) === 0, "no edits left");
  r = processResponse();
  await page.getByRole("slider", { name: "Layers", exact: true }).fill("4");
  result = await (await r).json();
  await page.locator(".banner.info button").click();
  await page.getByRole("tab", { name: "Composite", exact: true }).click();
} catch (e) {
  check(false, `hand edits: ${e.message.split("\n")[0]}`);
}

// Sliders: each change must trigger a new process call and return 200
async function setSlider(label, value) {
  const r = processResponse();
  await page.getByRole("slider", { name: label, exact: true }).fill(String(value));
  const t0 = Date.now();
  const json = await (await r).json();
  return { json, ms: Date.now() - t0 };
}
for (const [label, value] of [
  ["Min cut width", 3],
  ["Speck size", 20],
  ["Smooth edges", 1.5],
  ["Bridge width", 4],
  ["Min wall width", 3],
  ["Pre-blur", 1.5],
  ["Curve smoothness", 1.2],
  ["Bridge hiding", 3],
]) {
  try {
    const { json, ms } = await setSlider(label, value);
    check(json.layers.length > 0, `slider "${label}" → ${value} reprocessed (${ms} ms incl. debounce)`);
  } catch (e) {
    check(false, `slider "${label}": ${e.message.split("\n")[0]}`);
  }
}
await page.waitForTimeout(300);
await shot("05-after-sliders");

// Layer count + graphic mode
try {
  const { json } = await setSlider("Layers", 6);
  check(json.layers.length === 6, `Layers slider → 6 layers (got ${json.layers.length})`);
} catch (e) {
  check(false, `Layers slider: ${e.message.split("\n")[0]}`);
}
resp = processResponse();
await page.getByRole("radio", { name: "Graphic", exact: true }).click();
result = await (await resp).json();
check(result.tone_cuts.length === 0, "graphic mode processes (no tone cuts)");
await page.waitForTimeout(300);
await shot("06-graphic-6");

// Toggling a layer reprocesses (bridge visibility depends on enabled layers)
try {
  const r = processResponse();
  await page.locator(".layers li input[type=checkbox]").last().click();
  const json = await (await r).json();
  check(json.layers.length > 0, "disabling the darkest layer triggers reprocess");
  const r2 = processResponse();
  await page.locator(".layers li input[type=checkbox]").last().click();
  await r2;
} catch (e) {
  check(false, `layer toggle reprocess: ${e.message.split("\n")[0]}`);
}

// Invert a layer: reprocesses, layer reports inverted, export filename marks it
try {
  const r = processResponse();
  await page.getByRole("button", { name: "Invert layer 2", exact: true }).click();
  const json = await (await r).json();
  check(json.layers[1].inverted === true, "Invert layer 2 → layer 2 inverted");
  check(json.layers[1].islands_found === json.layers[1].islands_bridged, "inverted layer: all islands bridged");
  await page.waitForTimeout(300);
  await shot("07-inverted-composite");
  await page.getByRole("tab").nth(2).click();
  await page.waitForTimeout(200);
  await shot("08-inverted-layer2");
  await page.getByRole("tab").first().click();
  const r2 = processResponse();
  await page.getByRole("button", { name: "Invert layer 2", exact: true }).click();
  check((await (await r2).json()).layers[1].inverted === false, "Invert toggles back off");
} catch (e) {
  check(false, `invert: ${e.message.split("\n")[0]}`);
}

// Rapid slider drags: no error banner, final state settles
const speck = page.getByRole("slider", { name: "Speck size", exact: true });
for (const v of [5, 10, 15, 25, 30, 35, 40]) {
  await speck.fill(String(v));
  await page.waitForTimeout(120 + Math.random() * 300);
}
await processResponse().catch(() => {});
await page.waitForTimeout(800);
const banner = await page.locator(".error, .banner, [role=alert]").count();
check(banner === 0, `no error banner after rapid slider drags (found ${banner})`);

// Touch-up sheets: the composite fills visible bridges, each such layer offers a download
let touchupLayers = 0;
try {
  const json = result;
  const r0 = processResponse();
  await page.getByRole("slider", { name: "Speck size", exact: true }).fill("12");
  result = await (await r0).json();
  const withTouchup = result.layers.filter((l) => l.enabled && l.touchup_d);
  touchupLayers = withTouchup.length;
  check(result.layers.every((l) => (l.visible_bridge_mm2 > 0) === !!l.touchup_d),
    "a layer has a touch-up sheet exactly when its bridges show");
  check(touchupLayers > 0, `some layers need touch-up sheets (${touchupLayers})`);
  await page.waitForTimeout(300);
  check((await page.locator("path[data-touchup]").count()) === touchupLayers, "composite shows the touch-up fills");
  const li = withTouchup[0].index;
  await page.getByRole("tab").nth(li + 1).click();
  await page.waitForTimeout(200);
  check((await page.locator(".touchup-outline").count()) === 1, `layer ${li + 1} view outlines its touch-up holes`);
  await shot("09-touchup-layer");
  await page.getByRole("tab").first().click();
  const dlt = page.waitForEvent("download", { timeout: 30000 });
  await page.getByRole("button", { name: `Download layer ${li + 1} touch-up sheet`, exact: true }).click();
  const t = await dlt;
  check(/^layer-\d+-[0-9a-f]+-touchup\.svg$/.test(t.suggestedFilename()), `touch-up SVG download (${t.suggestedFilename()})`);
  const r1 = processResponse();
  await page.getByLabel("Touch-up sheets for visible bridges").uncheck();
  const off = await (await r1).json();
  await page.waitForTimeout(300);
  check((await page.locator("path[data-touchup]").count()) === 0, "touch-up off: composite shows the bridge gaps");
  check(off.warnings.every((w) => !w.includes("touch-up")), "touch-up off: warnings don't mention it");
} catch (e) {
  check(false, `touch-up: ${e.message.split("\n")[0]}`);
}

// Print PDF: page grid on the preview, page count, download matches the summary
try {
  const r = processResponse();
  await page.getByRole("slider", { name: "Width", exact: true }).fill("600");
  const json = await (await r).json();
  await page.waitForTimeout(300);
  await page.getByLabel("Paper").selectOption("letter");
  await page.getByRole("radio", { name: "Portrait", exact: true }).click();
  await page.getByLabel("Show pages on the preview").check();
  const grid = page.locator(".page-grid");
  await grid.waitFor();
  const perSheet = +(await grid.getAttribute("data-pages"));
  check((await grid.locator("rect").count()) === perSheet, `preview shows one rectangle per page (${perSheet})`);
  check(perSheet > 1, "a 600 mm sheet is split across Letter pages");
  const enabledLayers = json.layers.filter((l) => l.enabled).length;
  const totalOff = +(await page.locator(".print-summary").getAttribute("data-pages"));
  check(totalOff === 1 + enabledLayers * perSheet, `summary counts cover + ${enabledLayers} × ${perSheet} pages (${totalOff})`);
  // touch-up sheets back on: they add only the pages that hold holes
  const r2 = processResponse();
  await page.getByLabel("Touch-up sheets for visible bridges").check();
  await r2;
  await page.waitForTimeout(300);
  const total = +(await page.locator(".print-summary").getAttribute("data-pages"));
  check(total > totalOff && total <= totalOff + touchupLayers * perSheet,
    `touch-up sheets add pages with holes only (${total - totalOff} of up to ${touchupLayers * perSheet})`);
  await shot("09-print-pages");
  const dlp = page.waitForEvent("download", { timeout: 60000 });
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  const pdf = await dlp;
  check(pdf.suggestedFilename() === "stencils-letter.pdf", `PDF filename (${pdf.suggestedFilename()})`);
  const pdfPath = path.join(outDir, pdf.suggestedFilename());
  await pdf.saveAs(pdfPath);
  const body = fs.readFileSync(pdfPath).toString("latin1");
  const pagesInPdf = (body.match(/\/Type \/Page\b(?!s)/g) ?? []).length;
  check(body.startsWith("%PDF-") && pagesInPdf === total, `PDF has the pages the panel promised (${pagesInPdf})`);
  await page.getByLabel("Show pages on the preview").uncheck();
  check((await page.locator(".page-grid").count()) === 0, "page grid hides again");
} catch (e) {
  check(false, `print PDF: ${e.message.split("\n")[0]}`);
}

// Export zip
const dl = page.waitForEvent("download", { timeout: 30000 });
await page.getByRole("button", { name: /Download all/ }).click();
const download = await dl;
const zipPath = path.join(outDir, download.suggestedFilename());
await download.saveAs(zipPath);
check(fs.statSync(zipPath).size > 1000, `zip downloaded: ${download.suggestedFilename()} (${fs.statSync(zipPath).size} bytes)`);
const zipNames = new Set(fs.readFileSync(zipPath).toString("latin1").match(/layer-\d+-[0-9a-f]+(?:-inv)?(?:-touchup)?\.svg/g) ?? []);
const touchNames = [...zipNames].filter((n) => n.endsWith("-touchup.svg"));
check(touchNames.length > 0, `zip includes touch-up sheets (${touchNames.join(", ")})`);

// More formats: combined SVG, DXF per layer, PNG zip at a DPI
try {
  const save = async (click) => {
    const d = page.waitForEvent("download", { timeout: 60000 });
    await click();
    const f = await d;
    const p = path.join(outDir, f.suggestedFilename());
    await f.saveAs(p);
    return { name: f.suggestedFilename(), body: fs.readFileSync(p) };
  };
  const enabledNow = result.layers.filter((l) => l.enabled).length;
  await page.getByLabel("Format").selectOption("combined_svg");
  check((await page.getByRole("button", { name: "Download combined SVG", exact: true }).count()) === 1, "combined SVG button");
  let f = await save(() => page.getByRole("button", { name: "Download combined SVG", exact: true }).click());
  const groups = (f.body.toString().match(/inkscape:groupmode="layer"/g) ?? []).length;
  check(f.name === "stencils-combined.svg" && groups >= enabledNow, `combined SVG has a group per sheet (${groups})`);
  await page.getByLabel("Format").selectOption("dxf");
  f = await save(() => page.getByRole("button", { name: "Download layer 2 as DXF", exact: true }).click());
  check(/^layer-2-[0-9a-f]+(-inv)?\.dxf$/.test(f.name) && f.body.toString().startsWith("0\r\nSECTION"), `layer DXF (${f.name})`);
  await page.getByLabel("Format").selectOption("png");
  await page.getByLabel("PNG resolution").selectOption("150");
  f = await save(() => page.getByRole("button", { name: "Download all PNG (zip)", exact: true }).click());
  const pngs = (f.body.toString("latin1").match(/layer-\d+-[0-9a-f]+(?:-inv)?(?:-touchup)?-150dpi\.png/g) ?? []);
  check(f.name === "stencils-png-150dpi.zip" && new Set(pngs).size >= enabledNow, `PNG zip at 150 dpi (${new Set(pngs).size} files)`);
  await shot("10-export-formats");
  await page.getByLabel("Format").selectOption("svg");
} catch (e) {
  check(false, `export formats: ${e.message.split("\n")[0]}`);
}

// Presets: apply settings, highlight while they match, keep size
try {
  const preset = (name) => page.getByRole("button", { name, exact: true });
  let r = processResponse();
  await preset("Single sheet").click();
  let json = await (await r).json();
  check(json.layers.length === 2 && json.tone_cuts.length === 1, "Single sheet: two tones in photo mode");
  check(!json.layers[0].enabled && json.layers[1].enabled, "Single sheet: the light base layer is off");
  check((await page.getByRole("slider", { name: "Width", exact: true }).inputValue()) === "600", "presets keep the width");
  await page.waitForTimeout(300);
  check((await preset("Single sheet").getAttribute("aria-pressed")) === "true", "Single sheet is highlighted");
  check((await page.locator(".layers li .swatch input").nth(1).inputValue()) === "#111111", "Single sheet: dark layer is black");
  await shot("11-preset-single");
  r = processResponse();
  await page.getByRole("slider", { name: "Speck size", exact: true }).fill("9");
  await r;
  check((await preset("Single sheet").getAttribute("aria-pressed")) === "false", "changing a setting clears the highlight");
  r = processResponse();
  await preset("Logo / graphic").click();
  json = await (await r).json();
  check(json.layers.length === 3 && json.tone_cuts.length === 0 && json.layers.every((l) => l.enabled),
    "Logo / graphic: three colours, graphic mode, all layers on");
  check((await preset("Logo / graphic").getAttribute("aria-pressed")) === "true", "Logo / graphic is highlighted");
  r = processResponse();
  await preset("Portrait").click();
  json = await (await r).json();
  check(json.layers.length === 3 && json.tone_cuts.length === 2, "Portrait: three tones");
} catch (e) {
  check(false, `presets: ${e.message.split("\n")[0]}`);
}

// Text stencil: drawn in the browser, one black-and-white sheet, letter centres bridged
try {
  await page.getByRole("button", { name: "Text…", exact: true }).click();
  await page.getByLabel("Stencil text").fill("ROAD");
  await page.getByLabel("Font").selectOption("black");
  const r = processResponse();
  await page.getByRole("button", { name: "Create text stencil", exact: true }).click();
  const json = await (await r).json();
  check(json.layers.length === 2 && !json.layers[0].enabled && json.layers[1].enabled, "text: one sheet (base layer off)");
  check(json.tone_cuts.length === 1 && Math.abs(json.tone_cuts[0] - 0.5) < 1e-6, "text: threshold at mid-grey");
  const l = json.layers[1];
  check(l.islands_found >= 4 && l.islands_bridged === l.islands_found, `text: the centres of R, O, A, D are bridged (${l.islands_bridged}/${l.islands_found})`);
  check((await page.getByLabel("Stencil name").inputValue()) === "ROAD", "text: named after the text");
  await page.waitForTimeout(300);
  await shot("12-text");
} catch (e) {
  check(false, `text: ${e.message.split("\n")[0]}`);
}

// Saved stencils: every image saves as you work; reload, rename, My stencils, Back, delete
try {
  const ID = /#\/stencil\/p\/([0-9a-f]{32})$/;
  const saveDone = () => page.waitForResponse((r) => /\/api\/projects\/[0-9a-f]{32}\/state$/.test(r.url()) && r.request().method() === "PUT", { timeout: 10000 });
  const statusIs = (want) => page.waitForFunction((w) => document.querySelector(".save-status")?.dataset.status === w, want, { timeout: 10000 });
  check(ID.test(page.url()), `the URL names the open stencil (${page.url().split("#")[1]})`);
  const textId = ID.exec(page.url())?.[1];
  await statusIs("saved");
  check((await page.locator(".save-status").innerText()).includes("Saved"), "the text stencil shows Saved");

  // a change saves on its own, and so does the stencil's picture for the list
  let saved = saveDone();
  const thumbPut = page.waitForResponse((r) => r.url().endsWith(`/api/projects/${textId}/thumb`) && r.request().method() === "PUT", { timeout: 15000 });
  await setSlider("Width", 400);
  check((await saved).ok(), "changing the width saves the stencil");
  check((await thumbPut).status() === 204, "the stencil's picture is saved for My stencils");
  await statusIs("saved");

  // a hand edit, then a new name
  await page.getByRole("tab", { name: "Layer 2", exact: true }).click();
  await page.getByRole("button", { name: "Edit layer 2", exact: true }).click();
  const box = await page.locator("rect.stroke-pad").boundingBox();
  let r = processResponse();
  saved = saveDone();
  await page.getByRole("radio", { name: "Card", exact: true }).click();
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await r;
  await saved;
  await page.getByRole("button", { name: "Done editing", exact: true }).click();
  const renamed = page.waitForResponse((x) => x.url().endsWith(`/api/projects/${textId}`) && x.request().method() === "PATCH", { timeout: 10000 });
  await page.getByLabel("Stencil name").fill("Road sign");
  await page.getByLabel("Stencil name").press("Enter");
  check((await renamed).ok(), "renaming saves the name");

  // reload: the same stencil, as it was, without saving it again
  let puts = 0;
  const countPuts = (x) => x.method() === "PUT" && x.url().endsWith("/state") && puts++;
  page.on("request", countPuts);
  r = processResponse();
  await page.reload();
  let json = await (await r).json();
  check(page.url().endsWith(`/stencil/p/${textId}`), "reload keeps the stencil's URL");
  check(json.layers.length === 2 && !json.layers[0].enabled && json.layers[1].enabled, "reload: the same two layers, base off");
  check((await page.getByRole("slider", { name: "Width", exact: true }).inputValue()) === "400", "reload: the width as saved");
  check((await page.getByLabel("Stencil name").inputValue()) === "Road sign", "reload: the new name");
  check((await page.locator(".layers li").nth(1).locator(".badge.edited").innerText()) === "1 edit", "reload: the hand edit is back");
  await statusIs("saved");
  await page.waitForTimeout(1500);
  check(puts === 0, `reopening does not save again (${puts} saves)`);
  page.off("request", countPuts);

  // My stencils: both images, newest first, with their pictures
  const stem = path.parse(image).name;
  await page.getByRole("button", { name: "My stencils…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "My stencils" });
  await dialog.locator("li").first().waitFor();
  const names = await dialog.locator(".project-name").allInnerTexts();
  check(names[0] === "Road sign", `My stencils lists the newest first (${names.slice(0, 3).join(", ")})`);
  const photoItem = dialog.locator(`li[data-project="${photoId}"]`);
  check((await photoItem.locator(".project-name").innerText()) === stem, `and the photo, ${stem}`);
  check((await dialog.locator("li.current .badge").innerText()) === "Open now", "the open stencil is marked");
  const sizes = await dialog.locator("img").evaluateAll((imgs) => Promise.all(imgs.map((img) =>
    img.complete ? img.naturalWidth : new Promise((res) => { img.onload = () => res(img.naturalWidth); img.onerror = () => res(0); }))));
  check(sizes.every((w) => w > 0), "every stencil has a picture");
  check(sizes[0] === 480, `the open stencil's picture is the stencil, not the photo (${sizes[0]} px wide)`);
  await shot("13-my-stencils");

  // open the photo: its own settings come back
  r = processResponse();
  await photoItem.getByRole("button", { name: `Open ${stem}`, exact: true }).click();
  json = await (await r).json();
  check(!(await dialog.isVisible()), "opening a stencil closes the list");
  check((await page.getByLabel("Stencil name").inputValue()) === stem, `opens ${stem}`);
  check(json.layers.length === 3 && json.tone_cuts.length === 2, "it comes back as it was left (Portrait, three tones)");
  check((await page.getByRole("slider", { name: "Width", exact: true }).inputValue()) === "600", "with its own width");
  check(ID.exec(page.url())?.[1] === photoId, "the URL follows");

  // Back: the text stencil again
  r = processResponse();
  await page.goBack();
  json = await (await r).json();
  check((await page.getByLabel("Stencil name").inputValue()) === "Road sign" && json.layers.length === 2, "Back returns to the previous stencil");

  // delete the open stencil: the editor empties
  await page.getByRole("button", { name: "My stencils…", exact: true }).click();
  await dialog.locator("li").first().waitFor();
  const textItem = dialog.locator(`li[data-project="${textId}"]`);
  await textItem.getByRole("button", { name: "Delete Road sign", exact: true }).click();
  const deleted = page.waitForResponse((x) => x.url().endsWith(`/api/projects/${textId}`) && x.request().method() === "DELETE");
  await textItem.getByRole("button", { name: "Delete", exact: true }).click();
  check((await deleted).status() === 204, "Delete removes it on the server");
  await page.waitForFunction(() => !document.querySelector(".projects-list li.current"));
  check(!(await textItem.count()) && (await photoItem.count()) === 1, "the list drops it");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  check(await page.getByText("Drop an image here").isVisible(), "the editor is empty again");
  check(page.url().endsWith("#/stencil"), "and the URL is the plain app's");
  check((await page.request.get(`${base}/api/projects/${textId}`)).status() === 404, "the deleted stencil is gone");

  // the empty editor offers the saved ones
  r = processResponse();
  await page.getByRole("button", { name: "My stencils", exact: true }).click();
  await photoItem.getByRole("button", { name: `Open ${stem}`, exact: true }).click();
  json = await (await r).json();
  check(json.layers.length === 3, "the empty editor's My stencils link opens one");
} catch (e) {
  check(false, `saved stencils: ${e.message.split("\n")[0]}`);
}

check(errors.length === 0, `no page errors${errors.length ? ": " + errors.join(" | ") : ""}`);
await browser.close();
console.log(failures.length ? `\n${failures.length} FAILURE(S)` : "\nALL CHECKS PASSED");
process.exit(failures.length ? 1 : 0);
