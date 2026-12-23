// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.

export interface Cell {
  col: number;
  row: number;
}

/** Where a key takes the cursor of a cell grid, or null for a key it ignores.
 *  At an edge it stays; a step into a column without that row takes its last one. */
export function stepCell(
  { col, row }: Cell,
  key: string,
  cols: number,
  rowsIn: (col: number) => number,
): Cell | null {
  const at = (c: number, r: number): Cell => {
    const inside = Math.min(Math.max(c, 0), cols - 1);
    return { col: inside, row: Math.min(Math.max(r, 0), rowsIn(inside) - 1) };
  };
  switch (key) {
    case "ArrowLeft":
      return at(col - 1, row);
    case "ArrowRight":
      return at(col + 1, row);
    case "ArrowUp":
      return at(col, row - 1);
    case "ArrowDown":
      return at(col, row + 1);
    case "Home":
      return at(0, row);
    case "End":
      return at(cols - 1, row);
    default:
      return null;
  }
}
