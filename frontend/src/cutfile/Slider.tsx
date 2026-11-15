/** A labelled range input whose accessible name is exactly `label`. */
interface SliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number | "any";
  decimals?: number;
  disabled?: boolean;
  hint?: string;
  onChange: (v: number) => void;
}

export function Slider({ label, value, min, max, step = "any", decimals = 0, disabled, hint, onChange }: SliderProps) {
  return (
    <div className="slider cut-slider" title={hint}>
      <div className="slider-head">
        <span className="cut-slider-label">{label}</span>
        <span className="readout" aria-hidden="true">{value.toFixed(decimals)}</span>
      </div>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Math.min(max, Math.max(min, Number(e.target.value))))}
      />
    </div>
  );
}
