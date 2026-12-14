/**
 * Photo adjustment geometry, mirroring backend/stencil/adjust.py: quarter turns (clockwise), mirror,
 * straighten (clockwise degrees, cropped to the largest upright rectangle), crop (fractions of the
 * straightened picture). Lengths are in source pixels; the server applies the same maths.
 */
import { DEFAULT_ADJUST, type Adjust } from "./types";

type Crop = [number, number, number, number];

/** Largest-area upright rectangle inside a w × h rectangle rotated by `deg`. */
export function inscribed(w: number, h: number, deg: number): [number, number] {
  if (w <= 0 || h <= 0) return [0, 0];
  const a = (deg * Math.PI) / 180;
  const sin = Math.abs(Math.sin(a));
  const cos = Math.abs(Math.cos(a));
  if (sin < 1e-12) return [w, h];
  const [long, short] = w >= h ? [w, h] : [h, w];
  if (short <= 2 * sin * cos * long || Math.abs(sin - cos) < 1e-10) {
    const x = 0.5 * short;
    return w >= h ? [x / sin, x / cos] : [x / cos, x / sin];
  }
  const cos2 = cos * cos - sin * sin;
  return [(w * cos - h * sin) / cos2, (h * cos - w * sin) / cos2];
}

/** Size of the straightened picture (before cropping), in source pixels. */
export function straightenedSize(w: number, h: number, a: Adjust): [number, number] {
  const turned = a.rotate === 90 || a.rotate === 270 ? [h, w] : [w, h];
  return inscribed(turned[0], turned[1], a.straighten);
}

/** Size of the adjusted picture (after cropping), in source pixels. */
export function adjustedSize(w: number, h: number, a: Adjust): [number, number] {
  const [sw, sh] = straightenedSize(w, h, a);
  const c = a.crop ?? [0, 0, 1, 1];
  return [sw * c[2], sh * c[3]];
}

export const isDefaultAdjust = (a: Adjust) => JSON.stringify(a) === JSON.stringify(DEFAULT_ADJUST);
export const hasTones = (a: Adjust) => a.brightness !== 0 || a.contrast !== 0 || a.gamma !== 1;

/**
 * Turn a quarter turn clockwise (dir 1) or anticlockwise (-1). The picture as shown turns as a
 * whole, so the crop turns with it (the straightened frame's size swaps exactly).
 */
export function turn(a: Adjust, dir: 1 | -1): Adjust {
  const rotate = ((((a.rotate + dir * 90) % 360) + 360) % 360) as Adjust["rotate"];
  let crop: Crop | null = a.crop;
  if (crop) {
    const [x, y, w, h] = crop;
    crop = dir === 1 ? [1 - (y + h), x, h, w] : [y, 1 - (x + w), h, w];
  }
  return { ...a, rotate, crop: crop && clampCrop(crop) };
}

/**
 * Mirror the picture as shown. Mirroring happens before straightening, so the angle flips sign
 * to keep the picture's look; the crop flips with it.
 */
export function mirror(a: Adjust): Adjust {
  const crop = a.crop ? clampCrop([1 - a.crop[0] - a.crop[2], a.crop[1], a.crop[2], a.crop[3]]) : null;
  return { ...a, mirror: !a.mirror, straighten: a.straighten === 0 ? 0 : -a.straighten, crop };
}

export const MIN_CROP = 0.02;

/** Keep a crop inside the picture and at least MIN_CROP wide and high; full frame → null. */
export function clampCrop(c: Crop): Crop | null {
  let [x, y, w, h] = c.map((v) => (Number.isFinite(v) ? v : 0)) as Crop;
  w = Math.min(1, Math.max(MIN_CROP, w));
  h = Math.min(1, Math.max(MIN_CROP, h));
  x = Math.min(1 - w, Math.max(0, x));
  y = Math.min(1 - h, Math.max(0, y));
  const r = (v: number) => Math.round(v * 1e4) / 1e4;
  const out: Crop = [r(x), r(y), r(w), r(h)];
  if (out[2] > 1 - out[0]) out[2] = r(1 - out[0]);
  if (out[3] > 1 - out[1]) out[3] = r(1 - out[1]);
  return out[0] === 0 && out[1] === 0 && out[2] === 1 && out[3] === 1 ? null : out;
}
