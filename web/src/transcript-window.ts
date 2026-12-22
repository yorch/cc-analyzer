// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.
//
// Which transcript items are on screen. A session can hold tens of thousands,
// and mounting everything before a turn to reach it froze the page for most of a
// minute. The window can start anywhere instead, and grows both ways.

export const TRANSCRIPT_PAGE = 200;

/** Items `[from, to)` are shown. */
export interface ItemWindow {
  from: number;
  to: number;
}

/** A page that begins at `start`, so what it begins with is at its top. */
export const windowAt = (start: number): ItemWindow => ({
  from: Math.max(0, start),
  to: Math.max(0, start) + TRANSCRIPT_PAGE,
});

/** The window a history entry remembered, or the first page. */
export const restoredWindow = (from: number, to: number): ItemWindow =>
  to > from && from >= 0 ? { from, to } : windowAt(0);

export const showEarlier = (w: ItemWindow): ItemWindow => ({
  from: Math.max(0, w.from - TRANSCRIPT_PAGE),
  to: w.to,
});

export const showLater = (w: ItemWindow): ItemWindow => ({
  from: w.from,
  to: w.to + TRANSCRIPT_PAGE,
});

/** The window as it applies to `total` items. One that lies past the end (the
 *  transcript was replaced by a shorter one) falls back to the first page. */
export function clampWindow(w: ItemWindow, total: number): ItemWindow {
  if (w.from >= total) return { from: 0, to: Math.min(TRANSCRIPT_PAGE, total) };
  return { from: w.from, to: Math.min(w.to, total) };
}
