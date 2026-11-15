/**
 * Pure raster helpers on ImageData-shaped objects. Everything here is hard-edged: no anti-aliasing,
 * so painting never creates in-between colours (which would become stray layers).
 *
 * Dependency-free so e2e/unit-raster.mjs can compile and run it under plain Node
 * (where `ImageData` doesn't exist — see makeImage). Only encodePng/decodePng need a browser.
 */
import type { RGB } from "./types";

/** Structural ImageData (works for real ImageData and for Node test doubles). */
export interface Raster {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export type RGBA = [number, number, number, number];

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A new image; real ImageData in the browser, a plain object elsewhere. */
export function makeImage(width: number, height: number, data?: Uint8ClampedArray): ImageData {
  const buf = data ?? new Uint8ClampedArray(width * height * 4);
  if (typeof ImageData !== "undefined") return new ImageData(buf as Uint8ClampedArray<ArrayBuffer>, width, height);
  return { width, height, data: buf, colorSpace: "srgb" } as unknown as ImageData;
}

export const blankImage = (width: number, height: number) => makeImage(width, height);

export const cloneImage = (img: Raster) => makeImage(img.width, img.height, new Uint8ClampedArray(img.data));

/** True when no pixel has non-zero alpha. */
export function isEmpty(img: Raster): boolean {
  const d = img.data;
  for (let i = 3; i < d.length; i += 4) if (d[i] !== 0) return false;
  return true;
}

/**
 * Stamp one hard-edged disc centred at (cx, cy) (continuous image coords; pixel (i, j) covers
 * [i, i+1) × [j, j+1)). A pixel is set when its centre is within `radius`; the pixel containing the
 * centre is always set, so tiny radii still paint. Clipped to the image. Returns the touched rect.
 */
export function stampDisc(img: Raster, cx: number, cy: number, radius: number, rgba: RGBA): Rect | null {
  const { width: w, height: h, data } = img;
  const r = Math.max(0, radius);
  const r2 = r * r;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const put = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    data[i] = rgba[0];
    data[i + 1] = rgba[1];
    data[i + 2] = rgba[2];
    data[i + 3] = rgba[3];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  const y0 = Math.max(0, Math.ceil(cy - r - 0.5));
  const y1 = Math.min(h - 1, Math.floor(cy + r - 0.5));
  for (let y = y0; y <= y1; y++) {
    const dy = y + 0.5 - cy;
    const rem = r2 - dy * dy;
    if (rem < 0) continue;
    const half = Math.sqrt(rem);
    const x0 = Math.max(0, Math.ceil(cx - half - 0.5));
    const x1 = Math.min(w - 1, Math.floor(cx + half - 0.5));
    for (let x = x0; x <= x1; x++) put(x, y);
  }
  const px = Math.floor(cx), py = Math.floor(cy);
  if (px >= 0 && py >= 0 && px < w && py < h) put(px, py);
  return maxX < minX ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

export function unionRect(a: Rect | null, b: Rect | null): Rect | null {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/**
 * Hard-edged discs every ≤ 1 px along (x0,y0)→(x1,y1), clipped. `rgba[3] = 0` erases.
 * Returns the touched rect (null when entirely outside the image).
 */
export function stampLine(
  img: Raster, x0: number, y0: number, x1: number, y1: number, radius: number, rgba: RGBA,
): Rect | null {
  const len = Math.hypot(x1 - x0, y1 - y0);
  const n = Math.max(1, Math.ceil(len));
  let rect: Rect | null = null;
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    rect = unionRect(rect, stampDisc(img, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, rgba));
  }
  return rect;
}

/**
 * 4-connected scanline flood fill over the region of `composite` that has the seed pixel's colour,
 * writing `rgb` at alpha 255 into `target` (same size). Returns false (and writes nothing) when the
 * seed is outside the image or its colour already equals `rgb`.
 */
export function floodFill(target: Raster, composite: Raster, x: number, y: number, rgb: RGB): boolean {
  const { width: w, height: h } = composite;
  if (target.width !== w || target.height !== h) throw new Error("floodFill: size mismatch");
  const sx = Math.floor(x), sy = Math.floor(y);
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return false;
  const c = composite.data;
  const t = target.data;
  const si = (sy * w + sx) * 4;
  const sr = c[si], sg = c[si + 1], sb = c[si + 2], sa = c[si + 3];
  if (sr === rgb[0] && sg === rgb[1] && sb === rgb[2] && sa === 255) return false;
  const seen = new Uint8Array(w * h);
  const match = (p: number) => {
    if (seen[p]) return false;
    const i = p * 4;
    return c[i] === sr && c[i + 1] === sg && c[i + 2] === sb && c[i + 3] === sa;
  };
  const stack: number[] = [sx, sy];
  while (stack.length) {
    const py = stack.pop()!;
    const px0 = stack.pop()!;
    let lx = px0;
    const row = py * w;
    if (!match(row + lx)) continue;
    while (lx > 0 && match(row + lx - 1)) lx--;
    let up = false, down = false;
    for (let px = lx; px < w && match(row + px); px++) {
      const p = row + px;
      seen[p] = 1;
      const i = p * 4;
      t[i] = rgb[0];
      t[i + 1] = rgb[1];
      t[i + 2] = rgb[2];
      t[i + 3] = 255;
      if (py > 0) {
        const m = match(p - w);
        if (m && !up) stack.push(px, py - 1);
        up = m;
      }
      if (py < h - 1) {
        const m = match(p + w);
        if (m && !down) stack.push(px, py + 1);
        down = m;
      }
    }
  }
  return true;
}

/** `top` over `base` (same size). Our rasters are alpha 0/255, so this is a hard override. */
export function compositeOver(base: Raster, top: Raster): ImageData {
  const { width: w, height: h } = base;
  if (top.width !== w || top.height !== h) throw new Error("compositeOver: size mismatch");
  const out = new Uint8ClampedArray(base.data);
  const t = top.data;
  for (let i = 0; i < out.length; i += 4) {
    const a = t[i + 3];
    if (a === 0) continue;
    if (a === 255) {
      out[i] = t[i];
      out[i + 1] = t[i + 1];
      out[i + 2] = t[i + 2];
      out[i + 3] = 255;
    } else {
      const k = a / 255;
      out[i] = Math.round(t[i] * k + out[i] * (1 - k));
      out[i + 1] = Math.round(t[i + 1] * k + out[i + 1] * (1 - k));
      out[i + 2] = Math.round(t[i + 2] * k + out[i + 2] * (1 - k));
      out[i + 3] = Math.max(out[i + 3], a);
    }
  }
  return makeImage(w, h, out);
}

/** Unique RGB of pixels with alpha 255, in scan order of first appearance. */
export function usedColors(img: Raster): RGB[] {
  const d = img.data;
  const seen = new Set<number>();
  const out: RGB[] = [];
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] !== 255) continue;
    const key = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push([d[i], d[i + 1], d[i + 2]]);
  }
  return out;
}

