import type { SheetFormat } from "../api";
import type { LayerResult } from "../types";

export const FORMATS: { id: SheetFormat; label: string; hint: string }[] = [
  { id: "svg", label: "SVG, one per sheet", hint: "One SVG per sheet, in a zip. For ScanNCut, Cricut, Inkscape." },
  { id: "combined_svg", label: "SVG, all in one", hint: "One SVG, each sheet a named group with the same frame so they stay aligned. For Cricut Design Space, Silhouette Studio, CanvasWorkspace." },
  { id: "dxf", label: "DXF (laser, CNC)", hint: "R12 DXF in mm: cuts on layer CUT, outline on FRAME, marks on MARKS. Also for Silhouette Studio Basic." },
  { id: "png", label: "PNG", hint: "Black cut areas on white at the chosen DPI; prints at true size. For apps that trace images." },
];
export const DPIS = [150, 300, 600];

/** Short label for the per-sheet buttons. */
const short = (f: SheetFormat) => (f === "combined_svg" ? "SVG" : f.toUpperCase());

interface LayerListProps {
  layers: LayerResult[];
  colors: string[];
  enabled: boolean[];
  selected: number | null;
  exporting: string | null;
  canExport: boolean;
  /** Touch-up sheets on: layers whose bridges show get one. */
  touchup: boolean;
  /** Hand edits per layer. */
  editCounts: number[];
  onSelect: (i: number) => void;
  onColor: (i: number, color: string) => void;
  onToggle: (i: number, on: boolean) => void;
  onInvert: (i: number, on: boolean) => void;
  onDownload: (i: number) => void;
  onDownloadTouchup: (i: number) => void;
  onDownloadAll: () => void;
  format: SheetFormat;
  onFormat: (f: SheetFormat) => void;
  dpi: number;
  onDpi: (dpi: number) => void;
}

export function LayerList({
  layers, colors, enabled, selected, exporting, canExport, touchup, editCounts,
  onSelect, onColor, onToggle, onInvert, onDownload, onDownloadTouchup, onDownloadAll,
  format, onFormat, dpi, onDpi,
}: LayerListProps) {
  const fmt = short(format);
  const hint = FORMATS.find((f) => f.id === format)?.hint;
  return (
    <section className="panel layers">
      <header className="panel-head">
        <h2>Layers</h2>
        <span className="muted">spray top → bottom</span>
      </header>
      {layers.length === 0 ? (
        <p className="muted pad">No layers yet.</p>
      ) : (
        <ul>
          {layers.map((l, i) => {
            const visible = l.visible_bridge_mm2 > 0.0005;
            const unbridged = l.islands_found - l.islands_bridged;
            const fixed = visible && touchup && !!l.touchup_d;
            return (
              <li key={l.index} className={`${selected === i ? "selected" : ""} ${enabled[i] ? "" : "disabled"}`}>
                <input
                  type="checkbox"
                  checked={enabled[i]}
                  aria-label={`Enable layer ${i + 1}`}
                  title="Include this layer in composite and export"
                  onChange={(e) => onToggle(i, e.target.checked)}
                />
                <label className="swatch" style={{ background: colors[i] }} title="Layer colour">
                  <input type="color" value={colors[i]} onChange={(e) => onColor(i, e.target.value)} />
                </label>
                <button className="layer-name linklike" onClick={() => onSelect(i)} title="Show this layer">
                  Layer {i + 1}
                  {i === 0 && <span className="muted"> · lightest</span>}
                  {i === layers.length - 1 && i !== 0 && <span className="muted"> · darkest</span>}
                </button>
                <div className="badges">
                  {editCounts[i] > 0 && (
                    <span className="badge edited" title="Hand edits on this layer (Edit layer on its tab)">
                      {editCounts[i]} edit{editCounts[i] === 1 ? "" : "s"}
                    </span>
                  )}
                  {l.inverted && (
                    <span className="badge inv" title="Cut and card are swapped: you spray around the shapes">
                      inverted
                    </span>
                  )}
                  <span className="badge" title={`${l.islands_found} island(s) found, ${l.islands_bridged} bridged`}>
                    {l.islands_bridged}/{l.islands_found} bridged
                  </span>
                  {unbridged > 0 && (
                    <span className="badge bad" title="Islands that could not be bridged">{unbridged} unbridged</span>
                  )}
                  <span
                    className={`badge ${fixed ? "fix" : visible ? "bad" : "ok"}`}
                    title={
                      fixed
                        ? "Bridge area not covered by a later layer; its touch-up sheet fills it in"
                        : "Bridge area not covered by a later layer"
                    }
                  >
                    {visible
                      ? `${l.visible_bridge_mm2.toFixed(1)} mm² visible${fixed ? " · touch-up" : ""}`
                      : l.islands_found === 0
                        ? "no bridges needed"
                        : "bridges hidden"}
                  </span>
                  {fixed && (
                    <button
                      className="badge-button"
                      disabled={!canExport || exporting !== null}
                      onClick={() => onDownloadTouchup(i)}
                      aria-label={`Download layer ${i + 1} touch-up sheet`}
                      title={`Download this layer's touch-up sheet as ${fmt}`}
                    >
                      {exporting === `touchup-${i}` ? "…" : `Touch-up ${fmt}`}
                    </button>
                  )}
                </div>
                <div className="layer-actions">
                  <button
                    className={`small toggle ${l.inverted ? "on" : ""}`}
                    aria-pressed={l.inverted}
                    aria-label={`Invert layer ${i + 1}`}
                    onClick={() => onInvert(i, !l.inverted)}
                    title="Invert: keep the shapes as card and cut away the rest (spray around them)"
                  >
                    Invert
                  </button>
                  <button
                    className="small"
                    disabled={!canExport || exporting !== null}
                    onClick={() => onDownload(i)}
                    aria-label={`Download layer ${i + 1} as ${fmt}`}
                    title={`Download this layer as ${fmt}`}
                  >
                    {exporting === `layer-${i}` ? "…" : fmt}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="panel-foot export-foot">
        <div className="export-row">
          <label htmlFor="export-format">Format</label>
          <select id="export-format" value={format} onChange={(e) => onFormat(e.target.value as SheetFormat)}>
            {FORMATS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
          {format === "png" && (
            <select id="export-dpi" aria-label="PNG resolution" value={dpi} onChange={(e) => onDpi(Number(e.target.value))}>
              {DPIS.map((d) => (
                <option key={d} value={d}>
                  {d} dpi
                </option>
              ))}
            </select>
          )}
        </div>
        <p className="hint export-hint">{hint}</p>
        <button className="primary" disabled={!canExport || exporting !== null} onClick={onDownloadAll}>
          {exporting === "all"
            ? "Preparing…"
            : format === "combined_svg"
              ? "Download combined SVG"
              : format === "svg"
                ? "Download all (zip)"
                : `Download all ${fmt} (zip)`}
        </button>
      </div>
    </section>
  );
}
