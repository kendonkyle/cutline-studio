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
