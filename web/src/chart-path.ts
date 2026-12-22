// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.

/** SVG path ("M … L …") through every value; the pen lifts over a null. */
export function linePath(
  values: (number | null)[],
  x: (i: number) => number,
  y: (v: number) => number,
): string {
  const out: string[] = [];
  let pen = "M";
  values.forEach((v, i) => {
    if (v === null) {
      pen = "M";
      return;
    }
    out.push(`${pen} ${x(i).toFixed(1)},${y(v).toFixed(1)}`);
    pen = "L";
  });
  return out.join(" ");
}

/** Close a line path down to the baseline, for area fills. */
export function areaPath(line: string, x: (i: number) => number, n: number, h: number): string {
  return `M ${x(0).toFixed(1)},${h} ${line.replace(/^M/, "L")} L ${x(n - 1).toFixed(1)},${h} Z`;
}
