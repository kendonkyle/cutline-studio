import type { LayerResult } from "../types";

interface LayerListProps {
  layers: LayerResult[];
  colors: string[];
  enabled: boolean[];
  selected: number | null;
  exporting: string | null;
  canExport: boolean;
  /** Touch-up sheets on: layers whose bridges show get one. */
  touchup: boolean;
  onSelect: (i: number) => void;
  onColor: (i: number, color: string) => void;
  onToggle: (i: number, on: boolean) => void;
  onInvert: (i: number, on: boolean) => void;
  onDownload: (i: number) => void;
  onDownloadTouchup: (i: number) => void;
  onDownloadAll: () => void;
}

export function LayerList({
  layers, colors, enabled, selected, exporting, canExport, touchup,
  onSelect, onColor, onToggle, onInvert, onDownload, onDownloadTouchup, onDownloadAll,
}: LayerListProps) {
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
                      title="Download this layer's touch-up sheet as SVG"
                    >
                      {exporting === `touchup-${i}` ? "…" : "Touch-up SVG"}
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
                    title="Download this layer as SVG"
                  >
                    {exporting === `layer-${i}` ? "…" : "SVG"}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="panel-foot">
        <button className="primary" disabled={!canExport || exporting !== null} onClick={onDownloadAll}>
          {exporting === "all" ? "Preparing zip…" : "Download all (zip)"}
        </button>
      </div>
    </section>
  );
}
