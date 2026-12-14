import { DEFAULT_PARAMS, type Params } from "../types";

/**
 * Starting points. A preset keeps the picture's size and resolution (width, margin, detail),
 * the substrate colour and the touch-up preference; everything else goes back to the defaults
 * plus the preset's values, with automatic tone cuts, no inverted layers and automatic colours
 * except the ones the preset sets.
 */
export interface Preset {
  id: string;
  label: string;
  hint: string;
  params: Partial<Params>;
  /** Layer on/off for the preset's layer count; omitted = all on. */
  enabled?: boolean[];
  /** Colour overrides by layer; undefined entries keep the automatic colour. */
  colors?: (string | undefined)[];
}

export const PRESETS: Preset[] = [
  {
    id: "single",
    label: "Single sheet",
    hint: "One black-and-white stencil: the picture split into light and dark, light left as the surface. Move Cut 1 to set the threshold.",
    params: { mode: "photo", num_layers: 2 },
    enabled: [false, true],
    colors: [undefined, "#111111"],
  },
  {
    id: "portrait",
    label: "Portrait",
    hint: "Three tones (highlights, mid-tones, shadows): a good start for faces and pets.",
    params: { mode: "photo", num_layers: 3, pre_blur_mm: 0.8, smooth_mm: 0.6, speck_mm2: 4 },
  },
  {
    id: "detailed",
    label: "Detailed",
    hint: "Five tones with finer cleanup, for larger stencils with more depth.",
    params: { mode: "photo", num_layers: 5, pre_blur_mm: 0.3, smooth_mm: 0.4, speck_mm2: 2, min_cut_mm: 1.2 },
  },
  {
    id: "logo",
    label: "Logo / graphic",
    hint: "Flat artwork: three colours picked from the image, with sharper corners.",
    params: { mode: "graphic", num_layers: 3, pre_blur_mm: 0.2, smooth_mm: 0.3, curve_smoothness: 0.6 },
  },
];

/** Params kept from the current state when a preset is applied. */
/** Kept by a preset: size, detail, substrate, and what belongs to the photo (adjustments, marks). */
const KEPT = ["width_mm", "margin_mm", "preview_max_px", "substrate_color", "touchup_sheets", "adjust", "background"] as const;

export function presetParams(preset: Preset, current: Params): Params {
  const kept = Object.fromEntries(KEPT.map((k) => [k, current[k]])) as Partial<Params>;
  return {
    ...DEFAULT_PARAMS,
    ...kept,
    ...preset.params,
    tone_cuts: null,
    layer_colors: null,
    layers_enabled: null,
    layers_inverted: null,
  };
}

/** The preset the current state matches exactly, or null once anything has been changed. */
export function matchingPreset(
  params: Params,
  enabled: (boolean | undefined)[],
  colors: (string | undefined)[],
): Preset | null {
  const n = params.num_layers;
  for (const preset of PRESETS) {
    const want = presetParams(preset, params);
    const same = (Object.keys(want) as (keyof Params)[]).every((k) => {
      if (k === "layers_inverted") return !(params.layers_inverted ?? []).some(Boolean);
      if (k === "layer_colors" || k === "layers_enabled") return true; // compared below
      return JSON.stringify(params[k]) === JSON.stringify(want[k]);
    });
    if (!same) continue;
    const okEnabled = Array.from({ length: n }, (_, i) => (enabled[i] ?? true) === (preset.enabled?.[i] ?? true)).every(Boolean);
    const okColors = Array.from({ length: n }, (_, i) => colors[i] === preset.colors?.[i]).every(Boolean);
    if (okEnabled && okColors) return preset;
  }
  return null;
}
