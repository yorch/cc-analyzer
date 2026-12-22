/**
 * What a chart tooltip does next, for every chart. DOM-free, so the tests can
 * import it.
 *
 * A tooltip is nothing, following the pointer, or pinned to one point. The
 * decision reads only the previous state and the event, never a rendered
 * value: a tap delivers pointerleave and click faster than React renders, and
 * deciding from the last render left a chart pinned with nothing to show.
 */

/** A tooltip on the point described by `T`. */
export type Tip<T> = T & { pinned: boolean };

export type TipEvent<T> =
  /** The pointer moved over (or pressed) the point. */
  | { type: "move"; at: T }
  /** The pointer left the chart. A touch does this before its own click. */
  | { type: "leave" }
  /** A click or tap; `at` is undefined when it hit no point. */
  | { type: "tap"; at: T | undefined }
  /** Escape, a click elsewhere, or the data changing under the tooltip. */
  | { type: "dismiss" };

/**
 * A pinned tooltip ignores the pointer. A tap pins the point it hit, moves an
 * existing pin there, or releases it when it hit the pinned point again.
 *
 * `same` says whether two targets are the same point. With `follow`, a hover
 * within one point still updates the state (for a tooltip that tracks the
 * pointer); without it the old object is kept, so nothing re-renders.
 */
export function nextTip<T>(
  prev: Tip<T> | null,
  event: TipEvent<T>,
  same: (a: T, b: T) => boolean,
  follow = false,
): Tip<T> | null {
  switch (event.type) {
    case "move":
      if (prev?.pinned) return prev;
      if (prev && !follow && same(prev, event.at)) return prev;
      return { ...event.at, pinned: false };
    case "leave":
      return prev?.pinned ? prev : null;
    case "tap":
      if (event.at === undefined) return null;
      if (prev?.pinned && same(prev, event.at)) return null;
      return { ...event.at, pinned: true };
    case "dismiss":
      return null;
  }
}
