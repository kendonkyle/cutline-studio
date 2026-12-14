// End-to-end test of Paint by Numbers against a running server (./run.sh).
// Usage: node e2e/pbn.mjs <image> [outDir] [baseUrl]
// Uses the locally installed Google Chrome (channel "chrome") — no browser download needed.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const [image, outDir = "e2e-out/pbn", base = "http://127.0.0.1:8000"] = process.argv.slice(2);
if (!image) {
  console.error("usage: node e2e/pbn.mjs <image> [outDir] [baseUrl]");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const failures = [];
const check = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) failures.push(msg);
};
const step = async (name, fn) => {
  try {
    await fn();
  } catch (e) {
    check(false, `${name}: ${String(e.message ?? e).split("\n")[0]}`);
  }
};

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => {
  if (m.type() !== "error") return;
  // A superseded process request (409) is expected and handled.
  if (/^Failed to load resource/.test(m.text()) && /\/api\/pbn\/process$/.test(m.location().url ?? "")) return;
  errors.push(m.text());
});

let processCalls = 0;
page.on("request", (r) => {
  if (r.url().endsWith("/api/pbn/process")) processCalls++;
});
const processed = (pred = () => true) =>
  page
    .waitForResponse((r) => r.url().endsWith("/api/pbn/process") && r.status() === 200 && pred(r.request().postDataJSON().params), {
      timeout: 30000,
    })
    .then((r) => r.json());
const shot = (name) => page.screenshot({ path: path.join(outDir, `${name}.png`) });
const slider = (label) => page.getByRole("slider", { name: label, exact: true });
const tab = (name) => page.getByRole("tab", { name, exact: true });

/** Settled preview numbers: [{n, x, y, size}] from the template SVG. */
const previewNumbers = () =>
  page.$$eval("svg[data-view=template] .pbn-numbers text", (ts) =>
    ts.map((t) => ({ n: t.textContent, x: +t.getAttribute("x"), y: +t.getAttribute("y"), size: +t.getAttribute("font-size") })),
  );

async function download(name) {
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), page.getByRole("button", { name, exact: true }).click()]);
  const file = path.join(outDir, dl.suggestedFilename());
  await dl.saveAs(file);
  return file;
}

/** Entry names of a zip (central directory), no dependencies. */
function zipNames(buf) {
  const names = [];
  let i = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(i + 10);
  let p = buf.readUInt32LE(i + 16);
  for (let k = 0; k < count; k++) {
    const nameLen = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    names.push(buf.subarray(p + 46, p + 46 + nameLen).toString());
    p += 46 + nameLen + extra + comment;
  }
  return names;
}

await page.goto(`${base}/#/pbn`);
await step("app switcher", async () => {
  const link = page.getByRole("link", { name: "Paint by Numbers" });
  check((await link.getAttribute("aria-current")) === "page", "switcher marks Paint by Numbers as the current app");
  check((await page.title()) === "Paint by Numbers", "document title is Paint by Numbers");
  check((await page.getByRole("tab").count()) === 4, "four preview tabs (Template, Painted, Compare, Original)");
});
await shot("00-empty");

let result;
await step("upload and first result", async () => {
  const resp = processed();
  await page.setInputFiles("input[type=file]", image);
  result = await resp;
  await page.waitForTimeout(300);
  check(result.regions.length > 20, `regions found (${result.regions.length})`);
  check(result.palette.length >= 2 && result.palette.length <= 16, `palette has 2..16 colours (${result.palette.length})`);
  check(result.palette.every((e, i) => e.number === i + 1), "palette numbered 1..K");
  check(result.regions.every((r) => r.d.startsWith("M") && r.c >= 0 && r.c < result.palette.length), "every region has a path and a valid colour");
  const area = result.palette.reduce((a, e) => a + e.area_pct, 0);
  check(Math.abs(area - 100) < 0.2, `palette areas sum to 100% (${area.toFixed(2)})`);
  console.log("     timing_ms:", JSON.stringify(result.timing_ms));
  const nums = await previewNumbers();
  check(nums.length === result.regions.length, `one number per region in the template (${nums.length})`);
  check((await page.locator(".pbn-palette li").count()) === result.palette.length, "palette panel lists every colour");
});
await shot("01-template");

await step("tabs", async () => {
  await tab("Painted").click();
  await page.waitForTimeout(200);
  const painted = await page.locator("svg[data-view=painted] path").count();
  check(painted === result.palette.length, `painted view has one path per colour (${painted})`);
  await shot("02-painted");
  await tab("Original").click();
  await page.locator("img.original").waitFor();
  await page.waitForTimeout(300);
  check(await page.locator("img.original").evaluate((i) => i.complete && i.naturalWidth > 0), "original image loads");
  await shot("03-original");
  await tab("Template").click();
});

