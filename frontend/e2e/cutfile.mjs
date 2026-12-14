// End-to-end test of the Cut File Maker against a running server (./run.sh).
// Usage: node e2e/cutfile.mjs <image> [outDir] [baseUrl]
// Uses the locally installed Google Chrome (channel "chrome") — no browser download needed.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const [image, outDir = "e2e-out/cutfile", base = "http://127.0.0.1:8000"] = process.argv.slice(2);
if (!image) {
  console.error("usage: node e2e/cutfile.mjs <image> [outDir] [baseUrl]");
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

const RED = [229, 57, 53]; // palette "Red" (src/cutfile/palette.ts)
const BLUE = [30, 99, 233];
const GREEN = [46, 160, 67];
const sameRgb = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const exported = (json) => json.layers.filter((l) => l.visible && l.d.trim() !== "").length;

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => {
  if (m.type() !== "error") return;
  // Expected, handled HTTP statuses: superseded renders (409) and dashboard cards without a preview yet (404).
  if (/^Failed to load resource/.test(m.text()) && /\/(render|mask)$|preview\.svg/.test(m.location().url ?? "")) return;
  errors.push(m.text());
});

/** The latest successful render: its request state and response JSON. */
let lastRender = null;
const isRender = (r) => r.request().method() === "POST" && /\/api\/cut\/projects\/[^/]+\/render$/.test(r.url());
page.on("response", async (r) => {
  if (!isRender(r) || r.status() !== 200) return;
  try {
    const entry = { state: r.request().postDataJSON(), json: await r.json() };
    lastRender = entry;
  } catch {
    /* page closed */
  }
});

/** Resolves with {state, json} of the first 200 render whose request state satisfies `pred`. */
function waitRender(pred = () => true, timeout = 30000) {
  return page
    .waitForResponse((r) => isRender(r) && r.status() === 200 && pred(r.request().postDataJSON()), { timeout })
    .then(async (r) => ({ state: r.request().postDataJSON(), json: await r.json() }));
}

/** Wait until the editor shows no "Updating…" pill (the render matches the current state). */
async function settle() {
  await page.locator(".cut-pill").waitFor({ state: "hidden", timeout: 30000 });
  await page.waitForTimeout(250);
  return lastRender;
}

const shot = (name) => page.screenshot({ path: path.join(outDir, `${name}.png`) });
const stageBox = async () => {
  const b = await page.locator(".cut-stage").boundingBox();
  if (!b) throw new Error("canvas stage not visible");
  return b;
};
async function drag(x0, y0, x1, y1) {
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move((x0 + x1) / 2, (y0 + y1) / 2, { steps: 5 });
  await page.mouse.move(x1, y1, { steps: 5 });
  await page.mouse.up();
}
const button = (name) => page.getByRole("button", { name, exact: true });
const slider = (name) => page.getByRole("slider", { name, exact: true });
async function openDisclosure(name) {
  const b = button(name);
  if ((await b.getAttribute("aria-expanded")) !== "true") await b.click();
}

// 0. Default route is the Stencil Creator.
await page.goto(base);
await step("default app", async () => {
  const cur = await page.getByRole("link", { name: "Stencil Creator", exact: true }).getAttribute("aria-current");
  check(cur === "page", "default route shows the Stencil Creator (aria-current on its link)");
});

// 1. Switch to the Cut File Maker.
await step("switch app", async () => {
  await page.getByRole("link", { name: "Cut File Maker", exact: true }).click();
  await page.getByRole("heading", { name: "My Projects" }).waitFor({ timeout: 10000 });
  check(page.url().includes("#/cut"), `"Cut File Maker" link shows the dashboard (${page.url()})`);
  check((await page.getByRole("tab").count()) === 0, "no role=tab elements in the Cut app");
  await shot("01-dashboard");
});

// 2. Upload → editor opens; first render has the 3 default layers.
let projectId = null;
await step("upload", async () => {
  const first = waitRender();
  await page.locator(".cut-app input[type=file]").setInputFiles(image);
  const { json } = await first;
  projectId = /#\/cut\/p\/([0-9a-f]+)/.exec(page.url())?.[1] ?? null;
  check(!!projectId, `upload navigates to the editor (${page.url()})`);
  check(json.layers.length === 3, `first render has 3 layers (got ${json.layers.length})`);
  check(json.layers.some((l) => l.d), "first render has layer geometry");
  console.log(`     ${json.width}×${json.height} px, timing_ms: ${JSON.stringify(json.timing_ms)}`);
  await settle();
  await shot("02-editor");
});

