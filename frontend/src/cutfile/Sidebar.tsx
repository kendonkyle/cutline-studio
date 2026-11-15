import type { ReactNode } from "react";
import { ColorPicker } from "./ColorPicker";
import { colorName, rgbCss, rgbEq } from "./palette";
import { Slider } from "./Slider";
import type { Layer, ProjectState, RenderResult, RGB } from "./types";

export type PhotoTool = "brush" | "fill" | "erase";
export type BgTool = "fg" | "bg" | "erase";

/** Edge Contrast slider mapping: displayed s = 200·(ec/200)^0.25, stored ec = 200·(s/200)^4. */
export const ecToSlider = (ec: number) => 200 * Math.pow(Math.max(0, ec) / 200, 0.25);
export const sliderToEc = (s: number) => Math.min(200, 200 * Math.pow(Math.max(0, s) / 200, 4));

function Disclosure({ title, open, onToggle, children }: { title: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <section className={`cut-disclosure ${open ? "open" : ""}`}>
      <button type="button" className="cut-disclosure-button" aria-expanded={open} onClick={onToggle}>
        <span className="cut-chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
        {title}
      </button>
      {open && <div className="cut-disclosure-body">{children}</div>}
    </section>
  );
}

function ToolButton({ label, active, onClick, icon, tone = "" }: { label: string; active: boolean; onClick: () => void; icon: string; tone?: string }) {
  return (
    <button type="button" className={`cut-tool ${tone} ${active ? "active" : ""}`} aria-pressed={active} onClick={onClick}>
      <span aria-hidden="true" className="cut-tool-icon">{icon}</span>
      {label}
    </button>
  );
}

interface PhotoSidebarProps {
  state: ProjectState;
  result: RenderResult | null;
  touchupsOpen: boolean;
  layersOpen: boolean;
  onToggleTouchups: () => void;
  onToggleLayers: () => void;
  tool: PhotoTool;
  onTool: (t: PhotoTool) => void;
  brushSize: number;
  onBrushSize: (v: number) => void;
  touchupColor: RGB;
  onTouchupColor: (c: RGB) => void;
  /** Colours that currently have a layer (shown with a heart). */
  usedColors: RGB[];
  onSlider: (key: "blur" | "edge_contrast" | "threshold" | "remove_speckles", v: number) => void;
  onRemoveBackground: () => void;
  onBackgroundColor: (c: RGB) => void;
  onEraseAllTouchups: () => void;
  canEraseAll: boolean;
  onMoveLayer: (index: number, dir: 1 | -1) => void;
  onToggleStacked: (index: number) => void;
  onToggleVisible: (index: number) => void;
  onHoverLayer: (index: number | null) => void;
  onDownload: () => void;
}

export function PhotoSidebar(p: PhotoSidebarProps) {
  const s = p.state;
  return (
    <aside className="sidebar cut-sidebar">
      <div className="sidebar-scroll cut-sidebar-scroll">
        <div className="cut-section">
          <Slider label="Blur" value={s.blur} min={0} max={6} step={0.1} decimals={1}
            hint="Smoothing before edge detection, in image px" onChange={(v) => p.onSlider("blur", v)} />
          <Slider label="Edge Contrast" value={ecToSlider(s.edge_contrast)} min={0} max={200} step={0.5} decimals={0}
            hint="Strength of the line enhancement" onChange={(v) => p.onSlider("edge_contrast", sliderToEc(v))} />
          <Slider label="Threshold" value={s.threshold} min={0} max={1} step={0.01} decimals={2}
            hint="Higher = more black" onChange={(v) => p.onSlider("threshold", v)} />
          <Slider label="Remove Speckles" value={s.remove_speckles} min={0} max={40} step={1} decimals={0}
            hint="Drop shapes up to this many px in area" onChange={(v) => p.onSlider("remove_speckles", v)} />
        </div>
        <div className="cut-section">
          <button type="button" className="cut-wide" onClick={p.onRemoveBackground}>Remove Background</button>
          {s.marks && (
            <div className="cut-field">
              <ColorPicker label="Background Color" value={s.background_color} used={p.usedColors}
                onChange={p.onBackgroundColor} />
            </div>
          )}
        </div>

        <Disclosure title="Touchups" open={p.touchupsOpen} onToggle={p.onToggleTouchups}>
          <div className="cut-tools" role="group" aria-label="Touchup tools">
            <ToolButton label="Paintbrush" icon="✎" active={p.tool === "brush"} onClick={() => p.onTool("brush")} />
            <ToolButton label="Fill" icon="◧" active={p.tool === "fill"} onClick={() => p.onTool("fill")} />
            <ToolButton label="Erase Touchups" icon="⌫" active={p.tool === "erase"} onClick={() => p.onTool("erase")} />
          </div>
          <Slider label="Brush Size" value={p.brushSize} min={1} max={30} step={1} onChange={p.onBrushSize} />
          <ColorPicker label="Touchup Color" value={p.touchupColor} used={p.usedColors} onChange={p.onTouchupColor} />
          <button type="button" className="cut-wide" disabled={!p.canEraseAll} onClick={p.onEraseAllTouchups}>
            Erase All Touchups
          </button>
          <p className="hint">Painting with a new colour adds a layer. Drag on the image to paint; hold Space to pan.</p>
        </Disclosure>

        <Disclosure title="Layers" open={p.layersOpen} onToggle={p.onToggleLayers}>
          <LayerList layers={s.layers} result={p.result} onMove={p.onMoveLayer} onToggleStacked={p.onToggleStacked}
            onToggleVisible={p.onToggleVisible} onHover={p.onHoverLayer} />
        </Disclosure>
      </div>
      <div className="sidebar-foot">
        <button type="button" className="primary" onClick={p.onDownload}>Download</button>
      </div>
    </aside>
  );
}

