/**
 * Mirrors the Cut File Maker API contract (docs/superpowers/specs/2026-11-16-cut-file-maker-design.md).
 * Dependency-free (also compiled by e2e/unit-raster.mjs).
 */
export type RGB = [number, number, number];

export interface Layer {
  color: RGB;
  stacked: boolean;
  visible: boolean;
}

export interface ProjectState {
  blur: number;
  edge_contrast: number;
  threshold: number;
  remove_speckles: number;
  rotations: number;
  background_color: RGB;
  /** bottom → top */
  layers: Layer[];
  /** blob hash; RGBA PNG: opaque red = background mark, opaque green = foreground mark, alpha 0 = none */
  marks: string | null;
  /** blob hash; RGBA PNG: alpha 255 = touchup pixel of that RGB */
  touchups: string | null;
}

export const DEFAULT_BACKGROUND: RGB = [241, 177, 193];
export const BLACK: RGB = [0, 0, 0];
export const WHITE: RGB = [255, 255, 255];

export const DEFAULT_STATE: ProjectState = {
  blur: 2,
  edge_contrast: 5,
  threshold: 0.35,
  remove_speckles: 5,
  rotations: 0,
  background_color: DEFAULT_BACKGROUND,
  layers: [
    { color: DEFAULT_BACKGROUND, stacked: true, visible: true },
    { color: WHITE, stacked: true, visible: true },
    { color: BLACK, stacked: true, visible: true },
  ],
  marks: null,
  touchups: null,
};

export interface ProjectSummary {
  id: string;
  name: string;
  created: string;
  updated: string;
  /** unrotated working image px */
  width: number;
  height: number;
}

export interface Project extends ProjectSummary {
  state: ProjectState;
}

export interface RenderLayer {
  color: RGB;
  stacked: boolean;
  visible: boolean;
  /** SVG path data in image px, absolute coords */
  d: string;
}

export interface RenderResult {
  /** rotated working image px */
  width: number;
  height: number;
  /** same order as state.layers (bottom → top) */
  layers: RenderLayer[];
  /** base64 PNG (RGB) of the palette composite before touchups */
  raster_png: string;
  mask_outline_d: string;
  timing_ms: Record<string, number>;
}

export interface MaskResult {
  /** base64 L PNG, 255 keep / 0 removed */
  mask_png: string | null;
  mask_outline_d: string;
}
