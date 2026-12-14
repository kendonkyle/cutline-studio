import { useEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent } from "react";
import { CompareDivider, useSplitClip } from "../components/CompareSplit";
import type { LoadedImage } from "../types";
import { originalImageUrl } from "./api";
import { BASELINE_EM, FONT_FAMILY, SEAM_PX, fontPx, pathsByColor } from "./render";
import type { PbnResult, PbnStyle } from "./types";

export type PbnTab = "template" | "painted" | "compare" | "original";

const TABS: { id: PbnTab; label: string }[] = [
  { id: "template", label: "Template" },
  { id: "painted", label: "Painted" },
  { id: "compare", label: "Compare" },
  { id: "original", label: "Original" },
];

interface PreviewProps {
  tab: PbnTab;
  onTab: (t: PbnTab) => void;
  image: LoadedImage | null;
  result: PbnResult | null;
  style: PbnStyle;
  colors: string[];
  /** palette index to highlight, or null */
  selected: number | null;
  busy: boolean;
  lastMs: number | null;
  uploading: boolean;
  onOpenFile: (f: File) => void;
}

interface View {
  scale: number;
  tx: number;
  ty: number;
}
const IDENTITY: View = { scale: 1, tx: 0, ty: 0 };

export function Preview(props: PreviewProps) {
  const { tab, onTab, image, result, style, colors, selected, busy, lastMs, uploading, onOpenFile } = props;
  const [view, setView] = useState<View>(IDENTITY);
  const [dragOver, setDragOver] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<{ x: number; y: number; tx: number; ty: number; id: number } | null>(null);
  /** Compare view: split line position as a fraction of the viewport width (painted to its left). */
  const [split, setSplit] = useState(0.5);
  const paintedTopRef = useRef<SVGSVGElement>(null);

  useEffect(() => setView(IDENTITY), [image?.image_id]);

  // Wheel zoom about the cursor (non-passive so the page does not scroll).
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015));
      setView((v) => {
        const scale = Math.min(40, Math.max(0.2, v.scale * factor));
        const k = scale / v.scale;
        return { scale, tx: mx - (mx - v.tx) * k, ty: my - (my - v.ty) * k };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    panRef.current = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, id: e.pointerId };
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const p = panRef.current;
    if (!p || p.id !== e.pointerId) return;
    setView((v) => ({ ...v, tx: p.tx + e.clientX - p.x, ty: p.ty + e.clientY - p.y }));
  };
  const onPointerUp = (e: ReactPointerEvent) => {
    if (panRef.current?.id === e.pointerId) panRef.current = null;
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) onOpenFile(f);
  };

  const byColor = useMemo(() => (result ? pathsByColor(result) : []), [result]);
  const comparing = tab === "compare" && !!image && !!result;

  useSplitClip(viewportRef, paintedTopRef, comparing, split, [view, result]);

  const paintedSvg = (r: PbnResult, extra?: { className?: string; ref?: React.Ref<SVGSVGElement> }) => (
    <svg ref={extra?.ref} className={`sheet pbn-sheet ${extra?.className ?? ""}`} viewBox={`0 0 ${r.width_px} ${r.height_px}`}
      preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg" data-view="painted">
      {byColor.map((d, i) =>
        d ? <path key={i} d={d} fill={colors[i]} stroke={colors[i]} strokeWidth={SEAM_PX} strokeLinejoin="round" data-color={i} /> : null,
      )}
      {selected !== null && byColor[selected] && <Highlight result={r} d={byColor[selected]} color={colors[selected]} seam />}
    </svg>
  );

  const templateSvg = (r: PbnResult) => {
    const ppm = r.px_per_mm;
    return (
      <svg className="sheet pbn-sheet" viewBox={`0 0 ${r.width_px} ${r.height_px}`} preserveAspectRatio="xMidYMid meet"
        xmlns="http://www.w3.org/2000/svg" data-view="template">
        <rect x={0} y={0} width={r.width_px} height={r.height_px} fill="#ffffff" />
        {style.tint > 0 && (
          <g fillOpacity={style.tint}>
            {byColor.map((d, i) => (d ? <path key={i} d={d} fill={colors[i]} /> : null))}
          </g>
        )}
        {selected !== null && byColor[selected] && <Highlight result={r} d={byColor[selected]} color={colors[selected]} />}
        <path d={r.outline_d} fill="none" stroke={style.line_color} strokeWidth={style.line_mm * ppm}
          strokeLinejoin="round" strokeLinecap="round" />
        <g fontFamily={FONT_FAMILY} textAnchor="middle" fill={style.line_color} className="pbn-numbers">
          {r.regions.map((g, i) => {
            const size = fontPx(r, style, g.fit);
            return (
              <text key={i} x={g.x} y={+(g.y + BASELINE_EM * size).toFixed(3)} fontSize={+size.toFixed(3)}>
                {g.c + 1}
              </text>
            );
          })}
        </g>
      </svg>
    );
  };

  let content: React.ReactNode = null;
  if (!image) {
    content = (
      <div className="empty">
        <div className="empty-icon">⬚</div>
        <p>
          <strong>Drop an image here</strong> or use “Open image…”
        </p>
        <p className="muted">PNG or JPEG. The image is processed locally.</p>
      </div>
    );
  } else if (tab === "original") {
    content = <img className="original" src={originalImageUrl(image.image_id)} alt={image.name} draggable={false} />;
  } else if (!result) {
    content = <div className="empty muted">{uploading ? "Uploading…" : "Processing…"}</div>;
  } else if (tab === "painted") {
    content = paintedSvg(result);
  } else if (tab === "compare") {
    content = (
      <div className="compare-stack" data-view="compare">
        {templateSvg(result)}
        {paintedSvg(result, { className: "compare-top", ref: paintedTopRef })}
      </div>
    );
  } else {
    content = templateSvg(result);
  }

  return (
    <section className="preview">
      <div className="tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "active" : ""}
            onClick={() => onTab(t.id)}>
            {t.label}
          </button>
        ))}
        <div className="tabs-spacer" />
        {result && (
          <span className="status" title="Regions to paint · colours used">
            {result.regions.length} regions · {result.palette.length} colours
          </span>
        )}
        <div className={`status ${busy ? "busy" : ""}`} title={timingTitle(result)}>
          {uploading ? "uploading…" : busy ? "processing…" : lastMs !== null ? `${Math.round(lastMs)} ms` : ""}
        </div>
      </div>
      <div
        ref={viewportRef}
        className={`viewport ${dragOver ? "drag-over" : ""} ${image ? "pannable" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        onPointerDown={image ? onPointerDown : undefined}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={() => setView(IDENTITY)}
      >
        <div className="stage" style={{ transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})` }}>
          {content}
        </div>
        {comparing && (
          <CompareDivider split={split} onSplit={setSplit} viewportRef={viewportRef}
            label="Painted / template divider" leftLabel="Painted" rightLabel="Template" />
        )}
        {image && (
          <div className="viewport-hint">
            {selected !== null && result && <span>Showing colour {selected + 1} · click it again in the palette to clear</span>}
            <span>
              {Math.round(view.scale * 100)}% · {comparing ? "drag the divider to compare, " : ""}wheel to zoom, drag to pan,
              double-click to fit
            </span>
          </div>
        )}
      </div>
    </section>
  );
}

/** Dims the picture and draws one colour's regions on top at full strength (pale colours too). */
function Highlight({ result, d, color, seam }: { result: PbnResult; d: string; color: string; seam?: boolean }) {
  return (
    <g className="pbn-highlight">
      <rect x={0} y={0} width={result.width_px} height={result.height_px} fill="#14161c" opacity={0.55} />
      <path d={d} fill={color} stroke={seam ? color : undefined} strokeWidth={seam ? SEAM_PX : undefined} strokeLinejoin="round" />
    </g>
  );
}

function timingTitle(result: PbnResult | null): string | undefined {
  if (!result) return undefined;
  const entries = Object.entries(result.timing_ms);
  if (!entries.length) return undefined;
  return "Server timing:\n" + entries.map(([k, v]) => `${k}: ${Math.round(v)} ms`).join("\n");
}
