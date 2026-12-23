// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.
//
// The part of a line chart on screen, as inclusive point indexes, and the steps
// the zoom buttons take. Dragging across the chart sets the same window.

export type ZoomWindow = readonly [lo: number, hi: number];

const within = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** Half of the window, around `center` (a pinned point) or its middle. */
export function zoomIn([lo, hi]: ZoomWindow, center = (lo + hi) / 2): ZoomWindow {
  const span = Math.max(1, Math.ceil((hi - lo) / 2));
  const from = within(Math.round(center - span / 2), lo, Math.max(lo, hi - span));
  return [from, Math.min(from + span, hi)];
}

/** Move by half a window, earlier (-1) or later (1), staying inside `full`. */
export function pan([lo, hi]: ZoomWindow, direction: -1 | 1, full: number): ZoomWindow {
  const span = hi - lo;
  const step = Math.max(1, Math.round(span / 2)) * direction;
  const from = within(lo + step, 0, Math.max(0, full - 1 - span));
  return [from, from + span];
}
