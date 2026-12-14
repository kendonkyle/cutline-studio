import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { originalImageUrl } from "../api";
import { adjustedSize, sourceToSheet, straightenedSize } from "../adjust";
import { KEEP_COLOR, REMOVE_COLOR } from "./Controls";
import { StrokeLayer } from "./StrokeLayer";
import { CompareDivider, useSplitClip } from "./CompareSplit";
import { CropEditor } from "./CropEditor";
import { registrationMarksD } from "../geometry";
import type { PageLayout } from "../printLayout";
import type { Adjust, Edit, LoadedImage, ProcessResult, Stroke } from "../types";

export type EditTool = "cut" | "card" | "flip";
const EDIT_COLORS = { cut: "#ff8a00", card: "#00b3c7", flip: "#d0249a" };
const EDIT_HINT: Record<EditTool, string> = {
  cut: "Paint to cut away more card.",
  card: "Paint to keep card — draw across a cut to make your own bridge.",
  flip: "Click a card island to drop it out, or a cut shape to fill it in.",
};

/** Hand edits on the layer tabs (StencilApp). */
export interface EditTools {
  editing: boolean;
  onEditing: (on: boolean) => void;
  tool: EditTool;
  onTool: (t: EditTool) => void;
  brushMm: number;
  onBrushMm: (mm: number) => void;
  edits: Edit[];
  onEdit: (e: Edit) => void;
  onClearLayer: (layer: number) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  /** The adjustments the shown result was processed with (maps the strokes). */
  adjust: Adjust;
}

export type Tab =
  | { kind: "composite" }
  | { kind: "layer"; index: number }
  | { kind: "compare" }
  | { kind: "original" };

const CARD = "#d9c7a7";
const CUT = "#222222";
const BRIDGE = "rgba(40, 110, 255, 0.75)";
const VISIBLE_BRIDGE = "#e5262b";
const TOUCHUP = "#12a150";

interface PreviewProps {
  tab: Tab;
  onTab: (t: Tab) => void;
  image: LoadedImage | null;
  result: ProcessResult | null;
  colors: string[];
  enabled: boolean[];
  substrate: string;
  busy: boolean;
  lastMs: number | null;
  /** "Uploading…" / "Opening…" while an image is on its way, else null. */
  loading: string | null;
  onOpenFile: (f: File) => void;
  /** Opens "My stencils". */
  onProjects: () => void;
  /** Print page grid to draw over the sheet, or null. */
  pages: PageLayout | null;
  /** Touch-up sheets on: the composite shows their fills, layer views outline their holes. */
  touchup: boolean;
  /** Photo adjustments for the Original and Compare tabs (debounced while dragging). */
  adjust: Adjust;
  /** Crop editor on the Original tab. */
  cropping: boolean;
  onCrop: (crop: Adjust["crop"]) => void;
  onCroppingDone: () => void;
  /** Background marks on the Original tab. */
  marking: boolean;
  markTool: "keep" | "remove";
  brushMm: number;
  strokes: Stroke[];
  onMark: (s: Stroke) => void;
  /** Sheet geometry for the marking view (known before processing finishes). */
  widthMm: number;
  marginMm: number;
  edit: EditTools;
}

interface View {
  scale: number;
  tx: number;
  ty: number;
}
const IDENTITY: View = { scale: 1, tx: 0, ty: 0 };

