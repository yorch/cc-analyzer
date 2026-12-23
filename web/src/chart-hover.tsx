/**
 * Shared pointer-interaction layer for the SVG charts.
 *
 * Every chart in the SPA is hand-rolled inline SVG (no charting library — the
 * app ships as one self-contained file). This module is the one place the
 * "hover to read a value" behaviour lives, so all charts respond to the pointer
 * the same way: a crosshair that snaps to the nearest data position on line and
 * area charts, a per-mark hit test on bars/cells/dots, an emphasized active
 * marker, and a themed tooltip that tracks the pointer and flips at the edges —
 * replacing the browser's native `<title>` tooltip (slow, unstyled, and dead on
 * dense charts whose dots are suppressed past `MAX_LINE_DOTS`).
 *
 * The tabular `<details>` fallback (`ChartData` in trend-charts.tsx) is the
 * keyboard path (cell grids also take the arrow keys, see cell-grid.ts); this layer is a pointer-and-touch enhancement on top.
 *
 * Nothing here touches the core series math (`chart-series.ts`/`stats-types.ts`)
 * — it is presentation only, so the TUI/web number parity is unaffected.
 */

import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { nextTip, type Tip, type TipEvent } from "./chart-pin.ts";
import { CHART_PAD, CHART_W } from "./trend-charts.tsx";

/** A resolved hover over an index-based chart: which point, and whether a
 *  click or tap pinned it. The anchor x is intentionally *not* stored — a shared
 *  cursor drives two charts whose scales differ, so each render site recomputes
 *  x on its own scale via `activeAt`. */
export type IndexHover = Tip<{ i: number }>;

/** Controlled-state seam: pass a lifted `useState` tuple to share one hover
 *  across charts (the context/cache session charts sync this way). */
export type HoverController = [IndexHover | null, TipSetter<{ i: number }>];

export type TipSetter<T> = (update: (prev: Tip<T> | null) => Tip<T> | null) => void;

const sameIndex = (a: { i: number }, b: { i: number }) => a.i === b.i;

/** Which tooltip each handled click belongs to. Charts sharing a cursor share
 *  its setter, so a tap on one is not "outside" the other. */
const chartClicks = new WeakMap<Event, unknown>();

/** Mark a click as one the chart behind `setter` handled. */
export function claimClick(e: React.MouseEvent, setter: unknown) {
  chartClicks.set(e.nativeEvent, setter);
}

/** Release a pinned tooltip on a click anywhere but its own chart. A click, not
 *  a pointerdown: a touch scroll starts with the latter and must not dismiss. */
export function useOutsideClick(open: boolean, setter: unknown, close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      // Following the tooltip's own link: closing it now would take the link away
      // before the page changes, and with it the place Back returns the focus to.
      if ((e.target as Element | null)?.closest?.(".chart-tip a")) return;
      if (chartClicks.get(e) !== setter) latest.current();
    };
    window.addEventListener("click", onClick);
    return () => window.removeEventListener("click", onClick);
  }, [open, setter]);
}

/** Clamp `v` into [lo, hi]. */
export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : Math.min(v, hi));

/** Run `close` on Escape while `open`: a tooltip under the pointer (or pinned)
 *  covers the marks beneath it, and moving the pointer away is not an option
 *  for everyone. */
export function useEscape(open: boolean, close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") latest.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
}

/** Convert a pointer event's clientX into the chart's viewBox x-coordinate.
 *  The SVG is `width:100%` with a viewBox whose aspect ratio matches the
 *  element (see `chartBox`), so there is no horizontal letterboxing and the
 *  fraction across the element maps straight onto the viewBox width. Shared so
 *  the line charts and the brush handler map coordinates the one same way. */
export function viewBoxX(
  e: { clientX: number; currentTarget: Element },
  width: number,
): number | null {
  const r = e.currentTarget.getBoundingClientRect();
  if (r.width === 0) return null;
  return ((e.clientX - r.left) / r.width) * width;
}

/** Nearest data index for a value chart whose points sit on `xScale` — the
 *  inverse of that scale, rounded to the closest point. */
export const lineLocate =
  (n: number, width = CHART_W, pad = CHART_PAD) =>
  (px: number): number =>
    n <= 1 ? 0 : clamp(Math.round(((px - pad) / (width - pad * 2)) * (n - 1)), 0, n - 1);

/** Nearest bar index for a slot-packed bar chart: which slot the pointer is
 *  over (the mark is the hit target, per the interaction spec). */
export const barLocate =
  (n: number, slot: number, pad = CHART_PAD) =>
  (px: number): number =>
    clamp(Math.floor((px - pad) / slot), 0, Math.max(n - 1, 0));

/**
 * Pointer tracking for an index-based chart (line, area, or bars).
 *
 * `locate(px)` maps a viewBox x onto a data index; render sites turn that index
 * back into an anchor x on their own scale via `activeAt`. Pass `controller` to
 * drive a lifted state instead of the hook's own — that is how two charts
 * sharing an axis show one synchronized cursor. `unpin()` releases a pin (and
 * clears the hover), for callers that must drop it on a state change such as a
 * brush-zoom or a series switch. `claim` marks a click on the chart that must
 * not pin (the end of a drag). The rules themselves are `nextTip`.
 */