// 3. Each slider triggers a new render.
const ecStored = 200 * (120 / 200) ** 4;
for (const [label, value, pred] of [
  ["Blur", 3, (s) => s.blur === 3],
  ["Edge Contrast", 120, (s) => Math.abs(s.edge_contrast - ecStored) < 1e-6],
  ["Threshold", 0.5, (s) => s.threshold === 0.5],
  ["Remove Speckles", 12, (s) => s.remove_speckles === 12],
]) {
  await step(`slider ${label}`, async () => {
    const t0 = Date.now();
    const r = waitRender(pred);
    await slider(label).fill(String(value));
    const { json } = await r;
    check(json.layers.length === 3, `slider "${label}" → ${value} re-rendered (${Date.now() - t0} ms incl. debounce)`);
  });
}

// Rapid slider drags: no error banner, last state wins.
await step("rapid slider drags", async () => {
  for (const v of [0.2, 0.3, 0.45, 0.6, 0.4, 0.35]) {
    await slider("Threshold").fill(String(v));
    await page.waitForTimeout(40 + Math.random() * 120);
  }
  const last = await settle();
  check(last?.state.threshold === 0.35, `rapid drags settle on the last value (threshold ${last?.state.threshold})`);
  check((await page.locator("[role=alert]").count()) === 0, "no error banner after rapid slider drags");
});
await shot("03-sliders");

// 4. Remove Background: fg stroke in the centre, bg stroke near the top-left corner.
await step("remove background", async () => {
  await button("Remove Background").click();
  await button("Mark Foreground").click();
  await slider("Brush Size").fill("10");
  let b = await stageBox();
  const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
  await drag(cx - b.width * 0.08, cy, cx + b.width * 0.08, cy + b.height * 0.04);
  const maskResp = page.waitForResponse(
    async (r) => /\/mask$/.test(r.url()) && r.ok() && (await r.json()).mask_outline_d !== "",
    { timeout: 30000 },
  );
  await button("Mark Background").click();
  b = await stageBox();
  await drag(b.x + b.width * 0.03, b.y + b.height * 0.03, b.x + b.width * 0.2, b.y + b.height * 0.03);
  const mask = await (await maskResp).json();
  check(mask.mask_outline_d.length > 0, `/mask returns a boundary (${mask.mask_outline_d.length} chars of path)`);
  await page.waitForTimeout(300);
  await shot("04-background");
  await button("Done").click();
  const { state, json } = await settle();
  check(!!state.marks, "state has marks after Done");
  check(json.layers[0].d.trim() !== "", "render layer 0 (background colour) has geometry");
  check(await button("Background Color").isVisible(), "Background Color picker shown once marks exist");
  await shot("05-background-done");
});

// 5. Touchups: paint with Red → a 4th (red) layer.
await step("touchup red", async () => {
  await openDisclosure("Touchups");
  await button("Touchup Color").click();
  await button("Red").click();
  await button("Paintbrush").click();
  const r = waitRender((s) => s.layers.length === 4);
  const b = await stageBox();
  await drag(b.x + b.width * 0.55, b.y + b.height * 0.7, b.x + b.width * 0.75, b.y + b.height * 0.72);
  const { json } = await r;
  check(json.layers.length === 4, `stroke with a new colour adds a layer (got ${json.layers.length})`);
  check(json.layers.some((l) => sameRgb(l.color, RED) && l.d.trim() !== ""), "the new layer is red and has geometry");
  await settle();
  await shot("06-touchup");
});

// 6. Undo → 3 layers, Redo → 4.
await step("undo/redo", async () => {
  let r = waitRender((s) => s.layers.length === 3);
  await button("Undo").click();
  check((await r).json.layers.length === 3, "Undo → render with 3 layers");
  r = waitRender((s) => s.layers.length === 4);
  await button("Redo").click();
  check((await r).json.layers.length === 4, "Redo → render with 4 layers");
  await settle();
});

// 7. Fill a region.
await step("fill", async () => {
  const before = (await settle()).state.touchups;
  await button("Fill").click();
  const r = waitRender((s) => s.touchups !== before);
  const b = await stageBox();
  await page.mouse.click(b.x + b.width * 0.25, b.y + b.height * 0.85);
  const { json } = await r;
  check(json.layers.length >= 4, "Fill commits touchups and re-renders");
  await settle();
  check((await page.locator("[role=alert]").count()) === 0, "no error after Fill");
  await shot("07-fill");
});