export function Preview(props: PreviewProps) {
  const { tab, onTab, image, result, colors, enabled, substrate, busy, lastMs, loading, onOpenFile, onProjects, pages, touchup,
    adjust, cropping, onCrop, onCroppingDone, marking, markTool, brushMm, strokes, onMark, widthMm, marginMm, edit } = props;
  const [view, setView] = useState<View>(IDENTITY);
  const [dragOver, setDragOver] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<{ x: number; y: number; tx: number; ty: number; id: number } | null>(null);
  /** Compare tab: divider position as a fraction of the viewport width (stencil to its left). */
  const [split, setSplit] = useState(0.5);
  const compareTopRef = useRef<SVGSVGElement>(null);

  useEffect(() => setView(IDENTITY), [image?.image_id]);

  // Wheel zoom (non-passive so we can preventDefault page scroll).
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

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0 && e.button !== 1) return; // left or middle drag pans
      if (e.button === 1) e.preventDefault();
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      panRef.current = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, id: e.pointerId };
    },
    [view.tx, view.ty],
  );
  const onPointerMove = (e: React.PointerEvent) => {
    const p = panRef.current;
    if (!p || p.id !== e.pointerId) return;
    setView((v) => ({ ...v, tx: p.tx + e.clientX - p.x, ty: p.ty + e.clientY - p.y }));
  };
  const onPointerUp = (e: React.PointerEvent) => {
    if (panRef.current?.id === e.pointerId) panRef.current = null;
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) onOpenFile(f);
  };

  const marksD = useMemo(
    () => (result ? registrationMarksD(result.sheet_w_mm, result.sheet_h_mm, result.margin_mm) : ""),
    [result],
  );

  const nLayers = result?.layers.length ?? 0;
  const layerTab = tab.kind === "layer" && tab.index < nLayers ? tab.index : null;
  const comparing = tab.kind === "compare" && !!image && !!result;
  useSplitClip(viewportRef, compareTopRef, comparing, split, [view, result, colors, enabled, substrate, touchup]);

  /** The finished picture: substrate, then each enabled layer (and its touch-up fill). */
  const composite = (r: ProcessResult) => (
    <g>
      <rect x={0} y={0} width={r.sheet_w_mm} height={r.sheet_h_mm} fill={substrate} />
      {r.layers.map((l, i) =>
        enabled[i] ? (
          <g key={i}>
            {l.paint_d && <path d={l.paint_d} fill={colors[i]} fillRule="evenodd" />}
            {/* the touch-up is sprayed before the next layer, filling this layer's bridge gaps */}
            {touchup && l.touchup_d && <path d={l.touchup_d} fill={colors[i]} fillRule="evenodd" data-touchup={i} />}
          </g>
        ) : null,
      )}
      <rect x={0} y={0} width={r.sheet_w_mm} height={r.sheet_h_mm} fill="none" className="sheet-outline" vectorEffect="non-scaling-stroke" />
    </g>
  );

  let content: React.ReactNode = null;
  if (!image) {
    content = loading ? (
      <div className="empty muted">{loading}</div>
    ) : (
      <div className="empty">
        <div className="empty-icon">⬚</div>
        <p>
          <strong>Drop an image here</strong> or use “Open image…”
        </p>
        <p className="muted">PNG or JPEG. The image is processed locally.</p>
        <p>
          or carry on with one of{" "}
          <button className="linklike link" onClick={onProjects}>
            My stencils
          </button>
        </p>
      </div>
    );
  } else if (tab.kind === "original" && cropping) {
    const [sw, sh] = straightenedSize(image.width_px, image.height_px, adjust);
    content = (
      <CropEditor url={originalImageUrl(image.image_id, { ...adjust, crop: null }, true)} width={sw} height={sh}
        crop={adjust.crop} onCrop={onCrop} />
    );
  } else if (tab.kind === "original" && marking) {
    const [aw, ah] = adjustedSize(image.width_px, image.height_px, adjust);
    const M = marginMm, IW = widthMm, IH = (widthMm * ah) / aw;
    const toSheet = sourceToSheet(image.width_px, image.height_px, adjust, M, IW, IH);
    content = (
      <svg className="sheet mark-editor" viewBox={`${M} ${M} ${IW} ${IH}`} preserveAspectRatio="xMidYMid meet"
        xmlns="http://www.w3.org/2000/svg" data-view="marks">
        <image href={originalImageUrl(image.image_id, adjust)} x={M} y={M} width={IW} height={IH} preserveAspectRatio="none" />
        {result?.background_d && (
          <path d={result.background_d} className="bg-removed" fillRule="evenodd" vectorEffect="non-scaling-stroke" />
        )}
        <StrokeLayer id="bg-marks-clip" toSheet={toSheet} strokes={strokes} colors={{ keep: KEEP_COLOR, remove: REMOVE_COLOR }}
          area={{ x: M, y: M, w: IW, h: IH }} kind={markTool} brushMm={brushMm} onStroke={onMark} />
      </svg>
    );
  } else if (tab.kind === "original") {
    content = <img className="original" src={originalImageUrl(image.image_id, adjust)} alt={image.name} draggable={false} />;
  } else if (!result) {
    content = <div className="empty muted">{loading ?? "Processing…"}</div>;
  } else if (tab.kind === "compare") {
    const { sheet_w_mm: W, sheet_h_mm: H, margin_mm: M, image_w_mm: IW, image_h_mm: IH } = result;
    content = (
      <div className="compare-stack" data-view="compare">
        <svg className="sheet" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg"
          data-view="original">
          <rect x={0} y={0} width={W} height={H} fill={substrate} />
          <image href={originalImageUrl(image.image_id, adjust)} x={M} y={M} width={IW} height={IH} preserveAspectRatio="none" />
          <rect x={0} y={0} width={W} height={H} fill="none" className="sheet-outline" vectorEffect="non-scaling-stroke" />
        </svg>
        <svg ref={compareTopRef} className="sheet compare-top" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet"
          xmlns="http://www.w3.org/2000/svg" data-view="composite">
          {composite(result)}
        </svg>
      </div>
    );
  } else {
    const { sheet_w_mm: W, sheet_h_mm: H, margin_mm: M, image_w_mm: IW, image_h_mm: IH } = result;
    content = (
      <svg
        className="sheet"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="xMidYMid meet"
        xmlns="http://www.w3.org/2000/svg"
        style={pages ? { overflow: "visible" } : undefined}
      >
        {layerTab === null ? (
          composite(result)
        ) : (
          <g>
            <rect x={0} y={0} width={W} height={H} fill={CARD} />
            <rect x={M} y={M} width={IW} height={IH} fill="none" className="image-outline" vectorEffect="non-scaling-stroke" />
            {result.layers[layerTab].paint_d && (
              <path d={result.layers[layerTab].paint_d} fill={CUT} fillRule="evenodd" />
            )}
            {result.layers[layerTab].bridges_d && (
              <path d={result.layers[layerTab].bridges_d} fill={BRIDGE} fillRule="evenodd" />
            )}
            {result.layers[layerTab].visible_bridges_d && (
              <path d={result.layers[layerTab].visible_bridges_d} fill={VISIBLE_BRIDGE} fillRule="evenodd" />
            )}
            {touchup && result.layers[layerTab].touchup_d && (
              <path d={result.layers[layerTab].touchup_d} fill="none" stroke={TOUCHUP} strokeWidth={1.5}
                strokeDasharray="4 2" vectorEffect="non-scaling-stroke" className="touchup-outline" />
            )}
            <path d={marksD} fill={CUT} />
            <rect x={0} y={0} width={W} height={H} fill="none" stroke="#000" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
            {edit.editing && (
              <StrokeLayer id="edit-clip" opacity={0.45}
                toSheet={sourceToSheet(image.width_px, image.height_px, edit.adjust, M, IW, IH)}
                strokes={edit.edits.filter((e) => e.layer === layerTab).map((e) => e.stroke)}
                colors={EDIT_COLORS} area={{ x: M, y: M, w: IW, h: IH }} kind={edit.tool} brushMm={edit.brushMm}
                onStroke={(st) => edit.onEdit({ layer: layerTab, stroke: st })} />
            )}
          </g>
        )}
        {pages && <PageGrid pages={pages} />}
      </svg>
    );
  }

  return (
    <section className="preview">
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab.kind === "composite"} className={tab.kind === "composite" ? "active" : ""}
          onClick={() => onTab({ kind: "composite" })}>
          Composite
        </button>
        {Array.from({ length: nLayers }, (_, i) => (
          <button key={i} role="tab" aria-selected={layerTab === i} className={layerTab === i ? "active" : ""}
            onClick={() => onTab({ kind: "layer", index: i })}>
            <span className="tab-swatch" style={{ background: colors[i] }} />
            Layer {i + 1}
          </button>
        ))}
        <button role="tab" aria-selected={tab.kind === "compare"} className={tab.kind === "compare" ? "active" : ""}
          onClick={() => onTab({ kind: "compare" })}>
          Compare
        </button>
        <button role="tab" aria-selected={tab.kind === "original"} className={tab.kind === "original" ? "active" : ""}
          onClick={() => onTab({ kind: "original" })}>
          Original
        </button>
        <div className="tabs-spacer" />
        <div className={`status ${busy ? "busy" : ""}`} title={timingTitle(result)}>
          {loading ? loading.toLowerCase() : busy ? "processing…" : lastMs !== null ? `${Math.round(lastMs)} ms` : ""}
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
        <div
          className="stage"
          style={{ transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})` }}
        >
          {content}
        </div>
        {cropping && tab.kind === "original" && image && (
          <div className="crop-bar" onPointerDown={(e) => e.stopPropagation()}>
            <span>Drag the frame or its handles; drag outside it to draw a new one.</span>
            <button className="small" disabled={adjust.crop === null} onClick={() => onCrop(null)}>
              Reset
            </button>
            <button className="small primary" onClick={onCroppingDone}>
              Done
            </button>
          </div>
        )}
        {layerTab !== null && image && result && (
          <div className="crop-bar edit-bar" onPointerDown={(e) => e.stopPropagation()}>
            <button className={`small ${edit.editing ? "primary" : ""}`} aria-pressed={edit.editing}
              onClick={() => edit.onEditing(!edit.editing)}>
              {edit.editing ? "Done editing" : `Edit layer ${layerTab + 1}`}
            </button>
            {edit.editing && (
              <>
                <div className="segmented" role="radiogroup" aria-label="Edit tool">
                  {(["cut", "card", "flip"] as const).map((t) => (
                    <button key={t} role="radio" aria-checked={edit.tool === t} className={edit.tool === t ? "active" : ""}
                      title={EDIT_HINT[t]} onClick={() => edit.onTool(t)}>
                      <i className="dot" style={{ background: EDIT_COLORS[t] }} />
                      {t === "cut" ? "Cut" : t === "card" ? "Card" : "Flip"}
                    </button>
                  ))}
                </div>
                {edit.tool !== "flip" && (
                  <label className="inline-range">
                    Brush
                    <input type="range" min={0.25} max={10} step={0.25} value={edit.brushMm} aria-label="Edit brush"
                      onChange={(e) => edit.onBrushMm(Number(e.target.value))} />
                    <span className="readout">{edit.brushMm.toFixed(2).replace(/0$/, "")} mm</span>
                  </label>
                )}
                <button className="small" disabled={!edit.canUndo} onClick={edit.onUndo} title="Undo (Ctrl/⌘ Z)">Undo</button>
                <button className="small" disabled={!edit.canRedo} onClick={edit.onRedo} title="Redo (Shift Ctrl/⌘ Z)">Redo</button>
                <button className="small" disabled={!edit.edits.some((e) => e.layer === layerTab)}
                  onClick={() => edit.onClearLayer(layerTab)} title="Remove every hand edit of this layer">
                  Clear
                </button>
              </>
            )}
          </div>
        )}
        {comparing && (
          <CompareDivider split={split} onSplit={setSplit} viewportRef={viewportRef}
            label="Stencil / original divider" leftLabel="Stencil" rightLabel="Original" />
        )}
        {image && (
          <div className="viewport-hint">
            {layerTab !== null && (
              <span className="legend">
                <i style={{ background: CARD }} /> card <i style={{ background: CUT }} /> cut
                <i style={{ background: BRIDGE }} /> bridge <i style={{ background: VISIBLE_BRIDGE }} /> visible bridge
                {touchup && result?.layers[layerTab]?.touchup_d && (
                  <>
                    <i style={{ background: "transparent", border: `1.5px dashed ${TOUCHUP}` }} /> touch-up hole
                  </>
                )}
              </span>
            )}
            <span>
              {Math.round(view.scale * 100)}% ·{" "}
              {edit.editing && layerTab !== null
                ? `${EDIT_HINT[edit.tool]} Middle-drag or drag outside the picture to pan, wheel to zoom`
                : marking && tab.kind === "original"
                ? "drag to paint, middle-drag or drag outside the picture to pan, wheel to zoom"
                : `${comparing ? "drag the divider to compare, " : ""}wheel to zoom, drag to pan, double-click to fit`}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}

/** Printable area of every page, in sheet mm (pages overlap where the sheet is split). */
function PageGrid({ pages }: { pages: PageLayout }) {
  const fs = Math.max(4, Math.min(pages.areaW, pages.areaH) * 0.07);
  return (
    <g className="page-grid" data-pages={pages.pages}>
      {pages.tiles.map((t) => (
        <g key={t.label}>
          <rect x={t.x} y={t.y} width={pages.areaW} height={pages.areaH} vectorEffect="non-scaling-stroke" />
          <text x={t.x + fs * 0.4} y={t.y + fs * 1.1} fontSize={fs}>
            {t.label}
          </text>
        </g>
      ))}
    </g>
  );
}

function timingTitle(result: ProcessResult | null): string | undefined {
  if (!result) return undefined;
  const entries = Object.entries(result.timing_ms);
  if (!entries.length) return undefined;
  return "Server timing:\n" + entries.map(([k, v]) => `${k}: ${Math.round(v)} ms`).join("\n");
}
