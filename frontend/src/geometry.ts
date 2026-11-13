/**
 * Registration marks, computed identically to backend export.registration_marks_d:
 * plus-shaped filled crosses, 8 mm span, 2 mm arm width, centred at margin/2 from each sheet corner.
 */
export function registrationMarksD(sheetW: number, sheetH: number, margin: number): string {
  const span = 8;
  const arm = 2;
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