/** Rotate 90° clockwise: source (x, y) → destination (H-1-y, x); result is H × W. */
export function rotateCW(img: Raster): ImageData {
  const { width: w, height: h, data: s } = img;
  const out = new Uint8ClampedArray(s.length);
  const nw = h;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const si = (y * w + x) * 4;
      const di = (x * nw + (h - 1 - y)) * 4;
      out[di] = s[si];
      out[di + 1] = s[si + 1];
      out[di + 2] = s[si + 2];
      out[di + 3] = s[si + 3];
    }
  }
  return makeImage(h, w, out);
}

// ---------------------------------------------------------------- browser-only (canvas) helpers

function canvas2d(w: number, h: number): { ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D; toBlob: () => Promise<Blob> } {
  if (typeof OffscreenCanvas !== "undefined") {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    return { ctx, toBlob: () => c.convertToBlob({ type: "image/png" }) };
  }
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  return {
    ctx,
    toBlob: () => new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("PNG encode failed"))), "image/png")),
  };
}

/** Lossless PNG of the raster (alpha-0 pixels lose their RGB, which is fine: alpha 0 = none). */
export async function encodePng(img: Raster): Promise<Blob> {
  const { ctx, toBlob } = canvas2d(img.width, img.height);
  ctx.putImageData(img instanceof ImageData ? img : makeImage(img.width, img.height, img.data), 0, 0);
  return toBlob();
}

export function base64ToBlob(b64: string, type = "image/png"): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

/** Decode a PNG (Blob or URL) to ImageData without colour management or premultiplication. */
export async function decodePng(src: Blob | string): Promise<ImageData> {
  const blob = typeof src === "string" ? await (await fetch(src)).blob() : src;
  const bmp = await createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  try {
    const { ctx } = canvas2d(bmp.width, bmp.height);
    ctx.drawImage(bmp, 0, 0);
    return ctx.getImageData(0, 0, bmp.width, bmp.height);
  } finally {
    bmp.close();
  }
}
