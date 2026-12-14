/** Mirrors backend/stencil/params.py `Adjust`: photo adjustments before separation. */
export interface Adjust {
  /** Clockwise quarter turns. */
  rotate: 0 | 90 | 180 | 270;
  /** Left-right, after turning. */
  mirror: boolean;
  /** Degrees clockwise, -45..45; the corners are cropped off. */
  straighten: number;
  /** x, y, w, h as fractions of the straightened picture; null = all of it. */
  crop: [number, number, number, number] | null;
  /** -1..1 */
  brightness: number;
  /** -1..1 */
  contrast: number;
  /** 0.2..5, 1 = neutral; above 1 brightens the mid-tones. */
  gamma: number;
}

export const DEFAULT_ADJUST: Adjust = {
  rotate: 0,
  mirror: false,
  straighten: 0,
  crop: null,
  brightness: 0,
  contrast: 0,
  gamma: 1,
};

/** Mirrors backend/stencil/params.py `Stroke`: a brush stroke in source-photo pixels. */
export interface Stroke {
  kind: "keep" | "remove" | "cut" | "card" | "flip";
  /** Brush radius, source px. */
  r: number;
  pts: [number, number][];
}

/** Mirrors `Background`: keep / remove marks; later strokes win. */
export interface Background {
  strokes: Stroke[];
  /** card: no layer paints the removed background; base: layer 1 paints it. */
  fill: "card" | "base";
}

export const DEFAULT_BACKGROUND: Background = { strokes: [], fill: "card" };

/**
 * Mirrors `Edit`: a hand edit of one layer after cleanup, before bridging. cut / card strokes force
 * cut or card; flip (a click) turns the region under it over (never card touching the edge).
 */
export interface Edit {
  layer: number;
  stroke: Stroke;
}

/** Mirrors backend/stencil/params.py `Params`. All lengths in mm. */
export interface Params {
  width_mm: number;
  margin_mm: number;
  mode: "photo" | "graphic";
  num_layers: number;
  tone_cuts: number[] | null;
  pre_blur_mm: number;
  smooth_mm: number;
  min_cut_mm: number;
  min_wall_mm: number;
  speck_mm2: number;
  bridge_mm: number;
  bridges_per_island: number;
  bridge_hide_bias: number;
  curve_smoothness: number;
  substrate_color: string;
  layer_colors: string[] | null;
  layers_enabled: boolean[] | null;
  layers_inverted: boolean[] | null;
  /** Export a touch-up sheet for each layer whose bridges show (export and warnings only). */
  touchup_sheets: boolean;
  /** Processing resolution (long side, px) — used for both preview and export. */
  preview_max_px: number;
  adjust: Adjust;
  background: Background;
  edits: Edit[];
}

export const DEFAULT_PARAMS: Params = {
  width_mm: 250,
  margin_mm: 15,
  mode: "photo",
  num_layers: 4,
  tone_cuts: null,
  pre_blur_mm: 0.5,
  smooth_mm: 0.5,
  min_cut_mm: 1.5,
  min_wall_mm: 2.0,
  speck_mm2: 3.0,
  bridge_mm: 2.0,
  bridges_per_island: 1,
  bridge_hide_bias: 6,
  curve_smoothness: 1.0,
  substrate_color: "#ffffff",
  layer_colors: null,
  layers_enabled: null,
  layers_inverted: null,
  touchup_sheets: true,
  preview_max_px: 1500,
  adjust: DEFAULT_ADJUST,
  background: DEFAULT_BACKGROUND,
  edits: [],
};

/** Mirrors pipeline.LayerResult. All `_d` strings are SVG path data in sheet mm coords. */
export interface LayerResult {
  index: number;
  color: string;
  enabled: boolean;
  inverted: boolean;
  paint_d: string;
  bridges_d: string;
  visible_bridges_d: string;
  islands_found: number;
  islands_bridged: number;
  visible_bridge_mm2: number;
  cut_area_mm2: number;
  /** Touch-up sheet holes: the visible bridges, grown a little ("" when no bridge shows). */
  touchup_d: string;
  touchup_mm2: number;
}

/** Mirrors pipeline.ProcessResult. */
export interface ProcessResult {
  image_w_mm: number;
  image_h_mm: number;
  margin_mm: number;
  sheet_w_mm: number;
  sheet_h_mm: number;
  px_per_mm: number;
  tone_cuts: number[];
  auto_colors: string[];
  layers: LayerResult[];
  warnings: string[];
  timing_ms: Record<string, number>;
  /** off (no marks), need_both (only one kind marked) or removed. */
  background_status: "off" | "need_both" | "removed";
  /** Share of the picture removed, %. */
  background_pct: number;
  /** Outline of the removed area, sheet mm. */
  background_d: string;
}

export interface UploadResult {
  image_id: string;
  width_px: number;
  height_px: number;
}

export interface LoadedImage extends UploadResult {
  name: string;
}

/** Mirrors backend/stencil/params.py `PrintOptions` (print PDF layout). Lengths in mm. */
export interface PrintOptions {
  paper: "a4" | "letter" | "a3" | "tabloid";
  orientation: "auto" | "portrait" | "landscape";
  page_margin_mm: number;
  overlap_mm: number;
  ink_saver: boolean;
}

export const DEFAULT_PRINT: PrintOptions = {
  paper: "a4",
  orientation: "auto",
  page_margin_mm: 8,
  overlap_mm: 10,
  ink_saver: false,
};
