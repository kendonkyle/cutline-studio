import { useEffect, useRef, useState } from "react";
import { MIN_CROP, clampCrop } from "../adjust";

type Crop = [number, number, number, number];
const FULL: Crop = [0, 0, 1, 1];

/** Which edges a drag moves: [left, top, right, bottom]; all four = move the frame. */
type Edges = [boolean, boolean, boolean, boolean];
const HANDLES: { edges: Edges; fx: number; fy: number; cursor: string }[] = [
  { edges: [true, true, false, false], fx: 0, fy: 0, cursor: "nwse-resize" },
  { edges: [false, true, false, false], fx: 0.5, fy: 0, cursor: "ns-resize" },
  { edges: [false, true, true, false], fx: 1, fy: 0, cursor: "nesw-resize" },
  { edges: [false, false, true, false], fx: 1, fy: 0.5, cursor: "ew-resize" },
  { edges: [false, false, true, true], fx: 1, fy: 1, cursor: "nwse-resize" },
  { edges: [false, false, false, true], fx: 0.5, fy: 1, cursor: "ns-resize" },
  { edges: [true, false, false, true], fx: 0, fy: 1, cursor: "nesw-resize" },
  { edges: [true, false, false, false], fx: 0, fy: 0.5, cursor: "ew-resize" },
];

interface Drag {
  id: number;
  kind: "move" | "resize" | "new";
  edges: Edges;
  start: [number, number];
  from: Crop;
}

interface CropEditorProps {
  /** The whole straightened picture (no crop). */
  url: string;
  /** Its size in source pixels (only the aspect ratio matters). */
  width: number;
  height: number;
  crop: Crop | null;
  /** Called when a drag ends; null = the whole picture. */
  onCrop: (crop: Crop | null) => void;
}

/**
 * The whole picture with a draggable crop frame: drag inside to move it, drag a handle to resize,
 * drag outside it to draw a new frame. Values are fractions of the picture.
 */
export function CropEditor({ url, width: W, height: H, crop, onCrop }: CropEditorProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [draft, setDraft] = useState<Crop>(crop ?? FULL);
  const dragRef = useRef<Drag | null>(null);
  useEffect(() => {
    if (!dragRef.current) setDraft(crop ?? FULL);
  }, [crop]);

  const toUnit = (e: { clientX: number; clientY: number }): [number, number] => {
    const svg = svgRef.current!;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const p = pt.matrixTransform(svg.getScreenCTM()!.inverse());
    return [Math.min(1, Math.max(0, p.x / W)), Math.min(1, Math.max(0, p.y / H))];
  };

  const begin = (e: React.PointerEvent, kind: Drag["kind"], edges: Edges = [true, true, true, true]) => {
    if (e.button !== 0) return;
    e.stopPropagation(); // not a pan
    e.preventDefault();
    svgRef.current!.setPointerCapture(e.pointerId);
    const start = toUnit(e);
    dragRef.current = { id: e.pointerId, kind, edges, start, from: kind === "new" ? [start[0], start[1], 0, 0] : draft };
  };

  const move = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    const [u, v] = toUnit(e);
    const [x, y, w, h] = d.from;
    if (d.kind === "new") {
      setDraft([Math.min(d.start[0], u), Math.min(d.start[1], v), Math.abs(u - d.start[0]), Math.abs(v - d.start[1])]);
    } else if (d.kind === "move") {
      const dx = Math.min(1 - (x + w), Math.max(-x, u - d.start[0]));
      const dy = Math.min(1 - (y + h), Math.max(-y, v - d.start[1]));
      setDraft([x + dx, y + dy, w, h]);
    } else {
      const [l, t, r, b] = d.edges;
      let x0 = x, y0 = y, x1 = x + w, y1 = y + h;
      if (l) x0 = Math.min(u, x1 - MIN_CROP);
      if (r) x1 = Math.max(u, x0 + MIN_CROP);
      if (t) y0 = Math.min(v, y1 - MIN_CROP);
      if (b) y1 = Math.max(v, y0 + MIN_CROP);
      setDraft([x0, y0, x1 - x0, y1 - y0]);
    }
  };

  const end = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    dragRef.current = null;
    // a click outside the frame (no drag) keeps the current crop
    if (d.kind === "new" && (draft[2] < MIN_CROP || draft[3] < MIN_CROP)) {
      setDraft(crop ?? FULL);
      return;
    }
    const next = clampCrop(draft);
    setDraft(next ?? FULL);
    onCrop(next);
  };

  const [x, y, w, h] = draft;
  const X = x * W, Y = y * H, CW = w * W, CH = h * H;
  const r = Math.min(W, H) * 0.012;
  const pad = 2 * r; // room for the handles on the picture's edges
  return (
    <svg ref={svgRef} className="sheet crop-editor" viewBox={`${-pad} ${-pad} ${W + 2 * pad} ${H + 2 * pad}`}
      preserveAspectRatio="xMidYMid meet"
      xmlns="http://www.w3.org/2000/svg" data-crop={draft.map((v) => v.toFixed(4)).join(" ")}
      onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
      <image href={url} x={0} y={0} width={W} height={H} preserveAspectRatio="none" />
      <rect className="crop-pad" x={0} y={0} width={W} height={H} onPointerDown={(e) => begin(e, "new")} />
      <path className="crop-shade" fillRule="evenodd"
        d={`M0 0H${W}V${H}H0Z M${X} ${Y}V${Y + CH}H${X + CW}V${Y}Z`} />
      {[1, 2].map((i) => (
        <g key={i}>
          <line className="crop-thirds" x1={X + (CW * i) / 3} y1={Y} x2={X + (CW * i) / 3} y2={Y + CH} vectorEffect="non-scaling-stroke" />
          <line className="crop-thirds" x1={X} y1={Y + (CH * i) / 3} x2={X + CW} y2={Y + (CH * i) / 3} vectorEffect="non-scaling-stroke" />
        </g>
      ))}
      <rect className="crop-frame" x={X} y={Y} width={CW} height={CH} vectorEffect="non-scaling-stroke"
        onPointerDown={(e) => begin(e, "move")} aria-label="Crop frame" />
      {HANDLES.map((hd, i) => (
        <rect key={i} className="crop-handle" x={X + CW * hd.fx - r} y={Y + CH * hd.fy - r} width={2 * r} height={2 * r}
          style={{ cursor: hd.cursor }} vectorEffect="non-scaling-stroke" data-handle={i}
          onPointerDown={(e) => begin(e, "resize", hd.edges)} />
      ))}
    </svg>
  );
}
