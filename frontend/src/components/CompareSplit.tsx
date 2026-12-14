import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

/**
 * Before/after comparison: two copies of a picture stacked in `.compare-stack`, the top one
 * (`.compare-top`) clipped at a vertical divider the user drags.
 *
 * The divider is fixed to the viewport (x = split × viewport width), not to the picture, so the
 * picture pans and zooms under it. The clip is measured from the two bounding boxes after layout
 * and on resize, and written straight to the DOM so moving the divider does not re-render the
 * (large) SVGs. `deps` should change whenever the picture moves or is redrawn (view, result).
 */
export function useSplitClip(
  viewportRef: RefObject<HTMLElement | null>,
  topRef: RefObject<SVGSVGElement | HTMLElement | null>,
  active: boolean,
  split: number,
  deps: unknown[],
): void {
  const update = useCallback(() => {
    const top = topRef.current;
    const vp = viewportRef.current;
    if (!top || !vp) return;
    const r = top.getBoundingClientRect();
    const v = vp.getBoundingClientRect();
    if (r.width <= 0) return;
    const x = v.left + split * v.width;
    const pct = Math.min(100, Math.max(0, ((x - r.left) / r.width) * 100));
    top.style.clipPath = `inset(0 ${(100 - pct).toFixed(3)}% 0 0)`;
  }, [split, topRef, viewportRef]);
  useLayoutEffect(update, [update, active, ...deps]);
  useEffect(() => {
    const vp = viewportRef.current;
    if (!active || !vp) return;
    const ro = new ResizeObserver(update);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [active, update, viewportRef]);
}

interface CompareDividerProps {
  /** Divider position as a fraction of the viewport width. */
  split: number;
  onSplit: (split: number) => void;
  viewportRef: RefObject<HTMLElement | null>;
  /** Accessible name of the divider, e.g. "Painted / template divider". */
  label: string;
  /** What is left of the divider (the clipped top copy) and right of it. */
  leftLabel: string;
  rightLabel: string;
}

/**
 * The divider handle and the two corner labels; render inside the viewport (position: relative).
 * Drag it (it does not pan the picture), use the arrow keys (Shift for bigger steps), Home / End,
 * or double-click it to centre it.
 */
export function CompareDivider({ split, onSplit, viewportRef, label, leftLabel, rightLabel }: CompareDividerProps) {
  const dragRef = useRef<number | null>(null);
  const clamp = (v: number) => Math.min(1, Math.max(0, v));

  const onDown = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation(); // drag the divider, not the picture
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = e.pointerId;
  };
  const onMove = (e: ReactPointerEvent) => {
    if (dragRef.current !== e.pointerId) return;
    e.stopPropagation();
    const v = viewportRef.current?.getBoundingClientRect();
    if (v && v.width > 0) onSplit(clamp((e.clientX - v.left) / v.width));
  };
  const onUp = (e: ReactPointerEvent) => {
    if (dragRef.current === e.pointerId) dragRef.current = null;
  };
  const onKey = (e: ReactKeyboardEvent) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    const next =
      e.key === "ArrowLeft" ? split - step
      : e.key === "ArrowRight" ? split + step
      : e.key === "Home" ? 0
      : e.key === "End" ? 1
      : null;
    if (next === null) return;
    e.preventDefault();
    onSplit(clamp(next));
  };
  const pct = Math.round(split * 100);

  return (
    <>
      <span className="compare-label left">{leftLabel}</span>
      <span className="compare-label right">{rightLabel}</span>
      <div className="compare-split" style={{ left: `${split * 100}%` }} role="slider" tabIndex={0}
        aria-label={label} aria-orientation="horizontal" aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={pct} aria-valuetext={`${pct}% ${leftLabel.toLowerCase()}`}
        onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
        onDoubleClick={(e) => {
          e.stopPropagation();
          onSplit(0.5);
        }}
        onKeyDown={onKey}>
        <div className="compare-split-knob" aria-hidden="true">
          ‹ ›
        </div>
      </div>
    </>
  );
}
