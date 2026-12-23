import { type FocusEvent, type KeyboardEvent, type MouseEvent, useRef, useState } from "react";
import { type Cell, stepCell } from "./cell-step.ts";
import { claimClick, useEscape, useOutsideClick } from "./chart-hover.tsx";
import { nextTip, type Tip, type TipEvent } from "./chart-pin.ts";

const sameCell = (a: Cell, b: Cell) => a.col === b.col && a.row === b.row;

/**
 * Reading a grid of cells (calendar, heatmap) by pointer, tap or keyboard. The
 * whole grid is one tab stop: arrow keys move a cursor over it, and
 * `aria-activedescendant` tells assistive tech which cell that is. Hundreds of
 * focusable cells would block the keyboard from everything after the chart. Enter
 * pins the cell as a click does, and a link in its tooltip is then the next stop.
 *
 * `locate` maps a pointer onto a cell; `start` is where the keyboard begins.
 */
export function useCellGrid<E extends Element>({
  id,
  label,
  cols,
  rowsIn,
  start,
  locate,
}: {
  id: string;
  label: string;
  cols: number;
  /** Rows of a column: a calendar's newest week can be short. */
  rowsIn: (col: number) => number;
  start: Cell;
  locate: (e: MouseEvent<E>) => Cell | undefined;
}) {
  const [tip, setTip] = useState<Tip<Cell> | null>(null);
  const [cursor, setCursor] = useState<Cell | null>(null);
  // Where the keyboard was last, so tabbing back or closing the tooltip resumes there.
  const last = useRef<Cell | null>(null);
  const exists = (c: Cell) => c.col < cols && c.row < rowsIn(c.col);
  const apply = (event: TipEvent<Cell>) => setTip((prev) => nextTip(prev, event, sameCell));
  const dismiss = () => {
    // Escape closes the tooltip under a focused link: the keyboard goes back to the grid.
    document.activeElement
      ?.closest(".chart-tip")
      ?.parentElement?.querySelector<HTMLElement>('[role="grid"]')
      ?.focus({ preventScroll: true });
    apply({ type: "dismiss" });
    setCursor(null);
  };
  const place = (c: Cell) => {
    last.current = c;
    apply({ type: "dismiss" });
    setCursor(c);
  };
  const resume = () => (last.current && exists(last.current) ? last.current : start);
  const move = (e: MouseEvent<E>) => {
    const at = locate(e);
    apply(at ? { type: "move", at } : { type: "leave" });
  };
  const shown = [tip, cursor].find((c) => c && exists(c)) ?? null;
  useEscape(shown !== null, dismiss);
  useOutsideClick(tip?.pinned === true, setTip, () => apply({ type: "dismiss" }));
  const cellId = (c: Cell) => `${id}-${c.col}-${c.row}`;
  return {
    /** The cell to show the value of. */
    cell: shown,
    pinned: tip?.pinned === true,
    row: { role: "row" },
    cellProps: (c: Cell, name: string) => ({
      id: cellId(c),
      role: "gridcell",
      "aria-label": name,
    }),
    grid: {
      role: "grid",
      "aria-label": label,
      tabIndex: 0,
      "aria-activedescendant": cursor && exists(cursor) ? cellId(cursor) : undefined,
      onPointerMove: move,
      onPointerDown: move,
      onPointerLeave: () => apply({ type: "leave" }),
      onClick: (e: MouseEvent<E>) => {
        claimClick(e, setTip);
        const at = locate(e);
        if (at) last.current = at;
        setCursor(null);
        apply({ type: "tap", at });
      },
      onFocus: (e: FocusEvent<E>) => {
        // A click focuses too, but it already says which cell it wants.
        if (e.currentTarget.matches(":focus-visible")) place(resume());
      },
      onBlur: () => setCursor(null),
      onKeyDown: (e: KeyboardEvent<E>) => {
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        // After Escape, or a click, the first key shows the cell it stopped at.
        const from = cursor ?? (tip?.pinned ? tip : null);
        if (e.key === "Enter" || e.key === " ") {
          // As a click: hold the tooltip, so Tab reaches the link in it.
          e.preventDefault();
          const { col, row } = from ?? resume();
          apply({ type: "tap", at: { col, row } });
          return;
        }
        const next = stepCell(from ?? resume(), e.key, cols, rowsIn);
        if (!next) return;
        e.preventDefault();
        place(from ? next : resume());
      },
    },
  } as const;
}