// 8. Layers: Move Up changes the order; Layered → Inlay.
await step("layers", async () => {
  await openDisclosure("Layers");
  const before = (await settle()).state.layers.map((l) => l.color.join(","));
  const r = waitRender((s) => s.layers.map((l) => l.color.join(",")).join("|") !== before.join("|"));
  // Row 0 is the top layer (Move Up disabled); move the second row up.
  await page.locator("li.cut-layer").nth(1).getByRole("button", { name: "Move Up", exact: true }).click();
  const { state } = await r;
  const after = state.layers.map((l) => l.color.join(","));
  check(after.length === before.length && after.join("|") !== before.join("|"), `Move Up reorders layers (${before.join(" / ")} → ${after.join(" / ")})`);
  const r2 = waitRender((s) => s.layers.some((l) => !l.stacked));
  await page.locator("li.cut-layer").first().getByRole("button", { name: "Layered", exact: true }).click();
  await r2;
  check((await page.locator("li.cut-layer").first().getByRole("button", { name: "Inlay", exact: true }).count()) === 1, 'the "Layered" toggle becomes "Inlay"');
  await settle();
  await shot("08-layers");
});

// 9. Rotate swaps width/height; Undo restores dims and the previous rasters.
await step("rotate", async () => {
  const prev = await settle();
  const rot = prev.state.rotations;
  const r = waitRender((s) => s.rotations === (rot + 1) % 4);
  await button("Rotate clockwise").click();
  const { json, state } = await r;
  check(json.width === prev.json.height && json.height === prev.json.width, `Rotate swaps width/height (${prev.json.width}×${prev.json.height} → ${json.width}×${json.height})`);
  check(state.touchups !== prev.state.touchups, "rotated touchups were re-uploaded");
  await settle();
  await shot("09-rotated");
  const r2 = waitRender((s) => s.rotations === rot);
  await button("Undo").click();
  const back = await r2;
  check(back.json.width === prev.json.width && back.json.height === prev.json.height, "Undo restores width/height");
  check(back.state.touchups === prev.state.touchups && back.state.marks === prev.state.marks, "Undo restores the previous touchup/mark rasters");
  await settle();
});

/** Delay raster uploads (POST …/blobs) so races with in-flight uploads happen deterministically. */
const BLOB_POST = /\/api\/cut\/projects\/[0-9a-f]+\/blobs$/;
let blobDelayMs = 0;
await page.route(BLOB_POST, async (route) => {
  if (blobDelayMs) await new Promise((r) => setTimeout(r, blobDelayMs));
  await route.continue();
});
const slowBlobs = async () => {
  blobDelayMs = 800;
};
const fastBlobs = async () => {
  blobDelayMs = 0;
};

// 9b. Painting immediately after Rotate (while its uploads are in flight) must not corrupt the
// rasters: renders keep working and the saved state stays renderable.
await step("rotate then paint immediately", async () => {
  const prev = await settle();
  const rot = prev.state.rotations;
  await button("Paintbrush").click();
  const b = await stageBox();
  await slowBlobs();
  await button("Rotate clockwise").click();
  await drag(b.x + b.width * 0.4, b.y + b.height * 0.4, b.x + b.width * 0.5, b.y + b.height * 0.45);
  await page.waitForTimeout(1200);
  await fastBlobs();
  const last = await settle();
  check(last.state.rotations === (rot + 1) % 4, "rotation applied");
  check(last.json.width === prev.json.height && last.json.height === prev.json.width, "render after rotate+paint has rotated size");
  check((await page.locator("[role=alert]").count()) === 0, "no error after rotate+paint");
  await page.waitForTimeout(1500); // autosave
  const saved = await page.evaluate(async (id) => (await fetch(`/api/cut/projects/${id}`)).json(), projectId);
  const res = await page.evaluate(
    async ([id, st]) => (await fetch(`/api/cut/projects/${id}/render`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(st) })).status,
    [projectId, saved.state],
  );
  check(res === 200, `saved state renders (status ${res})`);
  const r2 = waitRender((s) => s.rotations === rot);
  await button("Undo").click(); // undo the stroke (if it landed)…
  await page.waitForTimeout(100);
  if ((await settle()).state.rotations !== rot) await button("Undo").click(); // …and the rotate
  await r2;
  await settle();
});

/** Leave the editor for the dashboard, reopen the project, and return its first settled render. */
async function reopen() {
  await page.getByRole("link", { name: "My Projects" }).click();
  await page.getByRole("heading", { name: "My Projects" }).waitFor();
  const card = page.locator("li.project-card", { has: page.locator(`a[href="#/cut/p/${projectId}"]`) });
  await card.waitFor({ timeout: 10000 });
  const r = waitRender();
  await card.locator(`a[href="#/cut/p/${projectId}"]`).first().click();
  await r;
  return settle();
}

