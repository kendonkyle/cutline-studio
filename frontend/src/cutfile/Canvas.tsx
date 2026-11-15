import { useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { rgbCss, rgbEq } from "./palette";
import type { RGB } from "./types";

/** Viewport transform: screen = image * scale + (tx, ty). `fit` is the scale that fits the viewport (zoom 1). */
export interface View {
  scale: number;
  tx: number;
  ty: number;
  fit: number;
}

export const ZOOM_MIN = 0.55;
export const ZOOM_MAX = 6.05;

/** Zoom to `zoom` (relative to fit, clamped) keeping viewport point (cx, cy) fixed. */
export function zoomAt(v: View, zoom: number, cx: number, cy: number): View {
  const z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));
  const scale = v.fit * z;
  const k = scale / v.scale;
  return { ...v, scale, tx: cx - (cx - v.tx) * k, ty: cy - (cy - v.ty) * k };
}

export function fitView(viewport: HTMLElement | null, w: number, h: number): View {
  const vw = viewport?.clientWidth || 800;
  const vh = viewport?.clientHeight || 600;
  const pad = 24;
  const fit = Math.max(0.01, Math.min((vw - 2 * pad) / w, (vh - 2 * pad) / h));
  return { fit, scale: fit, tx: (vw - w * fit) / 2, ty: (vh - h * fit) / 2 };
}

export interface DisplayLayer {
  color: RGB;
  d: string;
  visible: boolean;
}

export type Interaction = "paint" | "fill" | "pan";

interface CanvasProps {
  width: number;
  height: number;
  imageHref: string;
  view: View;
  setView: Dispatch<SetStateAction<View>>;
  viewportRef: RefObject<HTMLDivElement>;
  mode: "photo" | "background";
  /** Cutout layers bottom → top (null while no render matches the current size). */
  layers: DisplayLayer[] | null;
  /** 0 = original, 1 = cutout */
  crossfade: number;
  hoverColor: RGB | null;
  maskOutline: string;
  interaction: Interaction;
  brushSize: number;
  touchCanvasRef: RefObject<HTMLCanvasElement>;
  marksCanvasRef: RefObject<HTMLCanvasElement>;
  washCanvasRef: RefObject<HTMLCanvasElement>;
  showTouchOverlay: boolean;
  onStrokeStart: (x: number, y: number) => void;
  onStrokeMove: (x: number, y: number) => void;
  onStrokeEnd: () => void;
  onFill: (x: number, y: number) => void;
}

const isTextInput = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  if (!el) return false;
  if (el.tagName === "TEXTAREA" || el.isContentEditable) return true;
  if (el.tagName !== "INPUT") return false;
  const type = (el as HTMLInputElement).type;
  return type !== "range" && type !== "checkbox" && type !== "radio" && type !== "button";
};