await step("compare slider", async () => {
  await tab("Compare").click();
  await page.waitForTimeout(200);
  const top = page.locator(".compare-stack svg.compare-top");
  check((await page.locator(".compare-stack svg[data-view=template]").count()) === 1, "compare shows the template underneath");
  check((await top.locator("path[data-color]").count()) === result.palette.length, "compare shows the painted copy on top");
  const divider = page.getByRole("slider", { name: "Painted / template divider" });
  const vp = await page.locator(".viewport").boundingBox();
  // Fraction of the painted copy left visible, measured on screen.
  const shownFraction = async () => {
    const [box, clip] = await top.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return [{ x: r.left, w: r.width }, el.style.clipPath];
    });
    const right = +/inset\(0(?:px)? ([\d.]+)%/.exec(clip)[1];
    return { box, visibleRight: box.x + box.w * (1 - right / 100) };
  };
  let s = await shownFraction();
  check(Math.abs(s.visibleRight - (vp.x + vp.width / 2)) < 2, `painted copy ends at the divider (${s.visibleRight.toFixed(1)} vs ${(vp.x + vp.width / 2).toFixed(1)})`);
  await shot("03b-compare");

  // Drag the divider to 25%: the clip follows and the picture does not pan.
  const knob = await page.locator(".compare-split-knob").boundingBox();
  const before = s.box.x;
  await page.mouse.move(knob.x + knob.width / 2, knob.y + knob.height / 2);
  await page.mouse.down();
  await page.mouse.move(vp.x + vp.width * 0.25, knob.y + knob.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(100);
  s = await shownFraction();
  check(Math.abs((await divider.getAttribute("aria-valuenow")) - 25) <= 1, `divider moved to 25% (${await divider.getAttribute("aria-valuenow")})`);
  check(Math.abs(s.visibleRight - (vp.x + vp.width * 0.25)) < 2, "painted copy follows the divider");
  check(Math.abs(s.box.x - before) < 0.5, "dragging the divider does not pan the picture");
  await shot("03c-compare-25");

  // Keyboard, then pan the picture: the divider stays put on screen.
  await divider.focus();
  await page.keyboard.press("End");
  check((await divider.getAttribute("aria-valuenow")) === "100", "End shows all painted");
  await page.keyboard.press("Home");
  check((await divider.getAttribute("aria-valuenow")) === "0", "Home shows all template");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  check((await divider.getAttribute("aria-valuenow")) === "50", "arrow keys move the divider");
  await page.mouse.move(vp.x + vp.width * 0.8, vp.y + vp.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(vp.x + vp.width * 0.8 - 120, vp.y + vp.height * 0.5, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(100);
  s = await shownFraction();
  check(Math.abs(s.box.x - before + 120) < 2, "dragging the picture pans it");
  check(Math.abs(s.visibleRight - (vp.x + vp.width / 2)) < 2, "the painted copy still ends at the divider after panning");
  await page.locator(".viewport").dblclick({ position: { x: 20, y: 20 } });
  await tab("Template").click();
});

await step("style changes stay in the browser", async () => {
  const before = processCalls;
  const sizesBefore = (await previewNumbers()).map((t) => t.size);
  await slider("Number size").fill("6");
  await slider("Line width").fill("0.5");
  await slider("Colour hint").fill("40");
  await page.waitForTimeout(700);
  check(processCalls === before, "number size / line width / colour hint do not call the server");
  const sizesAfter = (await previewNumbers()).map((t) => t.size);
  check(sizesAfter.some((s, i) => s > sizesBefore[i]), "larger number size grows numbers that have room");
  check((await page.locator("svg[data-view=template] g[fill-opacity] path").count()) > 0, "colour hint tints the template");
  await shot("04-styled");
});

await step("palette highlight", async () => {
  const entry = page.getByRole("button", { name: "Show colour 1", exact: true });
  await entry.click();
  check((await entry.getAttribute("aria-pressed")) === "true", "palette entry pressed");
  check((await page.locator(".pbn-highlight").count()) === 1, "template highlights colour 1");
  await shot("05-highlight");
  await entry.click();
  check((await page.locator(".pbn-highlight").count()) === 0, "second click clears the highlight");
});

await step("colour override", async () => {
  await page.getByLabel("Colour 1", { exact: true }).fill("#ff0000");
  await tab("Painted").click();
  const fill = await page.locator("svg[data-view=painted] path[data-color='0']").getAttribute("fill");
  check(fill === "#ff0000", `painted view uses the new colour (${fill})`);
  check((await page.getByRole("button", { name: "Reset colours" }).count()) === 1, "Reset colours appears");
  await tab("Template").click();
});

await step("downloads match the preview", async () => {
  const nums = await previewNumbers();
  const tpl = fs.readFileSync(await download("Template"), "utf8");
  check(/width="[\d.]+mm"/.test(tpl) && /height="[\d.]+mm"/.test(tpl), "template SVG has real mm size");
  const exported = [...tpl.matchAll(/<text x="([\d.]+)" y="([\d.]+)" font-size="([\d.]+)">(\d+)<\/text>/g)].map((m) => ({
    x: +m[1], y: +m[2], size: +m[3], n: m[4],
  }));
  check(exported.length === nums.length, `exported numbers = preview numbers (${exported.length} vs ${nums.length})`);
  const same = exported.every((e, i) => e.n === nums[i].n && Math.abs(e.x - nums[i].x) < 2e-3 && Math.abs(e.y - nums[i].y) < 2e-3 && Math.abs(e.size - nums[i].size) < 2e-3);
  check(same, "exported numbers have the preview's values, positions and sizes");
  check(tpl.includes('stroke-width="') && tpl.includes('id="key"') && tpl.includes("#ff0000"), "template has outlines, colour key and the changed colour");
  check(tpl.includes('fill-opacity="0.4"'), "template carries the colour hint");

  const painted = fs.readFileSync(await download("Painted"), "utf8");
  check((painted.match(/<path /g) ?? []).length === result.palette.length && painted.includes('fill="#ff0000"'), "painted SVG: one path per colour, with the change");

  const csv = fs.readFileSync(await download("Palette CSV"), "utf8").trim().split("\n");
  check(csv[0] === "number,hex,r,g,b,area_percent,regions" && csv.length === result.palette.length + 1, "palette CSV has a row per colour");
  check(csv[1].startsWith("1,#ff0000,255,0,0,"), "palette CSV has the changed colour");

  const zip = fs.readFileSync(await download("Download all (zip)"));
  const names = zipNames(zip).sort();
  check(JSON.stringify(names) === JSON.stringify(["paint-by-numbers-painted.svg", "paint-by-numbers-palette.csv", "paint-by-numbers-template.svg"]), `zip has the three files (${names})`);
});

await step("region params reprocess", async () => {
  let resp = processed((p) => p.num_colors === 6);
  await slider("Colours").fill("6");
  let r = await resp;
  check(r.palette.length <= 6, `6 colours → ${r.palette.length} used`);
  check((await page.getByRole("button", { name: "Reset colours" }).count()) === 0, "colour changes are dropped when the colours are re-picked");

  resp = processed((p) => p.min_area_mm2 === 60);
  await slider("Min region size").fill("60");
  const bigger = await resp;
  check(bigger.regions.length < r.regions.length, `larger min region size → fewer regions (${r.regions.length} → ${bigger.regions.length})`);

  resp = processed((p) => p.border_smoothing === 0);
  await slider("Outline smoothing").fill("0");
  r = await resp;
  check(r.timing_ms.regions < 5 && r.regions.length === bigger.regions.length, "outline smoothing only re-vectorizes (regions cached)");
  check(/^M[\d. ]+Z/.test(r.regions[0].d) && !/\.\d/.test(r.outline_d.slice(0, 200)), "smoothing 0 follows pixel edges");
  await page.waitForTimeout(300);
  await shot("06-coarse");
});

await step("rapid slider drag settles on the last value", async () => {
  const s = slider("Smoothing");
  await s.focus();
  for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowRight");
  const target = await s.inputValue();
  const r = await processed((p) => String(p.smooth_mm) === target || Math.abs(p.smooth_mm - Number(target)) < 1e-9);
  await page.waitForTimeout(800);
  const nums = await previewNumbers();
  check(nums.length === r.regions.length, `preview shows the result for the final value (${target} mm)`);
});

await step("switching apps keeps the work", async () => {
  const before = (await previewNumbers()).length;
  await page.getByRole("link", { name: "Stencil Creator" }).click();
  await page.waitForTimeout(300);
  check((await page.getByRole("tab").count()) === 3, "stencil app sees only its own tabs (Composite, Compare, Original)");
  await page.getByRole("link", { name: "Paint by Numbers" }).click();
  await page.waitForTimeout(300);
  check((await previewNumbers()).length === before, "Paint by Numbers result is still there");
});

await step("reset", async () => {
  const resp = processed((p) => p.num_colors === 16 && p.min_area_mm2 === 10);
  await page.getByRole("button", { name: "Reset to defaults" }).click();
  const r = await resp;
  check(r.palette.length <= 16, "reset re-runs with defaults");
});

check(errors.length === 0, `no console errors${errors.length ? ": " + errors.join(" | ") : ""}`);
await browser.close();
console.log(failures.length ? `\n${failures.length} FAILED` : "\nALL CHECKS PASSED");
process.exit(failures.length ? 1 : 0);
