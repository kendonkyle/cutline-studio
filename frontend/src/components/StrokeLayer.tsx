import { useRef, useState } from "react";
import { apply, invert, matScale, type Mat } from "../adjust";
import type { Stroke } from "../types";

interface StrokeLayerProps {
  /** Source-photo px → this SVG's user units (sheet mm). */
  toSheet: Mat;
  strokes: Stroke[];
  colors: Partial<Record<Stroke["kind"], string>>;
  /** Painting area in sheet mm (the image area); strokes are clipped to it. */
  area: { x: number; y: number; w: number; h: number };
  /** Current tool, or null to only show the strokes. */
  kind: Stroke["kind"] | null;
  /** Brush radius in sheet mm. */
  brushMm: number;
  onStroke: (s: Stroke) => void;
  opacity?: number;
  /** Unique id for the clip path. */
  id: string;
}

/** Size of the marker left where a flip was clicked, sheet mm. */
const FLIP_MARK_MM = 2.5;

const pathD = (pts: [number, number][]) =>
  pts.length === 1
    ? `M${pts[0][0]} ${pts[0][1]}L${pts[0][0]} ${pts[0][1]}` // a dot (round caps)
    : "M" + pts.map((p) => `${p[0]} ${p[1]}`).join("L");

/**
 * Brush strokes over an SVG in sheet mm. Strokes are stored in source-photo px (so they stay on
 * the same part of the picture whatever the crop or turn) and drawn through `toSheet`. Drag with
 * the left button to paint; other buttons fall through (e.g. to pan).
 */
export function StrokeLayer({ toSheet, strokes, colors, area, kind, brushMm, onStroke, opacity = 0.6, id }: StrokeLayerProps) {
  const [live, setLive] = useState<Stroke | null>(null);
  /** Brush outline under the pointer, sheet mm. */
  const [hover, setHover] = useState<[number, number] | null>(null);
  const liveRef = useRef<{ stroke: Stroke; pointer: number } | null>(null);
  const scale = matScale(toSheet); // mm per source px
  const fromSheet = invert(toSheet);
  const m = toSheet.map((v) => +v.toFixed(9)).join(" ");

  const toUser = (e: React.PointerEvent): [number, number] => {
    const svg = (e.currentTarget as SVGGraphicsElement).ownerSVGElement!;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const p = pt.matrixTransform(svg.getScreenCTM()!.inverse());
    return [p.x, p.y];
  };
  const toSource = (e: React.PointerEvent): [number, number] => {
    const [x, y] = apply(fromSheet, ...toUser(e));
    return [Math.round(x * 100) / 100, Math.round(y * 100) / 100];
  };

  const down = (e: React.PointerEvent) => {
    if (!kind || e.button !== 0) return;
    e.stopPropagation(); // painting, not panning
    e.preventDefault();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    // a flip is a click: one point, its radius only sizes the marker
    const r = kind === "flip" ? FLIP_MARK_MM / scale : brushMm / scale;
    const stroke: Stroke = { kind, r: Math.round(r * 100) / 100, pts: [toSource(e)] };
    liveRef.current = { stroke, pointer: e.pointerId };
    setLive(stroke);
  };
  const move = (e: React.PointerEvent) => {
    setHover(toUser(e));
    const l = liveRef.current;
    if (!l || l.pointer !== e.pointerId || l.stroke.kind === "flip") return;
    const p = toSource(e);
    const last = l.stroke.pts[l.stroke.pts.length - 1];
    // a point every third of the radius keeps the outline smooth and the request small
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) < Math.max(0.5, l.stroke.r / 3)) return;
    if (l.stroke.pts.length >= 5000) return;
    l.stroke = { ...l.stroke, pts: [...l.stroke.pts, p] };
    setLive(l.stroke);
  };
  const up = (e: React.PointerEvent) => {
    const l = liveRef.current;
    if (!l || l.pointer !== e.pointerId) return;
    liveRef.current = null;
    setLive(null);
    onStroke(l.stroke);
  };

  const shown = live ? [...strokes, live] : strokes;
  return (
    <g className="stroke-layer">
      <clipPath id={id}>
        <rect x={area.x} y={area.y} width={area.w} height={area.h} />
      </clipPath>
      <g clipPath={`url(#${id})`} opacity={opacity} style={{ pointerEvents: "none" }}>
        <g transform={`matrix(${m})`}>
          {shown.map((s, i) =>
            s.kind === "flip" ? (
              <g key={i} data-kind="flip">
                <circle cx={s.pts[0][0]} cy={s.pts[0][1]} r={s.r} fill="none" stroke={colors.flip ?? "#888"} strokeWidth={2}
                  vectorEffect="non-scaling-stroke" />
                <path d={`M${s.pts[0][0] - s.r * 0.6} ${s.pts[0][1]}H${s.pts[0][0] + s.r * 0.6}M${s.pts[0][0]} ${s.pts[0][1] - s.r * 0.6}V${s.pts[0][1] + s.r * 0.6}`}
                  stroke={colors.flip ?? "#888"} strokeWidth={2} vectorEffect="non-scaling-stroke" />
              </g>
            ) : (
              <path key={i} d={pathD(s.pts)} fill="none" stroke={colors[s.kind] ?? "#888"} strokeWidth={2 * s.r}
                strokeLinecap="round" strokeLinejoin="round" data-kind={s.kind} />
            ),
          )}
        </g>
      </g>
      {kind && (
        <rect className="stroke-pad" x={area.x} y={area.y} width={area.w} height={area.h} fill="transparent"
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
          onPointerLeave={() => setHover(null)} data-tool={kind} style={{ cursor: "crosshair" }} />
      )}
      {kind && kind !== "flip" && hover && (
        <circle cx={hover[0]} cy={hover[1]} r={brushMm} fill="none" stroke={colors[kind] ?? "#888"} strokeWidth={1.5}
          vectorEffect="non-scaling-stroke" style={{ pointerEvents: "none" }} className="brush-outline" />
      )}
    </g>
  );
}