function LayerList({ layers, result, onMove, onToggleStacked, onToggleVisible, onHover }: {
  layers: Layer[];
  result: RenderResult | null;
  onMove: (index: number, dir: 1 | -1) => void;
  onToggleStacked: (index: number) => void;
  onToggleVisible: (index: number) => void;
  onHover: (index: number | null) => void;
}) {
  const n = layers.length;
  // Top → bottom.
  const order = layers.map((_, i) => n - 1 - i);
  return (
    <>
      <p className="hint">Top to bottom. Layered layers extend under the layers above; Inlay layers are just their colour.</p>
      <ul className="cut-layers" onMouseLeave={() => onHover(null)}>
        {order.map((i) => {
          const l = layers[i];
          const rl = result?.layers.find((r) => rgbEq(r.color, l.color));
          return (
            <li key={l.color.join(",")} className={`cut-layer ${l.visible ? "" : "is-hidden"}`}
              onMouseEnter={() => onHover(i)} onFocus={() => onHover(i)}>
              {result && rl?.d ? (
                <svg className="cut-layer-thumb" viewBox={`0 0 ${result.width} ${result.height}`} aria-hidden="true"
                  preserveAspectRatio="xMidYMid meet">
                  <path d={rl.d} fill={rgbCss(l.color)} fillRule="evenodd" />
                </svg>
              ) : (
                <span className="cut-layer-thumb cut-layer-thumb-empty" aria-hidden="true">
                  <span style={{ background: rgbCss(l.color) }} />
                </span>
              )}
              <div className="cut-layer-info">
                <span className="cut-layer-name">
                  <span className="cut-swatch-dot" style={{ background: rgbCss(l.color) }} aria-hidden="true" />
                  {colorName(l.color)}
                </span>
                <button type="button" className={`small cut-stack-toggle ${l.stacked ? "" : "inlay"}`}
                  title={l.stacked ? "Layered: extends under the layers above (click for Inlay)" : "Inlay: only this colour (click for Layered)"}
                  onClick={() => onToggleStacked(i)}>
                  {l.stacked ? "Layered" : "Inlay"}
                </button>
              </div>
              <div className="cut-layer-actions">
                <button type="button" className="small" aria-label="Move Up" title="Move Up" disabled={i === n - 1}
                  onClick={() => onMove(i, 1)}>▲</button>
                <button type="button" className="small" aria-label="Move Down" title="Move Down" disabled={i === 0}
                  onClick={() => onMove(i, -1)}>▼</button>
                <button type="button" className="small" aria-label={l.visible ? "Hide layer" : "Show layer"}
                  title={l.visible ? "Hide layer (also left out of the download)" : "Show layer"}
                  onClick={() => onToggleVisible(i)}>
                  {l.visible ? "◉" : "○"}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}

interface BackgroundSidebarProps {
  tool: BgTool;
  onTool: (t: BgTool) => void;
  brushSize: number;
  onBrushSize: (v: number) => void;
  onStartOver: () => void;
  canStartOver: boolean;
  onDone: () => void;
  maskBusy: boolean;
}

export function BackgroundSidebar(p: BackgroundSidebarProps) {
  return (
    <aside className="sidebar cut-sidebar">
      <div className="sidebar-scroll cut-sidebar-scroll">
        <div className="cut-section">
          <h2 className="cut-section-title">Remove Background</h2>
          <p className="cut-instructions">
            Mark part of the foreground and part of the background. The computer will try to find the boundary.
          </p>
          <div className="cut-tools" role="group" aria-label="Mark tools">
            <ToolButton label="Mark Foreground" icon="●" tone="tone-fg" active={p.tool === "fg"} onClick={() => p.onTool("fg")} />
            <ToolButton label="Mark Background" icon="●" tone="tone-bg" active={p.tool === "bg"} onClick={() => p.onTool("bg")} />
            <ToolButton label="Erase Marks" icon="⌫" active={p.tool === "erase"} onClick={() => p.onTool("erase")} />
          </div>
          <Slider label="Brush Size" value={p.brushSize} min={1} max={30} step={1} onChange={p.onBrushSize} />
          <p className="hint">
            <span className="cut-legend fg" /> foreground <span className="cut-legend bg" /> background
            {p.maskBusy && <span className="cut-inline-busy"> · finding boundary…</span>}
          </p>
        </div>
      </div>
      <div className="sidebar-foot cut-foot-row">
        <button type="button" disabled={!p.canStartOver} onClick={p.onStartOver}>Start Over</button>
        <button type="button" className="primary" onClick={p.onDone}>Done</button>
      </div>
    </aside>
  );
}
