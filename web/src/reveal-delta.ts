/**
 * How far to scroll so that the span `start..end` sits inside the visible span
 * `viewStart..viewEnd`. 0 when it already does. A span wider than the view shows
 * its start. DOM-free, so the tests can import it.
 */
export function revealDelta(
  start: number,
  end: number,
  viewStart: number,
  viewEnd: number,
): number {
  if (start < viewStart) return start - viewStart;
  if (end > viewEnd) return Math.min(end - viewEnd, start - viewStart);
  return 0;
}
