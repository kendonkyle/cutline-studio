import type { RGB } from "./types";

/**
 * Touchup / background palette: 14 columns × 5 rows = 70 swatches.
 * 13 hues, each Lighter / Light / base / Dark / Darker, plus a grey column.
 * Shades are deterministic mixes of the base hue with white/black.
 */
export interface Swatch {
  name: string;
  rgb: RGB;
}

const HUES: [string, RGB][] = [
  ["Red", [229, 57, 53]],
  ["Deep Orange", [244, 81, 30]],
  ["Orange", [251, 140, 0]],
  ["Yellow", [253, 216, 53]],
  ["Lime Green", [124, 179, 66]],
  ["Green", [46, 160, 67]],
  ["Aquamarine", [38, 198, 166]],
  ["Sky Blue", [41, 182, 246]],
  ["Blue", [30, 99, 233]],
  ["Purple", [126, 60, 186]],
  ["Magenta", [216, 27, 158]],
  ["Pink", [240, 98, 146]],
  ["Brown", [121, 85, 72]],
];

const mix = (c: RGB, t: RGB, k: number): RGB =>
  c.map((v, i) => Math.round(v + (t[i] - v) * k)) as RGB;

const W: RGB = [255, 255, 255];
const K: RGB = [0, 0, 0];

/** Column-major: each hue's five shades are consecutive (lighter → darker). */
export const PALETTE: Swatch[] = [
  ...HUES.flatMap(([name, base]) => [
    { name: `Lighter ${name}`, rgb: mix(base, W, 0.6) },
    { name: `Light ${name}`, rgb: mix(base, W, 0.3) },
    { name, rgb: base },
    { name: `Dark ${name}`, rgb: mix(base, K, 0.25) },
    { name: `Darker ${name}`, rgb: mix(base, K, 0.5) },
  ]),
  { name: "White", rgb: [255, 255, 255] },
  { name: "Light Gray", rgb: [200, 200, 200] },
  { name: "Gray", rgb: [140, 140, 140] },
  { name: "Dark Gray", rgb: [80, 80, 80] },
  { name: "Black", rgb: [0, 0, 0] },
];

export const PALETTE_COLUMNS = 14;
export const PALETTE_ROWS = 5;

export const rgbEq = (a: RGB, b: RGB) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
export const rgbCss = (c: RGB) => `rgb(${c[0]},${c[1]},${c[2]})`;
export const rgbHex = (c: RGB) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");

/** Human name of a colour: palette name when it's a swatch, the default pink, else hex. */
export function colorName(c: RGB): string {
  const s = PALETTE.find((p) => rgbEq(p.rgb, c));
  if (s) return s.name;
  if (rgbEq(c, [241, 177, 193])) return "Background Pink";
  return rgbHex(c);
}
