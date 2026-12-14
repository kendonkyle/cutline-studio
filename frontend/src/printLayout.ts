/**
 * Page grid for printing one stencil sheet. Mirrors backend/stencil/printpdf.py
 * `plan_pages` (keep them in step): the preview draws it and the Print panel counts pages.
 */
import type { PrintOptions } from "./types";

export const PAPERS_MM: Record<PrintOptions["paper"], [number, number]> = {
  a4: [210, 297],
  letter: [215.9, 279.4],
  a3: [297, 420],
  tabloid: [279.4, 431.8],
};
export const PAPER_NAMES: Record<PrintOptions["paper"], string> = {
  a4: "A4",
  letter: "Letter",
  a3: "A3",
  tabloid: "Tabloid",
};
/** Label band at the top of the printable area. */
export const HEADER_MM = 7;

export interface Tile {
  row: number;
  col: number;
  /** Sheet mm shown at the printable area's top-left (negative when a small sheet is centred). */
  x: number;
  y: number;
  label: string;
}

export interface PageLayout {
  orientation: "portrait" | "landscape";
  paperW: number;
  paperH: number;
  areaW: number;
  areaH: number;
  overlap: number;
  rows: number;
  cols: number;
  tiles: Tile[];
  pages: number;
}

export function rowLabel(r: number): string {
  return r < 26 ? String.fromCharCode(65 + r) : String.fromCharCode(64 + Math.floor(r / 26)) + String.fromCharCode(65 + (r % 26));
}

function axis(size: number, avail: number, overlap: number): number[] {
  const eps = 1e-6;
  if (size <= avail + eps) return [-(avail - size) / 2];
  const step = avail - overlap;
  const n = Math.ceil((size - overlap) / step - eps);
  return Array.from({ length: n }, (_, i) => i * step);
}

function layout(sheetW: number, sheetH: number, o: PrintOptions, landscape: boolean): PageLayout {
  let [pw, ph] = PAPERS_MM[o.paper];
  if (landscape) [pw, ph] = [ph, pw];
  const m = o.page_margin_mm;
  const areaW = pw - 2 * m;
  const areaH = ph - 2 * m - HEADER_MM;
  const overlap = Math.min(o.overlap_mm, areaW / 2, areaH / 2);
  const xs = axis(sheetW, areaW, overlap);
  const ys = axis(sheetH, areaH, overlap);
  const tiles: Tile[] = [];
  ys.forEach((y, r) => xs.forEach((x, c) => tiles.push({ row: r, col: c, x, y, label: `${rowLabel(r)}${c + 1}` })));
  return {
    orientation: landscape ? "landscape" : "portrait",
    paperW: pw,
    paperH: ph,
    areaW,
    areaH,
    overlap,
    rows: ys.length,
    cols: xs.length,
    tiles,
    pages: tiles.length,
  };
}

/** Auto orientation: fewer pages; on a tie the paper's long side follows the sheet's. */
export function planPages(sheetW: number, sheetH: number, o: PrintOptions): PageLayout {
  if (o.orientation === "portrait") return layout(sheetW, sheetH, o, false);
  if (o.orientation === "landscape") return layout(sheetW, sheetH, o, true);
  const por = layout(sheetW, sheetH, o, false);
  const lan = layout(sheetW, sheetH, o, true);
  if (por.pages !== lan.pages) return por.pages < lan.pages ? por : lan;
  return sheetW > sheetH ? lan : por;
}
