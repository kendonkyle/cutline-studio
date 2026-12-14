import { PAPER_NAMES, type PageLayout } from "../printLayout";
import type { PrintOptions } from "../types";
import { Slider } from "./Controls";

interface PrintPanelProps {
  options: PrintOptions;
  onOptions: (patch: Partial<PrintOptions>) => void;
  /** Page grid for one sheet at the current size, or null before the first result. */
  layout: PageLayout | null;
  /** Number of sheets the PDF will contain (enabled layers). */
  sheets: number;
  showPages: boolean;
  onShowPages: (on: boolean) => void;
  canExport: boolean;
  exporting: boolean;
  onDownload: () => void;
}

const ORIENTATIONS: { id: PrintOptions["orientation"]; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "portrait", label: "Portrait" },
  { id: "landscape", label: "Landscape" },
];

/** Total pages in the PDF: a cover page plus every sheet's pages. */
export function pdfPageCount(layout: PageLayout, sheets: number): number {
  return 1 + sheets * layout.pages;
}

export function PrintPanel(props: PrintPanelProps) {
  const { options: o, onOptions, layout, sheets, showPages, onShowPages, canExport, exporting, onDownload } = props;
  const paper = PAPER_NAMES[o.paper];
  let summary = "Open an image to see the pages.";
  if (layout) {
    const per =
      layout.pages === 1
        ? `Each sheet fits on one ${paper} page (${layout.orientation}).`
        : `Each sheet takes ${layout.pages} ${paper} pages (${layout.orientation}, ${layout.rows} × ${layout.cols}).`;
    summary = `${per} ${pdfPageCount(layout, sheets)} pages with the cover.`;
  }
  return (
    <section className="panel print-panel">
      <header className="panel-head">
        <h2>Print (PDF)</h2>
        <span className="muted">true size</span>
      </header>
      <div className="print-body">
        <div className="field-row">
          <label htmlFor="print-paper">Paper</label>
          <select id="print-paper" value={o.paper} onChange={(e) => onOptions({ paper: e.target.value as PrintOptions["paper"] })}>
            {(Object.keys(PAPER_NAMES) as PrintOptions["paper"][]).map((p) => (
              <option key={p} value={p}>
                {PAPER_NAMES[p]}
              </option>
            ))}
          </select>
        </div>
        <div className="segmented" role="radiogroup" aria-label="Orientation">
          {ORIENTATIONS.map((r) => (
            <button key={r.id} role="radio" aria-checked={o.orientation === r.id} className={o.orientation === r.id ? "active" : ""}
              onClick={() => onOptions({ orientation: r.id })}>
              {r.label}
            </button>
          ))}
        </div>
        <Slider label="Overlap" unit="mm" value={o.overlap_mm} min={0} max={30} step={1} decimals={0}
          hint="How much neighbouring pages share when a sheet is split across pages"
          onChange={(v) => onOptions({ overlap_mm: v })} />
        <Slider label="Page margin" unit="mm" value={o.page_margin_mm} min={3} max={25} step={0.5}
          hint="Your printer's unprintable edge; nothing is printed there"
          onChange={(v) => onOptions({ page_margin_mm: v })} />
        <label className="check-row" title="Outline the cut areas instead of filling them with black">
          <input type="checkbox" checked={o.ink_saver} onChange={(e) => onOptions({ ink_saver: e.target.checked })} />
          Ink saver (outlines only)
        </label>
        <label className="check-row">
          <input type="checkbox" checked={showPages} onChange={(e) => onShowPages(e.target.checked)} />
          Show pages on the preview
        </label>
        <p className="hint print-summary" data-pages={layout ? pdfPageCount(layout, sheets) : undefined}>
          {summary}
        </p>
      </div>
      <div className="panel-foot">
        <button className="primary" disabled={!canExport || exporting} onClick={onDownload}>
          {exporting ? "Preparing PDF…" : "Download PDF"}
        </button>
      </div>
    </section>
  );
}
