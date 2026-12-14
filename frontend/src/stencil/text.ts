/**
 * Text stencils: the text is drawn black on white in the browser and goes through the normal
 * pipeline like any photo (the "Single sheet" preset, threshold at mid-grey), so the closed
 * centres of letters such as A, O and R are islands that get bridges.
 */

export interface TextFont {
  id: string;
  label: string;
  /** CSS font weight and family stack ("Stencil" ships with macOS and Microsoft Office). */
  weight: number;
  family: string;
}

export const TEXT_FONTS: TextFont[] = [
  { id: "black", label: "Bold sans", weight: 900, family: '"Arial Black", "Helvetica Neue", Arial, sans-serif' },
  { id: "stencil", label: "Stencil (if installed)", weight: 400, family: 'Stencil, "Stencil Std", "Arial Black", sans-serif' },
  { id: "condensed", label: "Condensed", weight: 400, family: 'Impact, "Haettenschweiler", "Arial Narrow", sans-serif' },
  { id: "rounded", label: "Rounded", weight: 700, family: '"Arial Rounded MT Bold", "Helvetica Rounded", Arial, sans-serif' },
  { id: "serif", label: "Serif", weight: 700, family: 'Georgia, "Times New Roman", serif' },
  { id: "mono", label: "Typewriter", weight: 700, family: '"Courier New", Courier, monospace' },
];

export const MAX_TEXT_CHARS = 200;
export const MAX_TEXT_LINES = 8;
/** Long side of the drawn text, px: the highest Detail, so the letters stay crisp at any size. */
const TARGET_PX = 4000;
const LINE = 1.2; // line height, em
const PAD = 0.35; // margin around the text, em

export interface TextOptions {
  text: string;
  font: TextFont;
  /** Extra space between letters, em. */
  spacing: number;
}

/** Lines to draw (trailing blank lines dropped), or [] if there is nothing to draw. */
export function textLines(text: string): string[] {
  const lines = text.replace(/\r/g, "").slice(0, MAX_TEXT_CHARS).split("\n").slice(0, MAX_TEXT_LINES);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.some((l) => l.trim()) ? lines : [];
}

/** The text as a PNG file (black on white, lines centred). */
export async function renderText({ text, font, spacing }: TextOptions): Promise<File> {
  const lines = textLines(text);
  if (!lines.length) throw new Error("type some text first");
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  let EM = 100;
  const setFont = () => {
    ctx.font = `${font.weight} ${EM}px ${font.family}`;
    // letterSpacing is newer than the rest of canvas text; skip it where it is missing
    if ("letterSpacing" in ctx) (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${spacing * EM}px`;
  };
  // measure at 100 px, then size the em so the long side is about TARGET_PX
  setFont();
  const longAt100 = Math.max(...lines.map((l) => ctx.measureText(l).width), lines.length * LINE * 100) + 2 * PAD * 100;
  EM = Math.max(40, Math.min(800, Math.floor((100 * TARGET_PX) / longAt100)));
  setFont();
  const widths = lines.map((l) => ctx.measureText(l).width);
  const m = ctx.measureText("Hg");
  const ascent = m.fontBoundingBoxAscent || EM * 0.8;
  const descent = m.fontBoundingBoxDescent || EM * 0.2;
  const lh = Math.max(LINE * EM, ascent + descent);
  const pad = PAD * EM;
  canvas.width = Math.ceil(Math.max(...widths, EM) + 2 * pad);
  canvas.height = Math.ceil(lines.length * lh + 2 * pad - (lh - ascent - descent));
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  setFont(); // resizing the canvas reset the context
  ctx.fillStyle = "#000000";
  ctx.textBaseline = "alphabetic";
  lines.forEach((l, i) => {
    const x = (canvas.width - widths[i]) / 2;
    ctx.fillText(l, x, pad + i * lh + ascent);
  });
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
  if (!blob) throw new Error("could not draw the text");
  const name = `${lines.find((l) => l.trim())!.trim().slice(0, 40).replace(/[\\/:*?"<>|]/g, "")}.png`;
  return new File([blob], name, { type: "image/png" });
}
