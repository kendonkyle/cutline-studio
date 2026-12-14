import { useEffect, useRef, useState, type ReactNode } from "react";
import { adjustedSize, isDefaultAdjust, mirror, turn } from "../adjust";
import { PRESETS } from "../stencil/presets";
import type { SaveStatus } from "../stencil/StencilApp";
import { MAX_TEXT_CHARS, TEXT_FONTS, textLines, type TextOptions } from "../stencil/text";
import { DEFAULT_ADJUST, type Adjust, type LoadedImage, type Params, type ProcessResult } from "../types";

/** Background marks tool state (StencilApp). */
export interface MarkTools {
  marking: boolean;
  onMarking: (on: boolean) => void;
  tool: "keep" | "remove";
  onTool: (t: "keep" | "remove") => void;
  brushMm: number;
  onBrushMm: (mm: number) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onClear: () => void;
}

export const KEEP_COLOR = "#16a34a";
export const REMOVE_COLOR = "#e5262b";

interface SliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  decimals?: number;
  hint?: string;
  onChange: (v: number) => void;
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

export function Slider({ label, value, min, max, step, unit, decimals = 1, hint, onChange }: SliderProps) {
  const fmt = (v: number) => (decimals === 0 ? String(Math.round(v)) : v.toFixed(decimals));
  const [text, setText] = useState(fmt(value));
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(fmt(value));
  }, [value, editing, decimals]);

  const commit = (raw: string) => {
    const n = Number(raw);
    if (raw.trim() !== "" && Number.isFinite(n)) onChange(clamp(n, min, max));
  };

  return (
    <div className="slider" title={hint}>
      <div className="slider-head">
        <label>{label}</label>
        <span className="readout">
          <input
            type="text"
            inputMode="decimal"
            aria-label={`${label} value`}
            value={text}
            onFocus={() => setEditing(true)}
            onChange={(e) => {
              setText(e.target.value);
              commit(e.target.value);
            }}
            onBlur={() => {
              setEditing(false);
              setText(fmt(value));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
          />
          {unit && <span className="unit">{unit}</span>}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  );
}

export function Group({ title, children, defaultOpen = true }: { title: string; children: ReactNode; defaultOpen?: boolean }) {
  return (
    <details className="group" open={defaultOpen}>
      <summary>{title}</summary>
      <div className="group-body">{children}</div>
    </details>
  );
}

function evenCuts(n: number): number[] {
  return Array.from({ length: n - 1 }, (_, j) => (j + 1) / n);
}

interface ControlsProps {
  params: Params;
  image: LoadedImage | null;
  result: ProcessResult | null;
  onChange: (patch: Partial<Params>) => void;
  onReset: () => void;
  onOpenFile: (file: File) => void;
  /** Id of the preset the current settings match, or null. */
  activePreset: string | null;
  onPreset: (id: string) => void;
  /** Crop editor showing on the Original tab. */
  cropping: boolean;
  onCropping: (on: boolean) => void;
  marks: MarkTools;
  /** Make a text stencil (draws the text, then opens it like a photo). */
  onText: (o: TextOptions) => void;
  /** Autosave state of the open stencil (null: nothing to say yet). */
  saveStatus: SaveStatus | null;
  onRename: (name: string) => void;
  /** Opens "My stencils". */
  onProjects: () => void;
}

const SAVE_TEXT: Record<SaveStatus, string> = { saved: "Saved", saving: "Saving…", error: "Not saved" };
const SAVE_TITLE: Record<SaveStatus, string> = {
  saved: "Saved on this computer: find it again under My stencils",
  saving: "Saving your changes…",
  error: "Autosave failed; it tries again on your next change",
};

/** The stencil's name: edit and press Enter (or click away) to rename; Escape undoes. */
function NameField({ name, onRename }: { name: string; onRename: (name: string) => void }) {
  const [draft, setDraft] = useState(name);
  const cancelRef = useRef(false);
  useEffect(() => setDraft(name), [name]);
  const commit = () => {
    const next = draft.trim();
    if (cancelRef.current || !next) {
      cancelRef.current = false;
      setDraft(name);
    } else if (next !== name) onRename(next);
  };
  return (
    <input className="name-input" aria-label="Stencil name" value={draft} maxLength={200} title="Rename this stencil"
      onChange={(e) => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape") {
          cancelRef.current = true;
          e.currentTarget.blur();
        }
      }} />
  );
}

