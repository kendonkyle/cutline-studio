/**
 * Layer bookkeeping and SVG assembly. Dependency-free (type imports only) so e2e/unit-raster.mjs
 * can compile and run it under plain Node.
 */
import type { Layer, RGB, RenderResult } from "./types";

const eq = (a: RGB, b: RGB) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const has = (list: RGB[], c: RGB) => list.some((x) => eq(x, c));
const BLACK: RGB = [0, 0, 0];
const WHITE: RGB = [255, 255, 255];

/**
 * Keep `layers` (bottom → top) in sync with the colours in use: the background colour, black,
 * white and every touchup colour.
 *
 * - Changing the background (`oldBackground` ≠ `backgroundColor`) recolours the old background's
 *   layer in place; if the new colour already has a layer, the two merge (the existing one stays).
 *   If the old background colour is still in use for another reason (it is black, white or a
 *   touchup colour) its layer is kept and the new background goes in at the bottom.
 * - Layers whose colour is no longer used are dropped (duplicates too).
 * - Newly used colours are appended on top as stacked, visible layers — except a missing
 *   background colour, which goes in at the bottom.
 */
export function syncLayers(layers: Layer[], backgroundColor: RGB, oldBackground: RGB, touchupColors: RGB[]): Layer[] {
  const used: RGB[] = [];
  for (const c of [backgroundColor, WHITE, BLACK, ...touchupColors]) if (!has(used, c)) used.push(c);

  let out = layers.map((l) => ({ ...l, color: [...l.color] as RGB }));

  if (!eq(oldBackground, backgroundColor)) {
    const oldStillUsed = has(used, oldBackground);
    const oldIdx = out.findIndex((l) => eq(l.color, oldBackground));
    const newIdx = out.findIndex((l) => eq(l.color, backgroundColor));
    if (oldIdx >= 0 && !oldStillUsed) {
      if (newIdx >= 0) out.splice(oldIdx, 1);
      else out[oldIdx] = { ...out[oldIdx], color: [...backgroundColor] as RGB };
    }
  }

  const kept: Layer[] = [];
  for (const l of out) if (has(used, l.color) && !kept.some((k) => eq(k.color, l.color))) kept.push(l);
  out = kept;

  if (!out.some((l) => eq(l.color, backgroundColor))) {
    out.unshift({ color: [...backgroundColor] as RGB, stacked: true, visible: true });
  }
  for (const c of used) {
    if (!out.some((l) => eq(l.color, c))) out.push({ color: [...c] as RGB, stacked: true, visible: true });
  }
  return out;
}

export function escapeXml(s: string): string {
  return s.replace(/[<>&"']/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[ch]!);
}

const fmtMm = (v: number) => String(Math.round(v * 1000) / 1000);

/**
 * The cut file: one filled path per visible layer with geometry, bottom → top, in image px
 * coordinates (viewBox = 0 0 W H). With `widthMm`, width/height carry physical units.
 */
export function buildSvg(result: RenderResult, name: string, widthMm?: number): string {
  const { width: w, height: h } = result;
  const size =
    widthMm && widthMm > 0
      ? `width="${fmtMm(widthMm)}mm" height="${fmtMm((widthMm * h) / w)}mm"`
      : `width="${w}" height="${h}"`;
  const paths = result.layers
    .filter((l) => l.visible && l.d.trim() !== "")
    .map((l) => {
      const [r, g, b] = l.color;
      return `  <path fill="rgb(${r},${g},${b})" stroke="none" fill-rule="evenodd" d="${escapeXml(l.d)}"/>`;
    });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" ${size} viewBox="0 0 ${w} ${h}">`,
    `  <title>${escapeXml(name)}</title>`,
    ...paths,
    `</svg>`,
    ``,
  ].join("\n");
}

/** Colours of the visible layers that buildSvg would emit (used by the E2E/UI to count paths). */
export function exportedLayerCount(result: RenderResult): number {
  return result.layers.filter((l) => l.visible && l.d.trim() !== "").length;
}
