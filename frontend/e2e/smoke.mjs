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
check(tabCount === 6, `tabs: composite + 4 layers + original (got ${tabCount})`);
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
  const total = +(await page.locator(".print-summary").getAttribute("data-pages"));
  check(total === 1 + enabledLayers * perSheet, `summary counts cover + ${enabledLayers} × ${perSheet} pages (${total})`);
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

check(errors.length === 0, `no page errors${errors.length ? ": " + errors.join(" | ") : ""}`);
await browser.close();
console.log(failures.length ? `\n${failures.length} FAILURE(S)` : "\nALL CHECKS PASSED");
process.exit(failures.length ? 1 : 0);