export function usePointerIndex(
  n: number,
  locate: (px: number) => number,
  width = CHART_W,
  controller?: HoverController,
): {
  hover: IndexHover | null;
  pinned: boolean;
  unpin: () => void;
  claim: (e: React.MouseEvent) => void;
  bind: {
    onPointerMove: (e: React.PointerEvent<SVGSVGElement>) => void;
    onPointerLeave: () => void;
    onPointerDown: (e: React.PointerEvent<SVGSVGElement>) => void;
    onClick: (e: React.MouseEvent<SVGSVGElement>) => void;
  };
} {
  const own = useState<IndexHover | null>(null);
  const [hover, setHover] = controller ?? own;
  const apply = (event: TipEvent<{ i: number }>) =>
    setHover((prev) => nextTip(prev, event, sameIndex));
  const pointAt = (e: React.MouseEvent<SVGSVGElement>) => {
    if (n === 0) return undefined;
    const px = viewBoxX(e, width);
    return px === null ? undefined : { i: locate(px) };
  };
  const move = (e: React.PointerEvent<SVGSVGElement>) => {
    const at = pointAt(e);
    if (at) apply({ type: "move", at });
  };
  const unpin = () => apply({ type: "dismiss" });
  useEscape(hover !== null, unpin);
  useOutsideClick(hover?.pinned === true, setHover, unpin);
  return {
    hover,
    pinned: hover?.pinned === true,
    unpin,
    claim: (e) => claimClick(e, setHover),
    bind: {
      onPointerMove: move,
      // A tap/drag on touch reads the value too — pointerdown seeds it.
      onPointerDown: move,
      onPointerLeave: () => apply({ type: "leave" }),
      onClick: (e) => {
        claimClick(e, setHover);
        apply({ type: "tap", at: pointAt(e) });
      },
    },
  };
}

/**
 * Pointer tracking for a 2-D scatter: the nearest point by straight-line
 * distance, so the reader only has to be closest, not dead-center on an 8px
 * dot (the interaction spec's nearest-point layer).
 *
 * A mouse reads by hovering and opens a dot's link by clicking it. Touch and
 * pen cannot hover, and a 3.5px dot navigated away before its value could be
 * read, so their tap pins the tooltip instead (it carries the link).
 */
export function usePointerNearest<T>(
  points: readonly T[],
  keyOf: (p: T) => string,
  xOf: (p: T) => number,
  yOf: (p: T) => number,
  width: number,
  height: number,
): {
  hover: number | null;
  pinned: boolean;
  bind: {
    onPointerMove: (e: React.PointerEvent<SVGSVGElement>) => void;
    onPointerLeave: () => void;
    onPointerDown: (e: React.PointerEvent<SVGSVGElement>) => void;
    onClick: (e: React.MouseEvent<SVGSVGElement>) => void;
  };
} {
  const [tip, setTip] = useState<IndexHover | null>(null);
  const apply = (event: TipEvent<{ i: number }>) =>
    setTip((prev) => nextTip(prev, event, sameIndex));
  // The nearest-point search is O(points); coalesce moves to one scan per
  // animation frame so a fast drag over a large scatter can't run the loop
  // dozens of times between paints.
  const frame = useRef(0);
  const pending = useRef<{ px: number; py: number } | null>(null);
  const pointer = useRef("mouse");
  const cancel = () => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
    pending.current = null;
  };
  useEffect(
    () => () => {
      if (frame.current) cancelAnimationFrame(frame.current);
    },
    [],
  );
  const nearest = (at: { px: number; py: number }) => {
    let best: number | undefined;
    let bestD = Number.POSITIVE_INFINITY;
    for (let i = 0; i < points.length; i++) {
      const p = points[i] as T;
      const dx = xOf(p) - at.px;
      const dy = yOf(p) - at.py;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best === undefined ? undefined : { i: best };
  };
  const scan = () => {
    frame.current = 0;
    const at = pending.current && nearest(pending.current);
    if (at) apply({ type: "move", at });
  };
  const toViewBox = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return {
      px: ((e.clientX - r.left) / r.width) * width,
      py: ((e.clientY - r.top) / r.height) * height,
    };
  };
  const update = (e: React.PointerEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
    pending.current = toViewBox(e);
    if (pending.current && !frame.current) frame.current = requestAnimationFrame(scan);
  };
  const dismiss = () => {
    cancel();
    apply({ type: "dismiss" });
  };
  // A new series: a pin stays on its own point, wherever that is now. An index
  // left alone would name an unrelated session.
  const [prevPoints, setPrevPoints] = useState(points);
  if (points !== prevPoints) {
    setPrevPoints(points);
    const held = tip?.pinned ? prevPoints[tip.i] : undefined;
    const i = held === undefined ? -1 : points.findIndex((p) => keyOf(p) === keyOf(held));
    setTip(i < 0 ? null : { i, pinned: true });
  }
  useEscape(tip !== null, dismiss);
  useOutsideClick(tip?.pinned === true, setTip, dismiss);
  return {
    hover: tip?.i ?? null,
    pinned: tip?.pinned === true,
    bind: {
      onPointerMove: update,
      onPointerDown: (e) => {
        pointer.current = e.pointerType;
        update(e);
      },
      onPointerLeave: () => {
        cancel();
        apply({ type: "leave" });
      },
      onClick: (e) => {
        claimClick(e, setTip);
        if (pointer.current === "mouse") return;
        // Keeps a tapped dot's link from navigating.
        e.preventDefault();
        cancel();
        const at = toViewBox(e);
        apply({ type: "tap", at: at ? nearest(at) : undefined });
      },
    },
  };
}

