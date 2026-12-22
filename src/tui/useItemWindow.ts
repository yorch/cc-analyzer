import { type ReactNode, useMemo, useState } from "react";
import { clampItemWindow, type ItemWindow, itemStarts, stepItem } from "./scroll.ts";

export interface ItemWindowApi {
  /** The highlighted item. */
  cursor: number;
  /** Whether everything fits, i.e. no position indicator is needed. */
  fits: boolean;
  step: (dir: 1 | -1) => void;
  /** Highlight an item, scrolling as little as possible. */
  select: (item: number) => void;
  /** Highlight an item and put it at the top of the window. */
  showFrom: (item: number) => void;
  /** The rows inside the window, given a renderer that returns one node per row. */
  rows: (render: (item: number) => ReactNode[]) => ReactNode[];
}

/**
 * Cursor and scrolling for a list whose items take different numbers of rows.
 * `heights` must be the exact row count `rows()`'s renderer returns per item, and
 * must keep its identity between renders that do not change it.
 */
export function useItemWindow(heights: number[], size: number): ItemWindowApi {
  const starts = useMemo(() => itemStarts(heights), [heights]);
  const [state, setState] = useState<ItemWindow>({ cursor: 0, offset: 0 });
  const win = clampItemWindow(state, starts, size);
  return {
    cursor: win.cursor,
    fits: (starts.at(-1) ?? 0) <= size,
    step: (dir) => setState(stepItem(win, starts, size, dir)),
    select: (item) => setState({ cursor: item, offset: win.offset }),
    showFrom: (item) => setState({ cursor: item, offset: starts[item] ?? 0 }),
    rows: (render) => {
      const out: ReactNode[] = [];
      const end = win.offset + size;
      for (let i = 0; i < heights.length; i++) {
        const top = starts[i] ?? 0;
        if (top >= end) break;
        if ((starts[i + 1] ?? top) <= win.offset) continue;
        out.push(...render(i).slice(Math.max(0, win.offset - top), end - top));
      }
      return out;
    },
  };
}