export function Controls({
  params, image, result, onChange, onReset, onOpenFile, activePreset, onPreset, cropping, onCropping, marks, onText,
  saveStatus, onRename, onProjects,
}: ControlsProps) {
  const [textOpen, setTextOpen] = useState(false);
  const [text, setText] = useState("");
  const [fontId, setFontId] = useState(TEXT_FONTS[0].id);
  const [spacing, setSpacing] = useState(0.05);
  const p = params;
  const adj = p.adjust;
  const setAdjust = (patch: Partial<Adjust>) => onChange({ adjust: { ...adj, ...patch } });
  const nCuts = p.num_layers - 1;
  const resultCuts = result && result.tone_cuts.length === nCuts ? result.tone_cuts : null;
  const cuts = p.tone_cuts && p.tone_cuts.length === nCuts ? p.tone_cuts : resultCuts ?? evenCuts(p.num_layers);

  const setCut = (i: number, v: number) => {
    const next = [...cuts];
    const lo = i > 0 ? next[i - 1] + 0.005 : 0;
    const hi = i < next.length - 1 ? next[i + 1] - 0.005 : 1;
    next[i] = clamp(v, lo, hi);
    onChange({ tone_cuts: next });
  };

  const [aw, ah] = image ? adjustedSize(image.width_px, image.height_px, adj) : [1, 1];
  const heightMm = image ? (p.width_mm * ah) / aw : null;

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
          <button className="side-button" onClick={onProjects} title="Open a stencil you made before">
            My stencils…
          </button>
          <button className={`side-button ${textOpen ? "active" : ""}`} aria-expanded={textOpen}
            onClick={() => setTextOpen((o) => !o)} title="Make a stencil of some text">
            {textOpen ? "Close text" : "Text…"}
          </button>
          {textOpen && (
            <div className="text-form">
              <textarea aria-label="Stencil text" rows={3} maxLength={MAX_TEXT_CHARS} value={text}
                placeholder="Type the text (Enter for a new line)" onChange={(e) => setText(e.target.value)} />
              <div className="field-row">
                <label htmlFor="text-font">Font</label>
                <select id="text-font" value={fontId} onChange={(e) => setFontId(e.target.value)}>
                  {TEXT_FONTS.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </div>
              <Slider label="Letter spacing" unit="em" value={spacing} min={-0.05} max={0.5} step={0.01} decimals={2}
                hint="Extra space between letters: more space gives sturdier card between them" onChange={setSpacing} />
              <button className="primary" disabled={!textLines(text).length}
                onClick={() => onText({ text, font: TEXT_FONTS.find((f) => f.id === fontId)!, spacing })}>
                Create text stencil
              </button>
              <p className="hint">
                One black-and-white sheet. Closed letter centres (A, O, R…) get bridges; set the width
                above.
              </p>
            </div>
          )}
          {image && (
            <div className="meta">
              <div className="name-row">
                <NameField name={image.name} onRename={onRename} />
                <span className="save-status" data-status={saveStatus ?? "none"} aria-live="polite"
                  title={saveStatus ? SAVE_TITLE[saveStatus] : undefined}>
                  {saveStatus ? SAVE_TEXT[saveStatus] : ""}
                </span>
              </div>
              <div>
                {image.width_px} × {image.height_px} px
              </div>
            </div>
          )}
          <Slider label="Width" unit="mm" value={p.width_mm} min={20} max={1000} step={1} decimals={0}
            hint="Physical width of the image area" onChange={(v) => onChange({ width_mm: v })} />
          <Slider label="Margin" unit="mm" value={p.margin_mm} min={5} max={50} step={1} decimals={0}
            hint="Card border around the image; holds the registration marks" onChange={(v) => onChange({ margin_mm: v })} />
          <Slider label="Detail" unit="px" value={p.preview_max_px} min={1000} max={4000} step={250} decimals={0}
            hint="Processing resolution (long side) for both preview and export. Higher = finer detail, slower."
            onChange={(v) => onChange({ preview_max_px: Math.round(v) })} />
          {heightMm !== null && (
            <div className="meta">
              Image {p.width_mm.toFixed(0)} × {heightMm.toFixed(0)} mm · Sheet{" "}
              {(p.width_mm + 2 * p.margin_mm).toFixed(0)} × {(heightMm + 2 * p.margin_mm).toFixed(0)} mm
            </div>
          )}
        </Group>

        <Group title="Photo">
          <div className="button-row" role="group" aria-label="Turn and mirror">
            <button disabled={!image} onClick={() => onChange({ adjust: turn(adj, -1) })} aria-label="Rotate left"
              title="Turn a quarter turn anticlockwise">
              ↺ Left
            </button>
            <button disabled={!image} onClick={() => onChange({ adjust: turn(adj, 1) })} aria-label="Rotate right"
              title="Turn a quarter turn clockwise">
              ↻ Right
            </button>
            <button disabled={!image} className={adj.mirror ? "active" : ""} aria-pressed={adj.mirror}
              onClick={() => onChange({ adjust: mirror(adj) })} title="Flip left to right">
              Mirror
            </button>
          </div>
          <Slider label="Straighten" unit="°" value={adj.straighten} min={-45} max={45} step={0.1}
            hint="Turn by a small angle (clockwise positive); the corners are cropped off"
            onChange={(v) => setAdjust({ straighten: v })} />
          <div className="button-row">
            <button disabled={!image} className={cropping ? "active" : ""} aria-pressed={cropping}
              onClick={() => onCropping(!cropping)} title="Drag the frame on the Original tab to crop">
              {cropping ? "Done cropping" : "Crop…"}
            </button>
            <button disabled={adj.crop === null} onClick={() => setAdjust({ crop: null })}>
              Reset crop
            </button>
          </div>
          <Slider label="Brightness" unit="%" value={Math.round(adj.brightness * 100)} min={-100} max={100} step={1}
            decimals={0} onChange={(v) => setAdjust({ brightness: v / 100 })} />
          <Slider label="Contrast" unit="%" value={Math.round(adj.contrast * 100)} min={-100} max={100} step={1}
            decimals={0} onChange={(v) => setAdjust({ contrast: v / 100 })} />
          <Slider label="Gamma" value={adj.gamma} min={0.2} max={3} step={0.05} decimals={2}
            hint="Above 1 brightens the mid-tones, below 1 darkens them" onChange={(v) => setAdjust({ gamma: v })} />
          <button className="small" disabled={isDefaultAdjust(adj)}
            onClick={() => { onCropping(false); onChange({ adjust: DEFAULT_ADJUST }); }}>
            Reset photo
          </button>
        </Group>

        <Group title="Background">
          <div className="button-row">
            <button disabled={!image} className={marks.marking ? "active" : ""} aria-pressed={marks.marking}
              onClick={() => marks.onMarking(!marks.marking)}
              title="Paint on the Original tab: green on what to keep, red on what to remove">
              {marks.marking ? "Done marking" : "Mark background…"}
            </button>
          </div>
          <div className="segmented" role="radiogroup" aria-label="Brush">
            {(["keep", "remove"] as const).map((t) => (
              <button key={t} role="radio" aria-checked={marks.tool === t} className={marks.tool === t ? "active" : ""}
                onClick={() => {
                  marks.onTool(t);
                  if (!marks.marking && image) marks.onMarking(true);
                }}>
                <i className="dot" style={{ background: t === "keep" ? KEEP_COLOR : REMOVE_COLOR }} />
                {t === "keep" ? "Keep" : "Remove"}
              </button>
            ))}
          </div>
          <Slider label="Brush" unit="mm" value={marks.brushMm} min={0.5} max={30} step={0.5}
            hint="Brush radius on the sheet" onChange={marks.onBrushMm} />
          <div className="button-row">
            <button disabled={!marks.canUndo} onClick={marks.onUndo} title="Undo (Ctrl/⌘ Z)">Undo</button>
            <button disabled={!marks.canRedo} onClick={marks.onRedo} title="Redo (Shift Ctrl/⌘ Z)">Redo</button>
            <button disabled={p.background.strokes.length === 0} onClick={marks.onClear}>Clear marks</button>
          </div>
          <div className="field">
            <label>Removed background</label>
            <div className="segmented" role="radiogroup" aria-label="Removed background">
              {(["card", "base"] as const).map((f) => (
                <button key={f} role="radio" aria-checked={p.background.fill === f}
                  className={p.background.fill === f ? "active" : ""}
                  title={f === "card" ? "No layer paints it: the surface shows" : "Layer 1 paints it; the other layers leave it"}
                  onClick={() => onChange({ background: { ...p.background, fill: f } })}>
                  {f === "card" ? "Unpainted" : "Layer 1 colour"}
                </button>
              ))}
            </div>
          </div>
          <p className="hint bg-status" data-status={result?.background_status ?? "off"}>
            {!p.background.strokes.length
              ? "Paint a stroke on the subject (Keep) and one on the background (Remove)."
              : result?.background_status === "removed"
                ? `Removed ${result.background_pct.toFixed(0)} % of the picture. Add strokes where it went wrong.`
                : result?.background_status === "need_both"
                  ? "Now mark the other kind too: nothing is removed until both are marked."
                  : "Working…"}
          </p>
        </Group>

        <Group title="Start from">
          <div className="preset-grid" role="group" aria-label="Presets">
            {PRESETS.map((pr) => (
              <button key={pr.id} className={activePreset === pr.id ? "active" : ""} aria-pressed={activePreset === pr.id}
                title={pr.hint} onClick={() => onPreset(pr.id)}>
                {pr.label}
              </button>
            ))}
          </div>
          <p className="hint">
            {PRESETS.find((pr) => pr.id === activePreset)?.hint ??
              "Pick a starting point, then fine-tune below. Size and detail are kept."}
          </p>
        </Group>

        <Group title="Separation">
          <div className="field">
            <label>Mode</label>
            <div className="segmented" role="radiogroup" aria-label="Mode">
              {(["photo", "graphic"] as const).map((m) => (
                <button
                  key={m}
                  role="radio"
                  aria-checked={p.mode === m}
                  className={p.mode === m ? "active" : ""}
                  onClick={() => p.mode !== m && onChange({ mode: m, tone_cuts: null })}
                >
                  {m === "photo" ? "Photo" : "Graphic"}
                </button>
              ))}
            </div>
          </div>
          <Slider label="Layers" value={p.num_layers} min={2} max={8} step={1} decimals={0}
            onChange={(v) => v !== p.num_layers && onChange({ num_layers: v, tone_cuts: null })} />
          {p.mode === "photo" && (
            <div className="tone-cuts">
              <div className="field-row">
                <label>Tone cuts</label>
                <button className="small" disabled={p.tone_cuts === null} onClick={() => onChange({ tone_cuts: null })}
                  title="Use automatic (equal-area) tone boundaries">
                  Auto
                </button>
              </div>
              {cuts.map((c, i) => (
                <Slider key={`${p.num_layers}-${i}`} label={`Cut ${i + 1}`} unit="%" value={Math.round(c * 1000) / 10}
                  min={0} max={100} step={0.5} decimals={1} onChange={(v) => setCut(i, v / 100)} />
              ))}
            </div>
          )}
          <Slider label="Pre-blur" unit="mm" value={p.pre_blur_mm} min={0} max={5} step={0.1}
            hint="Blur before separation; reduces noise" onChange={(v) => onChange({ pre_blur_mm: v })} />
        </Group>

        <Group title="Cleanup">
          <Slider label="Smooth edges" unit="mm" value={p.smooth_mm} min={0} max={5} step={0.1}
            onChange={(v) => onChange({ smooth_mm: v })} />
          <Slider label="Curve smoothness" value={p.curve_smoothness} min={0} max={1.334} step={0.01} decimals={2}
            hint="Potrace corner threshold: 0 = sharp polygons, 1.33 = very round" onChange={(v) => onChange({ curve_smoothness: v })} />
          <Slider label="Min cut width" unit="mm" value={p.min_cut_mm} min={0} max={10} step={0.1}
            hint="Thinner cut-outs are widened" onChange={(v) => onChange({ min_cut_mm: v })} />
          <Slider label="Min wall width" unit="mm" value={p.min_wall_mm} min={0} max={10} step={0.1}
            hint="Thinner card strips are cut away" onChange={(v) => onChange({ min_wall_mm: v })} />
          <Slider label="Speck size" unit="mm²" value={p.speck_mm2} min={0} max={100} step={0.5}
            hint="Paint specks and card holes smaller than this are removed" onChange={(v) => onChange({ speck_mm2: v })} />
        </Group>

        <Group title="Bridges">
          <Slider label="Bridge width" unit="mm" value={p.bridge_mm} min={0.5} max={10} step={0.1}
            onChange={(v) => onChange({ bridge_mm: v })} />
          <Slider label="Bridges per island" value={p.bridges_per_island} min={1} max={3} step={1} decimals={0}
            onChange={(v) => onChange({ bridges_per_island: v })} />
          <Slider label="Bridge hiding" value={p.bridge_hide_bias} min={1} max={50} step={1} decimals={0}
            hint="How much longer a bridge may detour to stay under a later (darker) layer. 1 = shortest bridges."
            onChange={(v) => onChange({ bridge_hide_bias: v })} />
          <label className="check-row" title="For each layer whose bridges show, an extra sheet with holes only where they show. Spray it right after its layer, in the same colour, to fill the gaps.">
            <input type="checkbox" checked={p.touchup_sheets} onChange={(e) => onChange({ touchup_sheets: e.target.checked })} />
            Touch-up sheets for visible bridges
          </label>
        </Group>

        <Group title="Colours">
          <div className="field-row">
            <label htmlFor="substrate">Substrate</label>
            <input id="substrate" type="color" value={p.substrate_color}
              onChange={(e) => onChange({ substrate_color: e.target.value })} />
          </div>
          <p className="hint">Layer colours are set in the layer list.</p>
        </Group>
      </div>
      <div className="sidebar-foot">
        <button onClick={onReset}>Reset to defaults</button>
      </div>
    </aside>
  );
}
