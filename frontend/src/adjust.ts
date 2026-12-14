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

/** 2D affine in SVG order: x' = a·x + c·y + e, y' = b·x + d·y + f. */
export type Mat = [number, number, number, number, number, number];

const IDENT: Mat = [1, 0, 0, 1, 0, 0];
/** m2 ∘ m1 (apply m1 first). */
export function compose(m2: Mat, m1: Mat): Mat {
  const [a2, b2, c2, d2, e2, f2] = m2;
  const [a1, b1, c1, d1, e1, f1] = m1;
  return [
    a2 * a1 + c2 * b1, b2 * a1 + d2 * b1,
    a2 * c1 + c2 * d1, b2 * c1 + d2 * d1,
    a2 * e1 + c2 * f1 + e2, b2 * e1 + d2 * f1 + f2,
  ];
}
export function invert(m: Mat): Mat {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}
export const apply = (m: Mat, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
/** Length scale of a similarity. */
export const matScale = (m: Mat) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
const T = (x: number, y: number): Mat => [1, 0, 0, 1, x, y];
const S = (x: number, y: number): Mat => [x, 0, 0, y, 0, 0];

/**
 * Source-photo px → fractions [0, 1]² of the adjusted picture: the same map the server uses
 * (backend/stencil/adjust.py plan_geometry), without its pixel rounding.
 */
export function sourceToUnit(w: number, h: number, a: Adjust): Mat {
  const k = (a.rotate / 90) % 4;
  let m: Mat = k === 1 ? [0, 1, -1, 0, h, 0] : k === 2 ? [-1, 0, 0, -1, w, h] : k === 3 ? [0, -1, 1, 0, 0, w] : IDENT;
  const [w1, h1] = k % 2 ? [h, w] : [w, h];
  if (a.mirror) m = compose([-1, 0, 0, 1, w1, 0], m);
  const [wr, hr] = inscribed(w1, h1, a.straighten);
  if (a.straighten) {
    const t = (a.straighten * Math.PI) / 180;
    const rot: Mat = [Math.cos(t), Math.sin(t), -Math.sin(t), Math.cos(t), 0, 0];
    m = compose(T(wr / 2, hr / 2), compose(rot, compose(T(-w1 / 2, -h1 / 2), m)));
  }
  const [cx, cy, cw, ch] = a.crop ?? [0, 0, 1, 1];
  return compose(S(1 / (cw * wr), 1 / (ch * hr)), compose(T(-cx * wr, -cy * hr), m));
}

/** Source-photo px → sheet mm, for an image area `iw` × `ih` mm at (margin, margin). */
export function sourceToSheet(w: number, h: number, a: Adjust, margin: number, iw: number, ih: number): Mat {
  return compose([iw, 0, 0, ih, margin, margin], sourceToUnit(w, h, a));
}