// 9c. Leaving right after a stroke (upload still in flight) keeps the stroke.
await step("leave mid-upload keeps the stroke", async () => {
  await settle();
  await openDisclosure("Touchups");
  await button("Touchup Color").click();
  await button("Blue").click();
  await button("Paintbrush").click();
  const b = await stageBox();
  await slowBlobs();
  await drag(b.x + b.width * 0.3, b.y + b.height * 0.3, b.x + b.width * 0.45, b.y + b.height * 0.35);
  const back = await reopen(); // clicks My Projects while the upload is still in flight
  await fastBlobs();
  check(back.state.layers.some((l) => sameRgb(l.color, BLUE)), "stroke made just before leaving is saved (blue layer after reopen)");
});

// 9d. Undo inside the autosave debounce, then leave: the undone stroke must not come back.
await step("undo before autosave, then leave", async () => {
  const before = (await settle()).state;
  await openDisclosure("Touchups");
  await button("Touchup Color").click();
  await button("Green").click();
  await button("Paintbrush").click();
  const b = await stageBox();
  await drag(b.x + b.width * 0.6, b.y + b.height * 0.3, b.x + b.width * 0.7, b.y + b.height * 0.35);
  await page.waitForFunction(() => {
    // visible buttons only: the shell keeps other apps (with their own Undo) mounted, hidden
    const u = [...document.querySelectorAll("button")].find((x) => x.offsetParent !== null && x.textContent?.trim().endsWith("Undo"));
    return u && !u.disabled;
  }, null, { timeout: 10000 });
  await button("Undo").click();
  const back = await reopen();
  check(!back.state.layers.some((l) => sameRgb(l.color, GREEN)), "undone stroke is not saved");
  check(back.state.touchups === before.touchups, "reopened state matches the pre-stroke touchups");
});

// 10. Download → Download SVG.
await step("download", async () => {
  const last = await settle();
  await button("Download").click();
  await page.waitForURL(/\/download$/, { timeout: 10000 });
  await shot("10-download");
  const dl = page.waitForEvent("download", { timeout: 30000 });
  await button("Download SVG").click();
  const download = await dl;
  const file = path.join(outDir, download.suggestedFilename());
  await download.saveAs(file);
  const svg = fs.readFileSync(file, "utf8");
  const paths = (svg.match(/<path\b/g) ?? []).length;
  check(download.suggestedFilename().endsWith(".svg"), `downloaded ${download.suggestedFilename()} (${svg.length} bytes)`);
  check(svg.includes("<svg") && /viewBox="0 0 \d+ \d+"/.test(svg) && svg.includes("<title>"), "download is an SVG with viewBox and title");
  check(paths === exported(last.json), `SVG has one path per visible layer (${paths} vs ${exported(last.json)})`);
});

// 11. Dashboard: rename and delete the project.
await step("dashboard rename/delete", async () => {
  await page.getByRole("link", { name: "My Projects" }).click();
  await page.getByRole("heading", { name: "My Projects" }).waitFor();
  const card = page.locator("li.project-card", { has: page.locator(`a[href="#/cut/p/${projectId}"]`) });
  await card.waitFor({ timeout: 10000 });
  check((await card.count()) === 1, "the project card is on the dashboard");
  await page.waitForTimeout(300);
  await shot("11-dashboard");
  const newName = `E2E renamed ${Date.now() % 100000}`;
  page.once("dialog", (d) => d.accept(newName));
  await card.getByRole("button", { name: "Rename", exact: true }).click();
  await card.getByText(newName).waitFor({ timeout: 10000 });
  check(true, `rename via prompt → "${newName}"`);
  page.once("dialog", (d) => d.accept());
  await card.getByRole("button", { name: "Delete", exact: true }).click();
  await card.waitFor({ state: "detached", timeout: 10000 });
  check((await card.count()) === 0, "delete (confirmed) removes the card");
});

// 12. No page errors, no error banner.
check((await page.locator("[role=alert]").count()) === 0, "no role=alert banner");
check(errors.length === 0, `no page errors${errors.length ? ": " + errors.join(" | ") : ""}`);
await browser.close();
console.log(failures.length ? `\n${failures.length} FAILURE(S)` : "\nALL CHECKS PASSED");
process.exit(failures.length ? 1 : 0);
