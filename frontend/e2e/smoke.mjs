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

const processResponse = () => page.waitForResponse((r) => r.url().endsWith("/api/process") && r.ok(), { timeout: 20000 });
const shot = (name) => page.screenshot({ path: path.join(outDir, `${name}.png`) });

await page.goto(base);
await shot("00-empty");

let resp = processResponse();
await page.setInputFiles("input[type=file]", image);
let result = await (await resp).json();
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

check(errors.length === 0, `no page errors${errors.length ? ": " + errors.join(" | ") : ""}`);
await browser.close();
console.log(failures.length ? `\n${failures.length} FAILURE(S)` : "\nALL CHECKS PASSED");
process.exit(failures.length ? 1 : 0);
