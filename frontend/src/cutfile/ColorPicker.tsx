import { useEffect, useRef, useState } from "react";
import { PALETTE, PALETTE_ROWS, colorName, rgbCss, rgbEq } from "./palette";
import type { RGB } from "./types";

interface ColorPickerProps {
  /** Accessible name of the trigger button, e.g. "Touchup Color". */
  label: string;
  value: RGB;
  /** Colours currently in use; their swatches carry a heart. */
  used: RGB[];
  onChange: (c: RGB) => void;
}

/** A swatch button that opens a 14 × 5 palette popover. Each swatch's aria-label is its colour name. */
export function ColorPicker({ label, value, used, onChange }: ColorPickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="cut-colorpicker" ref={rootRef}>
      <button
        type="button"
        className="cut-color-trigger"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="cut-swatch-chip" style={{ background: rgbCss(value) }} />
        <span className="cut-color-text">
          <span>{label}</span>
          <span className="muted">{colorName(value)}</span>
        </span>
        <span className="muted" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="cut-palette" role="dialog" aria-label={`${label} palette`}
          style={{ gridTemplateRows: `repeat(${PALETTE_ROWS}, 1fr)` }}>
          {PALETTE.map((s) => {
            const isUsed = used.some((u) => rgbEq(u, s.rgb));
            const selected = rgbEq(value, s.rgb);
            const dark = s.rgb[0] * 0.299 + s.rgb[1] * 0.587 + s.rgb[2] * 0.114 < 140;
            return (
              <button
                key={s.name}
                type="button"
                className={`cut-swatch ${selected ? "selected" : ""}`}
                aria-label={s.name}
                title={s.name + (isUsed ? " (in use)" : "")}
                style={{ background: rgbCss(s.rgb), color: dark ? "#fff" : "#000" }}
                onClick={() => {
                  onChange(s.rgb);
                  setOpen(false);
                }}
              >
                {isUsed ? "♥" : ""}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
