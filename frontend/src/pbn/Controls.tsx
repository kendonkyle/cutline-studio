import { Group, Slider } from "../components/Controls";
import type { LoadedImage } from "../types";
import type { PbnParams, PbnStyle } from "./types";

const MARGIN_MM = 10; // backend/pbn/export.py MARGIN_MM

interface ControlsProps {
  params: PbnParams;
  style: PbnStyle;
  image: LoadedImage | null;
  onParams: (patch: Partial<PbnParams>) => void;
  onStyle: (patch: Partial<PbnStyle>) => void;
  onReset: () => void;
  onOpenFile: (file: File) => void;
}

export function Controls({ params: p, style: s, image, onParams, onStyle, onReset, onOpenFile }: ControlsProps) {
  const heightMm = image ? (p.width_mm * image.height_px) / image.width_px : null;
  return (
    <aside className="sidebar">
      <div className="sidebar-scroll">
        <Group title="Image & size">
          <label className="file-button">
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/bmp,image/tiff"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onOpenFile(f);
                e.target.value = "";
              }}
            />
            {image ? "Open another image…" : "Open image…"}
          </label>
          {image && (
            <div className="meta">
              <div className="filename" title={image.name}>{image.name}</div>
              <div>
                {image.width_px} × {image.height_px} px
              </div>
            </div>
          )}
          <Slider label="Width" unit="mm" value={p.width_mm} min={50} max={2000} step={10} decimals={0}
            hint="Printed width of the picture. Region limits below are measured at this size."
            onChange={(v) => onParams({ width_mm: v })} />
          <Slider label="Detail" unit="px" value={p.detail_px} min={400} max={2400} step={100} decimals={0}
            hint="Processing resolution (long side). Higher keeps finer shapes but is slower."
            onChange={(v) => onParams({ detail_px: Math.round(v) })} />
          {heightMm !== null && (
            <div className="meta">
              Picture {p.width_mm.toFixed(0)} × {heightMm.toFixed(0)} mm · Sheet{" "}
              {(p.width_mm + 2 * MARGIN_MM).toFixed(0)} × {(heightMm + 2 * MARGIN_MM).toFixed(0)} mm
              {s.legend ? " + colour key" : ""}
            </div>
          )}
        </Group>

        <Group title="Colours">
          <Slider label="Colours" value={p.num_colors} min={2} max={40} step={1} decimals={0}
            hint="How many paints. Colours that end up covering no region are dropped."
            onChange={(v) => onParams({ num_colors: Math.round(v) })} />
          <Slider label="Smoothing" unit="mm" value={p.smooth_mm} min={0} max={10} step={0.1}
            hint="Flattens texture (fur, grass, skin) before colours are picked, keeping edges. More = simpler areas."
            onChange={(v) => onParams({ smooth_mm: v })} />
        </Group>

        <Group title="Regions">
          <Slider label="Min region size" unit="mm²" value={p.min_area_mm2} min={1} max={200} step={1} decimals={0}
            hint="Smaller areas are merged into their neighbours"
            onChange={(v) => onParams({ min_area_mm2: v })} />
          <Slider label="Min region width" unit="mm" value={p.min_width_mm} min={0} max={10} step={0.1}
            hint="Areas narrower than this are merged (so every region fits a number); thinner slivers are trimmed off the rest"
            onChange={(v) => onParams({ min_width_mm: v })} />
          <Slider label="Outline smoothing" value={p.border_smoothing} min={0} max={6} step={1} decimals={0}
            hint="0 follows the pixels exactly; higher values give rounder outlines"
            onChange={(v) => onParams({ border_smoothing: Math.round(v) })} />
        </Group>

        <Group title="Template style">
          <Slider label="Line width" unit="mm" value={s.line_mm} min={0.05} max={1} step={0.05} decimals={2}
            onChange={(v) => onStyle({ line_mm: v })} />
          <Slider label="Number size" unit="mm" value={s.font_mm} min={1} max={10} step={0.5}
            hint="Largest number size; numbers shrink to fit small regions (never below 1 mm)"
            onChange={(v) => onStyle({ font_mm: v })} />
          <Slider label="Colour hint" unit="%" value={Math.round(s.tint * 100)} min={0} max={100} step={5} decimals={0}
            hint="Tint each region with a pale version of its colour on the template"
            onChange={(v) => onStyle({ tint: v / 100 })} />
          <div className="field-row">
            <label htmlFor="pbn-line-color">Line & number colour</label>
            <input id="pbn-line-color" type="color" value={s.line_color}
              onChange={(e) => onStyle({ line_color: e.target.value })} />
          </div>
          <label className="pbn-check">
            <input type="checkbox" checked={s.legend} onChange={(e) => onStyle({ legend: e.target.checked })} />
            Colour key on the template
          </label>
        </Group>
      </div>
      <div className="sidebar-foot">
        <button onClick={onReset}>Reset to defaults</button>
      </div>
    </aside>
  );
}
