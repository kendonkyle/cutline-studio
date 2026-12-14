import type { PbnResult, PbnStyle } from "./types";

/**
 * Number sizing, identical to backend/pbn/export.py (font_px, BASELINE_EM) so the download
 * matches the preview: the configured size, shrunk to what fits the region, never below
 * MIN_FONT_MM; the baseline sits half a numeral height below the region's label point.
 */
export const MIN_FONT_MM = 1.0;
export const BASELINE_EM = 0.716 / 2;
export const FONT_FAMILY = "Arial, Helvetica, sans-serif";
/** Painted view: a same-colour stroke hides hairline seams between neighbouring fills. */
export const SEAM_PX = 0.6;

export function fontPx(result: PbnResult, style: PbnStyle, fit: number): number {
  const ppm = result.px_per_mm;
  return Math.min(style.font_mm * ppm, Math.max(fit, MIN_FONT_MM * ppm));
}

/** One combined path per palette colour (regions never overlap, so a nonzero fill holds). */
export function pathsByColor(result: PbnResult): string[] {
  const parts: string[][] = result.palette.map(() => []);
  for (const r of result.regions) parts[r.c]?.push(r.d);
  return parts.map((p) => p.join(""));
}
