/**
 * Keep `cursor` within the visible window `[offset, offset + size)` and return
 * the adjusted offset. Shared by every scrollable pane (lists, turns, steps,
 * transcript) so they scroll identically: the cursor never leaves the viewport,
 * and the list only moves once the cursor reaches an edge.
 */
export function scrollOffset(cursor: number, offset: number, size: number): number {
  if (cursor < offset) return cursor;
  if (cursor >= offset + size) return cursor - size + 1;
  return offset;
}

/**
 * Clamp a stored cursor + window offset to the list length and window size as
 * they are now, so a stale offset can neither slice past the end nor leave the
 * cursor outside the window. Both change without a key press: the data shrinks
 * under a reused component, and a resize changes the size.
 */
export function clampWindow(
  cursor: number,
  offset: number,
  size: number,
  length: number,
): { cursor: number; offset: number } {
  const at = Math.min(cursor, Math.max(0, length - 1));
  return {
    cursor: at,
    offset: scrollOffset(at, Math.min(offset, Math.max(0, length - size)), size),
  };
}

/** A cursor (in items) and a window offset (in terminal rows). */
export interface ItemWindow {
  cursor: number;
  offset: number;
}

/**
 * First row of each item, plus the total row count as the last entry. Turns
 * per-item heights into row positions for a list whose items are not all one
 * row tall (dividers, expanded bodies).
 */
export function itemStarts(heights: number[]): number[] {
  const starts = [0];
  let at = 0;
  for (const h of heights) {
    at += h;
    starts.push(at);
  }
  return starts;
}

/**
 * `clampWindow` for items of varying height: the cursor's item stays visible. An
 * item taller than the window keeps the window inside it, so its whole body can
 * be read.
 */
export function clampItemWindow(w: ItemWindow, starts: number[], size: number): ItemWindow {
  const total = starts.at(-1) ?? 0;
  const cursor = Math.max(0, Math.min(w.cursor, starts.length - 2));
  const top = starts[cursor] ?? 0;
  const last = (starts[cursor + 1] ?? top) - size;
  const offset = Math.min(w.offset, Math.max(0, total - size));
  return {
    cursor,
    offset: Math.max(0, Math.min(top, last), Math.min(offset, Math.max(top, last))),
  };
}

/** Move one step: through the current item while part of it is hidden, then to the next. */
export function stepItem(w: ItemWindow, starts: number[], size: number, dir: 1 | -1): ItemWindow {
  const top = starts[w.cursor] ?? 0;
  const end = starts[w.cursor + 1] ?? top;
  if (dir > 0 ? end > w.offset + size : top < w.offset) {
    return { cursor: w.cursor, offset: w.offset + dir };
  }
  return clampItemWindow({ cursor: w.cursor + dir, offset: w.offset }, starts, size);
}
