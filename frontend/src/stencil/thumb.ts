import type { ProcessResult } from "../types";

/** Long side of the saved stencil's picture in "My stencils", px (drawn at 2× for sharp screens). */
const THUMB_PX = 480;

/**
 * The finished stencil as a PNG, like the Composite tab: the substrate, then each enabled layer's
 * paint (and its touch-up fill) in spraying order. Paths are in sheet millimetres.
 */
export function renderThumb(
  result: ProcessResult,
  colors: string[],
  enabled: boolean[],
  substrate: string,
  touchup: boolean,
): Promise<Blob> {
  const { sheet_w_mm: w, sheet_h_mm: h } = result;
  const scale = THUMB_PX / Math.max(w, h);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.scale(scale, scale);
  ctx.fillStyle = substrate;
  ctx.fillRect(0, 0, w, h);
  result.layers.forEach((l, i) => {
    if (!enabled[i]) return;
    ctx.fillStyle = colors[i];
    if (l.paint_d) ctx.fill(new Path2D(l.paint_d), "evenodd");
    if (touchup && l.touchup_d) ctx.fill(new Path2D(l.touchup_d), "evenodd");
  });
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("could not draw the thumbnail"))), "image/png"),
  );
}