/** Resolve a hover into the active datum, its index, and its anchor x — one
 *  object so the render narrows cleanly (a value derived from `hover` alone does
 *  not narrow `hover` back to non-null). Guards a stale shared-cursor index and
 *  an out-of-range access. */
export function activeAt<T>(
  hover: IndexHover | null,
  arr: readonly T[],
  n: number,
  xOf: (i: number) => number,
): { i: number; x: number; p: T } | null {
  if (!hover || hover.i < 0 || hover.i >= n) return null;
  const p = arr[hover.i];
  return p === undefined ? null : { i: hover.i, x: xOf(hover.i), p };
}

/** A vertical hairline at `x`, drawn from `top` to `bottom` in viewBox units. */
export function Crosshair({
  x,
  top = CHART_PAD,
  bottom,
  pinned = false,
}: {
  x: number;
  top?: number;
  bottom: number;
  pinned?: boolean;
}) {
  return (
    <line className={`chart-cross${pinned ? " pinned" : ""}`} x1={x} x2={x} y1={top} y2={bottom} />
  );
}

/** The emphasized marker on the hovered point of a line/area chart. */
export function ActiveDot({ cx, cy, cls = "" }: { cx: number; cy: number; cls?: string }) {
  return <circle className={`dot active ${cls}`} cx={cx} cy={cy} r={4.5} />;
}

/** Heads a pinned tooltip: it stays until released. */
function PinNote() {
  return <span className="tip-pin">📌 pinned — tap or click it again to release</span>;
}

/**
 * The themed tooltip. `y` anchors it off the top or bottom of the box, for a
 * chart too tall to carry it at the top (the timeline). Positioned as an HTML overlay inside a `.chart-wrap`
 * whose width equals the SVG's, so a viewBox x maps to a left-percentage that
 * lands on the crosshair. It anchors left, centered, or right depending on
 * where the pointer is, and is moved back inside when a narrow chart leaves no
 * room for it there.
 */
export function ChartTip({
  x,
  width = CHART_W,
  y,
  pinned = false,
  children,
}: {
  x: number;
  width?: number;
  y?: { top: number | string } | { bottom: number | string };
  pinned?: boolean;
  children: ReactNode;
}) {
  const frac = clamp(x / width, 0, 1);
  const side = frac > 0.66 ? "end" : frac < 0.34 ? "start" : "mid";
  const style =
    side === "end"
      ? { right: `${(1 - frac) * 100}%` }
      : side === "start"
        ? { left: `${frac * 100}%` }
        : { left: `${frac * 100}%`, transform: "translateX(-50%)" };
  const tip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = tip.current;
    if (!el?.parentElement) return;
    el.style.translate = "";
    const box = el.parentElement.getBoundingClientRect();
    const own = el.getBoundingClientRect();
    const dx = Math.max(box.left - own.left, Math.min(0, box.right - own.right));
    if (dx !== 0) el.style.translate = `${dx}px 0`;
  });
  return (
    <div
      ref={tip}
      className={`chart-tip ${side}${pinned ? " pinned" : ""}`}
      style={{ ...style, ...(y && "bottom" in y ? { top: "auto" } : {}), ...y }}
      role="presentation"
    >
      {pinned ? <PinNote /> : null}
      {children}
    </div>
  );
}

/** Tooltip heading — the point's identity (call #, turn #, date…). */
export function TipHead({ children }: { children: ReactNode }) {
  return <div className="tip-head">{children}</div>;
}

/**
 * One tooltip row: an optional series key coloured to the mark, a muted label,
 * and the value as the strong element — the legend's hierarchy inverted,
 * because here the reader has the series and wants the number. `color` is a CSS
 * value (usually a `var(--…)`); it is applied inline so a row never has to know
 * a per-series class name.
 */
export function TipRow({
  label,
  value,
  color,
  keyKind = "line",
}: {
  label: string;
  value: ReactNode;
  color?: string;
  keyKind?: "line" | "swatch";
}) {
  return (
    <div className="tip-row">
      {color ? <span className={`tip-key ${keyKind}`} style={{ background: color }} /> : null}
      <span className="tip-lbl">{label}</span>
      <span className="tip-val">{value}</span>
    </div>
  );
}
