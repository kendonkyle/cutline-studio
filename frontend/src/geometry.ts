/**
 * Registration marks, computed identically to backend export.registration_marks_d:
 * one plus-shaped outline per corner, centred at (margin/2, margin/2) from each sheet corner.
 * Span s = min(8, margin - 4); no marks when s < 3; arm width a = min(2, s / 4).
 */
export function registrationMarksD(sheetW: number, sheetH: number, margin: number): string {
  const span = Math.min(8, margin - 4);
  if (!(span >= 3)) return "";
  const arm = Math.min(2, span / 4);
  const h = span / 2;
  const a = arm / 2;
  const c = margin / 2;
  const centres: [number, number][] = [
    [c, c],
    [sheetW - c, c],
    [c, sheetH - c],
    [sheetW - c, sheetH - c],
  ];
  const f = (n: number) => +n.toFixed(4);
  return centres
    .map(([x, y]) => {
      const pts: [number, number][] = [
        [x - a, y - h],
        [x + a, y - h],
        [x + a, y - a],
        [x + h, y - a],
        [x + h, y + a],
        [x + a, y + a],
        [x + a, y + h],
        [x - a, y + h],
        [x - a, y + a],
        [x - h, y + a],
        [x - h, y - a],
        [x - a, y - a],
      ];
      return "M" + pts.map(([px, py]) => `${f(px)} ${f(py)}`).join(" L") + " Z";
    })
    .join(" ");
}
