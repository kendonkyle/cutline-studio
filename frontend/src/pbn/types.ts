/** Mirrors backend/pbn/params.py `Params`: everything that changes the regions. Lengths in mm. */
export interface PbnParams {
  width_mm: number;
  detail_px: number;
  num_colors: number;
  smooth_mm: number;
  min_area_mm2: number;
  min_width_mm: number;
  border_smoothing: number;
}

export const DEFAULT_PARAMS: PbnParams = {
  width_mm: 400,
  detail_px: 1200,
  num_colors: 16,
  smooth_mm: 1.0,
  min_area_mm2: 10,
  min_width_mm: 2.0,
  border_smoothing: 2,
};

/** Mirrors backend/pbn/params.py `Style`: drawn in the browser, sent along for export. */
export interface PbnStyle {
  line_mm: number;
  line_color: string;
  font_mm: number;
  tint: number;
  legend: boolean;
  palette: string[] | null;
}

export const DEFAULT_STYLE: PbnStyle = {
  line_mm: 0.25,
  line_color: "#8c8c8c",
  font_mm: 3.0,
  tint: 0,
  legend: true,
  palette: null,
};

/** Mirrors pipeline.PaletteEntry. */
export interface PaletteEntry {
  number: number;
  color: string;
  area_pct: number;
  regions: number;
}

/** Mirrors pipeline.Region. Coordinates in processing px (the result's viewBox). */
export interface Region {
  /** palette index; the printed number is c + 1 */
  c: number;
  d: string;
  x: number;
  y: number;
  /** largest number font size (px) that fits inside the region */
  fit: number;
}

/** Mirrors pipeline.Result. */
export interface PbnResult {
  width_px: number;
  height_px: number;
  px_per_mm: number;
  image_w_mm: number;
  image_h_mm: number;
  palette: PaletteEntry[];
  regions: Region[];
  outline_d: string;
  warnings: string[];
  timing_ms: Record<string, number>;
}

export type ExportKind = "template" | "painted" | "palette" | "zip";
