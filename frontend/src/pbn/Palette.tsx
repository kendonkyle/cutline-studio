import type { ExportKind, PaletteEntry } from "./types";

interface PaletteProps {
  palette: PaletteEntry[];
  colors: string[];
  overridden: boolean[];
  selected: number | null;
  onSelect: (i: number | null) => void;
  onColor: (i: number, color: string) => void;
  onResetColors: () => void;
}

export function Palette({ palette, colors, overridden, selected, onSelect, onColor, onResetColors }: PaletteProps) {
  const anyOverride = overridden.some(Boolean);
  return (
    <section className="panel pbn-palette">
      <header className="panel-head">
        <h2>Palette</h2>
        {anyOverride ? (
          <button className="small" onClick={onResetColors} title="Back to the colours picked from the image">
            Reset colours
          </button>
        ) : (
          <span className="muted">click to find on the picture</span>
        )}
      </header>
      {palette.length === 0 ? (
        <p className="muted pad">No colours yet.</p>
      ) : (
        <ul>
          {palette.map((e, i) => (
            <li key={e.number} className={selected === i ? "selected" : ""}>
              <label className="pbn-swatch" style={{ background: colors[i] }} title="Change this paint colour">
                <input type="color" value={colors[i]} aria-label={`Colour ${e.number}`}
                  onChange={(ev) => onColor(i, ev.target.value)} />
              </label>
              <button className="linklike pbn-entry" aria-pressed={selected === i}
                aria-label={`Show colour ${e.number}`}
                onClick={() => onSelect(selected === i ? null : i)}>
                <span className="pbn-number">{e.number}</span>
                <span className="pbn-hex">
                  {colors[i]}
                  {overridden[i] && <span className="muted" title={`Picked from the image: ${e.color}`}> · changed</span>}
                </span>
              </button>
              <span className="badge" title={`${e.area_pct.toFixed(1)}% of the picture`}>
                {e.regions} {e.regions === 1 ? "region" : "regions"} · {e.area_pct.toFixed(1)}%
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

interface DownloadsProps {
  canExport: boolean;
  exporting: ExportKind | null;
  legend: boolean;
  onDownload: (kind: ExportKind) => void;
}

export function Downloads({ canExport, exporting, legend, onDownload }: DownloadsProps) {
  const button = (kind: ExportKind, label: string, title: string) => (
    <button disabled={!canExport || exporting !== null} onClick={() => onDownload(kind)} title={title}>
      {exporting === kind ? "…" : label}
    </button>
  );
  return (
    <section className="panel pbn-downloads">
      <header className="panel-head">
        <h2>Download</h2>
        <span className="muted">real size, SVG</span>
      </header>
      <div className="pbn-download-grid">
        {button("template", "Template", `Outlines and numbers${legend ? " with the colour key" : ""}, to print or trace`)}
        {button("painted", "Painted", "The finished look, every region in its colour")}
        {button("palette", "Palette CSV", "Number, colour and coverage of each paint")}
      </div>
      <div className="panel-foot">
        <button className="primary" disabled={!canExport || exporting !== null} onClick={() => onDownload("zip")}>
          {exporting === "zip" ? "Preparing zip…" : "Download all (zip)"}
        </button>
      </div>
    </section>
  );
}