export function Canvas(props: CanvasProps) {
  const {
    width: W, height: H, imageHref, view, setView, viewportRef, mode, layers, crossfade, hoverColor, maskOutline,
    interaction, brushSize, touchCanvasRef, marksCanvasRef, washCanvasRef, showTouchOverlay,
    onStrokeStart, onStrokeMove, onStrokeEnd, onFill,
  } = props;
  const stageRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<{ id: number; x: number; y: number; tx: number; ty: number } | null>(null);
  const strokeRef = useRef<number | null>(null);
  const hoverRef = useRef(false);
  const spaceRef = useRef(false);
  const [space, setSpace] = useState(false);
  const [panning, setPanning] = useState(false);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);

  // Wheel: Ctrl/Cmd + wheel zooms about the cursor, plain wheel pans.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      if (e.ctrlKey || e.metaKey) {
        const r = el.getBoundingClientRect();
        const cx = e.clientX - r.left, cy = e.clientY - r.top;
        const factor = Math.exp(-e.deltaY * unit * 0.0025);
        setView((v) => zoomAt(v, (v.scale / v.fit) * factor, cx, cy));
      } else {
        const dx = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit;
        const dy = (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * unit;
        setView((v) => ({ ...v, tx: v.tx - dx, ty: v.ty - dy }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [viewportRef, setView]);

  // Space held = pan (when the pointer is over the canvas or nothing is focused).
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat || isTextInput(e.target)) return;
      if (!hoverRef.current && e.target !== document.body) return;
      e.preventDefault();
      spaceRef.current = true;
      setSpace(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      spaceRef.current = false;
      setSpace(false);
    };
    const blur = () => {
      spaceRef.current = false;
      setSpace(false);
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, []);

  const toImage = (e: React.PointerEvent) => {
    const r = stageRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const pt = toImage(e);
    const wantsPan = e.button === 1 || (e.button === 0 && (spaceRef.current || interaction === "pan"));
    if (wantsPan) {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      panRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty };
      setPanning(true);
      return;
    }
    if (e.button !== 0) return;
    if (interaction === "fill") {
      onFill(pt.x, pt.y);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    strokeRef.current = e.pointerId;
    onStrokeStart(pt.x, pt.y);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan && pan.id === e.pointerId) {
      setView((v) => ({ ...v, tx: pan.tx + e.clientX - pan.x, ty: pan.ty + e.clientY - pan.y }));
      return;
    }
    const pt = toImage(e);
    setCursor(pt);
    if (strokeRef.current === e.pointerId) {
      const events = typeof e.nativeEvent.getCoalescedEvents === "function" ? e.nativeEvent.getCoalescedEvents() : [];
      if (events.length > 1) {
        const r = stageRef.current!.getBoundingClientRect();
        for (const ce of events) onStrokeMove(((ce.clientX - r.left) / r.width) * W, ((ce.clientY - r.top) / r.height) * H);
      } else {
        onStrokeMove(pt.x, pt.y);
      }
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (panRef.current?.id === e.pointerId) {
      panRef.current = null;
      setPanning(false);
    }
    if (strokeRef.current === e.pointerId) {
      strokeRef.current = null;
      onStrokeEnd();
    }
  };

  const showOriginal = mode === "background" || !layers || crossfade < 1;
  const cutoutOpacity = mode === "background" ? 0 : crossfade;

  // The (possibly huge) layer paths only re-render when they actually change, not on cursor moves.
  const cutout = useMemo(() => {
    if (!layers || cutoutOpacity <= 0) return null;
    return (
      <g opacity={cutoutOpacity}>
        {layers.map((l, i) =>
          l.visible && l.d ? (
            <path key={i} d={l.d} fill={rgbCss(l.color)} fillRule="evenodd" stroke="none"
              opacity={hoverColor && !rgbEq(hoverColor, l.color) ? 0.25 : 1} />
          ) : null,
        )}
      </g>
    );
  }, [layers, cutoutOpacity, hoverColor]);

  const hovered = hoverColor && layers ? layers.find((l) => rgbEq(l.color, hoverColor)) : undefined;
  const cursorClass = panning ? "panning" : space || interaction === "pan" ? "pannable" : interaction === "fill" ? "filling" : "painting";

  return (
    <div
      ref={viewportRef}
      className={`cut-viewport ${cursorClass}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerEnter={() => (hoverRef.current = true)}
      onPointerLeave={() => {
        hoverRef.current = false;
        setCursor(null);
      }}
      onContextMenu={(e) => e.preventDefault()}
      data-testid="cut-canvas"
    >
      <div
        ref={stageRef}
        className="cut-stage"
        style={{ width: W, height: H, transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})` }}
      >
        <svg className="cut-layer-svg" viewBox={`0 0 ${W} ${H}`} width={W} height={H} xmlns="http://www.w3.org/2000/svg">
          {showOriginal && <image href={imageHref} x={0} y={0} width={W} height={H} preserveAspectRatio="none" />}
          {cutout}
        </svg>
        <canvas ref={washCanvasRef} className="cut-overlay" hidden={mode !== "background"} />
        <canvas ref={marksCanvasRef} className="cut-overlay cut-marks" hidden={mode !== "background"} />
        <canvas ref={touchCanvasRef} className="cut-overlay" hidden={mode !== "photo" || !showTouchOverlay} />
        <svg className="cut-layer-svg" viewBox={`0 0 ${W} ${H}`} width={W} height={H} xmlns="http://www.w3.org/2000/svg">
          {mode === "background" && maskOutline && (
            <g fill="none" vectorEffect="non-scaling-stroke">
              <path d={maskOutline} stroke="rgba(0,0,0,0.55)" strokeWidth={4} vectorEffect="non-scaling-stroke" />
              <path d={maskOutline} stroke="#ffd400" strokeWidth={2} vectorEffect="non-scaling-stroke" className="cut-mask-outline" />
            </g>
          )}
          {mode === "photo" && hovered?.d && hovered.visible && (
            <path d={hovered.d} fill="none" stroke="var(--accent)" strokeWidth={2} fillRule="evenodd"
              vectorEffect="non-scaling-stroke" className="cut-hover-outline" />
          )}
          {cursor && interaction === "paint" && !space && !panning && (
            <g fill="none" className="cut-brush-cursor">
              <circle cx={cursor.x} cy={cursor.y} r={Math.max(0.5, brushSize)} stroke="rgba(0,0,0,0.6)" strokeWidth={3}
                vectorEffect="non-scaling-stroke" />
              <circle cx={cursor.x} cy={cursor.y} r={Math.max(0.5, brushSize)} stroke="#fff" strokeWidth={1.25}
                vectorEffect="non-scaling-stroke" />
            </g>
          )}
        </svg>
      </div>
    </div>
  );
}
