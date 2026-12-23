/**
 * Chart building blocks shared by the Trends page and the per-project page:
 * the burn line/area chart (with metric + granularity controls), the model-mix
 * stacked area, and the cost×duration scatter. Series shapes come from core
 * `stats-types.ts`, so both pages chart the same numbers.
 */

import {
  type CSSProperties,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { EmptyNotice } from "./AsyncNotice.tsx";
import { announce } from "./announce.tsx";
import type { DayRow, ModelDayRow, ScatterSession } from "./api.ts";
import {
  type BurnMetric,
  bucketRange,
  bucketSeries,
  calendarDays,
  fillDailyGaps,
  fitGranularity,
  type Granularity,
  MIN_PX_PER_POINT,
  metricValue,
  seriesAverage,
  seriesTotal,
  weekOf,
} from "./api.ts";
import {
  ActiveDot,
  activeAt,
  ChartTip,
  Crosshair,
  clamp,
  lineLocate,
  TipHead,
  TipRow,
  usePointerIndex,
  usePointerNearest,
  viewBoxX,
} from "./chart-hover.tsx";
import { areaPath, linePath } from "./chart-path.ts";
import { callDaysHref } from "./evidence-link.ts";
import { maxOf } from "./extent.ts";
import { count, duration, usd } from "./format.ts";
import { useCostWords } from "./live-store.ts";
import { link, useHashParam } from "./router.ts";
import { Seg } from "./Seg.tsx";
import { SessionLink } from "./SessionLink.tsx";
import { useWindowed } from "./useWindowed.tsx";
import { pan, type ZoomWindow, zoomIn } from "./zoom-window.ts";

export type { BurnMetric, Granularity };
export { areaPath, linePath };
export type HeatMetric = "sessions" | "cost";

/** Metric label: dollars for cost, compact counts for everything else. */
export const fmt = (m: string, v: number): string => (m === "cost" ? usd(v) : count(Math.round(v)));

/* ——— Shared SVG line-chart geometry ————————————————————————————————— */

/** One viewport for every wide chart in the SPA (`.burnchart` CSS). */
export const CHART_W = 900;
export const CHART_PAD = 6;
/** Long series would drown in hover dots; past this the path stands alone. */
export const MAX_LINE_DOTS = 366;

/**
 * The box a chart occupies. Every chart is `width: 100%`, so the element must
 * carry its viewBox's own ratio: a fixed CSS height against a differently
 * shaped viewBox scales x and y by different factors, which turns dots into
 * slivers and makes a chart's `height` argument meaningless. Paired with the
 * default `preserveAspectRatio` (never `none`), this keeps marks in shape and
 * makes taller viewBoxes actually render taller.
 */
export const chartBox = (w: number, h: number): CSSProperties => ({ aspectRatio: `${w} / ${h}` });

/**
 * The one y-scale affordance these charts get: a faint gridline at the top,
 * middle, and floor of the value scale, each labelled in the chart's own
 * formatter. Not a full axis — just enough to read a height off the page
 * instead of hovering.
 *
 * Every series here starts its first point at exactly `x = pad` (`xScale`'s
 * definition), the same spot these labels sit — so a label is backed by its
 * own solid `y-tick-bg` rect, sized to the text. Every caller renders `<YAxis>`
 * *after* its data marks so the backdrop actually lands on top — the charts
 * here and the session charts in `SessionCharts.tsx` alike. Rendering it
 * first (as all of them did until this fix) still works and still type-checks,
 * it just puts the label back under the line, which is the bug.
 *
 * `scale` is `useChartFrame`'s viewBox-units-per-pixel. Without it the labels
 * shrink with the drawing, down to 3.5px on a phone.
 */
export function YAxis({
  max,
  y,
  format,
  width = CHART_W,
  pad = CHART_PAD,
  scale = 1,
}: {
  max: number;
  y: (v: number) => number;
  format: (v: number) => string;
  width?: number;
  pad?: number;
  scale?: number;
}) {
  if (!(max > 0)) return null;
  // A tick that prints the same text as another says nothing, or something
  // wrong: an error rate that never left 0% read "0.0%" three times, and a peak
  // of one session put a second "1" at the middle.
  const ticks = [
    { key: "zero", value: 0 },
    { key: "max", value: max },
    { key: "mid", value: max / 2 },
  ].filter((t, i, all) => all.findIndex((o) => format(o.value) === format(t.value)) === i);
  // No aria-hidden: the enclosing svg is role="img" with its own label, so
  // assistive tech never walks into these marks anyway.
  return (
    <g className="y-axis">
      {ticks.map((t) => {
        const label = format(t.value);
        const ty = Math.max(y(t.value) - 3 * scale, 10 * scale);
        // Rough monospace glyph width (`--font-mono` is ~0.6em per character)
        // — only needs to cover the text, not measure it exactly, since it's a
        // backdrop rather than a layout constraint.
        const labelW = (label.length * CHART_TEXT_PX * 0.6 + 6) * scale;
        return (
          <g key={t.key}>
            <line className="y-grid" x1={pad} x2={width - pad} y1={y(t.value)} y2={y(t.value)} />
            <rect
              className="y-tick-bg"
              x={pad}
              y={ty - 9 * scale}
              width={labelW}
              height={12 * scale}
            />
            <text
              className="y-tick"
              x={pad + 2 * scale}
              y={ty}
              style={{ fontSize: CHART_TEXT_PX * scale }}
            >
              {label}
            </text>
          </g>
        );
      })}
    </g>
  );
}

/**
 * The element's real rendered CSS width, and a ref to attach to it.
 *
 * Density decisions cannot use `CHART_W`: that is a viewBox coordinate space,
 * and every chart is `width: 100%`, so the same 900-unit box paints at ~795px
 * in a desktop column and ~360px on a phone. Treating viewBox units as pixels
 * under-buckets a dense series worst on the narrowest screens, which is where
 * an unreadable chart costs the most.
 *
 * Returns 0 until measured (and where `ResizeObserver` is unavailable), so
 * callers get the coarsest bucketing for one paint rather than a wrong-but-
 * confident fine one, then settle on the real answer.
 */
export function useRenderedWidth<T extends Element>(): [(el: T | null) => void, number] {
  // The element is state, not a ref object: a chart that first renders an empty
  // notice mounts its svg later, and the observer has to follow it.
  const [el, setEl] = useState<T | null>(null);
  const [width, setWidth] = useState(0);
  // Layout effect: the first real width lands before paint, so nothing is seen
  // resizing itself.
  useLayoutEffect(() => {
    if (!el) return;
    const measured = el.getBoundingClientRect().width;
    if (measured > 0) setWidth(measured);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, width];
}

/** Rendered size of every in-chart label, whatever width the chart paints at. */
export const CHART_TEXT_PX = 11;
/** How much taller a chart may grow, relative to its width, on a narrow screen.
 *  At a fixed ratio a 900x160 chart is under 60px tall on a phone. */
const MAX_CHART_STRETCH = 2;

/**
 * What a chart needs to know about the screen: a ref for its svg, the viewBox
 * height to draw at, and how many viewBox units one CSS pixel covers. Text
 * sized `px * scale` renders at `px` on every screen.
 */
export function useChartFrame(baseHeight: number, width = CHART_W) {
  const [ref, rendered] = useRenderedWidth<SVGSVGElement>();
  const scale = rendered > 0 ? width / rendered : 1;
  return { ref, scale, H: Math.round(baseHeight * clamp(scale, 1, MAX_CHART_STRETCH)) };
}

/** A collapsed data table for the chart called `name`, whose rows exist only while it is open. `<details>`
 *  hides its content but React still builds it, and a 30,000-call session
 *  carries five of these. */
export function DataDetails({ name, children }: { name: string; children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="chart-data" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>View data: {name}</summary>
      {open ? children() : null}
    </details>
  );
}

export interface DataColumn<R> {
  heading: string;
  /** Null, undefined or "" is a value the row does not have. */
  cell: (row: R, index: number) => ReactNode;
  /** Words rather than a number: left-aligned. */
  text?: boolean;
}

/** Rows a data table shows at first: a session can hold tens of thousands of calls. */
const DATA_ROWS = 1000;

function DataTable<R>({
  name,
  rows,
  columns,
}: {
  name: string;
  rows: readonly R[];
  columns: readonly DataColumn<R>[];
}) {
  const { limit, more } = useWindowed(`data:${name}`, rows.length, DATA_ROWS);
  const cls = (column: DataColumn<R>) => (column.text ? undefined : "num");
  return (
    <>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.heading} className={cls(c)}>
                  {c.heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, limit).map((row, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: point order is fixed
              <tr key={i}>
                {columns.map((c) => {
                  const value = c.cell(row, i);
                  return (
                    <td key={c.heading} className={cls(c)}>
                      {value === null || value === undefined || value === "" ? "—" : value}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {more}
    </>
  );
}

/** The tabular fallback every chart carries: exact values for keyboard, touch,
 *  and assistive-technology users, and the app's copy/export escape hatch. It
 *  holds everything the chart and its tooltip show, one column each, not just
 *  the plotted value.
 *  Memoized: pass stable `rows` and `columns` from a chart that re-renders on
 *  hover, or an open table is rebuilt on every pointer move. */
export const ChartData = memo(function ChartData<R>(props: {
  name: string;
  rows: readonly R[];
  columns: readonly DataColumn<R>[];
}) {
  return <DataDetails name={props.name}>{() => <DataTable {...props} />}</DataDetails>;
}) as <R>(props: {
  /** What the chart is called; a page carries several of these. */
  name: string;
  rows: readonly R[];
  columns: readonly DataColumn<R>[];
}) => ReactNode;

/** x position of point i out of n across a `width` viewport. A lone point sits in
 *  the middle: at the left edge it would hide under the y labels. */
export const xScale =
  (n: number, width = CHART_W, pad = CHART_PAD) =>
  (i: number): number =>
    n <= 1 ? width / 2 : (i / (n - 1)) * (width - pad * 2) + pad;

/** The marks of a line chart: everything that does not depend on the pointer,
 *  so a hover re-renders one crosshair instead of the whole series. */
export const LineMarks = memo(function LineMarks({
  values,
  max,
  H,
  area = false,
}: {
  values: (number | null)[];
  max: number;
  H: number;
  /** Fill down to the baseline. Only for series without nulls. */
  area?: boolean;
}) {
  const n = values.length;
  const x = xScale(n);
  const y = valueScale(max, H);
  const line = linePath(values, x, y);
  return (
    <>
      {area && <path className="burn-area" d={areaPath(line, x, n, H)} />}
      <path className="burn-line" d={line} />
      {n <= MAX_LINE_DOTS &&
        values.map((v, i) =>
          v === null ? null : (
            // biome-ignore lint/suspicious/noArrayIndexKey: point order is fixed
            <circle key={i} cx={x(i)} cy={y(v)} r={3.5} className="dot" />
          ),
        )}
    </>
  );
});

/** Linear value scale from the chart floor (0) to its top (`max`). */
export const valueScale =
  (max: number, H: number, pad = CHART_PAD) =>
  (v: number): number =>
    H - pad - (v / max) * (H - pad * 2);

const present = (values: (number | null)[]): number[] => values.filter((v) => v !== null);

const formatCountTick = (v: number): string => count(Math.round(v));

export function LineChart({
  values,
  labels,
  format = formatCountTick,
  height = 140,
  area = false,
  title,
  color = "var(--signal)",
  hrefOf,
}: {
  /** One per label; null is a period with nothing to measure, drawn as a gap. */
  values: (number | null)[];
  labels: string[];
  format?: (v: number) => string;
  height?: number;
  area?: boolean;
  /** What the line measures: the tooltip row, svg title and aria-label. */
  title: string;
  color?: string;
  /** The sessions behind a point, linked from its pinned tooltip and the table. */
  hrefOf?: (label: string) => string | undefined;
}) {
  const { ref, scale, H } = useChartFrame(height);
  const tick = format;
  const full = values.length;
  // Zoom keeps a window [lo, hi] into the full series; drag across the chart or
  // use the buttons under it to set it, and everything below (hover, dots, axis) reads the window
  // while the tabular fallback still shows every point.
  const [zoom, setZoom] = useState<ZoomWindow | null>(null);
  const lo = zoom ? clamp(zoom[0], 0, Math.max(full - 1, 0)) : 0;
  const hi = zoom ? clamp(zoom[1], lo, Math.max(full - 1, 0)) : Math.max(full - 1, 0);
  const zoomed = zoom !== null && hi - lo >= 1 && (lo > 0 || hi < full - 1);
  const vValues = useMemo(
    () => (zoomed ? values.slice(lo, hi + 1) : values),
    [zoomed, values, lo, hi],
  );
  const vLabels = zoomed ? labels.slice(lo, hi + 1) : labels;
  const n = vValues.length;
  const max = maxOf(present(vValues), 1e-9);
  // aria-label describes the whole series, zoomed or not: the summary must not
  // silently narrow.
  const fullMax = maxOf(present(values), 1e-9);
  const x = xScale(n);
  const y = valueScale(max, H);
  const { hover, pinned, unpin, claim, bind } = usePointerIndex(n, lineLocate(n));
  // Guarded so a pin left over from before a brush-zoom can't index outside the
  // now-smaller window.
  const active = activeAt(hover, vValues, n, x);
  // When the underlying series changes (granularity/metric/project switch keeps
  // this component mounted), a window and pin from the old series would map onto
  // unrelated data — reset both. Adjusting state during render is the supported
  // "store previous value" pattern; the guard makes it run once per change.
  const sig = `${full}|${labels[0] ?? ""}|${labels[full - 1] ?? ""}`;
  const [prevSig, setPrevSig] = useState(sig);
  if (sig !== prevSig) {
    setPrevSig(sig);
    if (zoom) setZoom(null);
    unpin();
  }

  // Drag detection, composed with the hover hook on one svg: a drag past the
  // threshold is a brush (and suppresses hover); a plain click falls through to
  // the hook's pin. The drag lives in a ref so the pointerup decision is
  // synchronous — never gated on the async `brush` state a fast flick can outrun.
  const BRUSH_MIN_PX = 10;
  const drag = useRef<{ start: number; moved: boolean } | null>(null);
  const [brush, setBrush] = useState<{ a: number; b: number } | null>(null);
  /** The click that follows this pointer's release ended a brush. */
  const brushed = useRef(false);
  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    brushed.current = false;
    const px = viewBoxX(e, CHART_W);
    if (px === null) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { start: px, moved: false };
    setBrush(null);
  };
  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (d) {
      const px = viewBoxX(e, CHART_W);
      if (px !== null && Math.abs(px - d.start) > BRUSH_MIN_PX) d.moved = true;
      if (d.moved) {
        if (px !== null) setBrush({ a: d.start, b: px });
        return; // brushing: don't also drive the hover cursor
      }
    }
    bind.onPointerMove(e);
  };
  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    brushed.current = d?.moved === true;
    if (d?.moved) {
      // End at the release position, not the last move sample.
      const end = viewBoxX(e, CHART_W) ?? d.start;
      const locate = lineLocate(n);
      const a = locate(Math.min(d.start, end));
      const b = locate(Math.max(d.start, end));
      setBrush(null);
      if (b - a >= 1) {
        setZoom([lo + a, lo + b]); // need ≥2 points to zoom
        unpin(); // a stale pin would freeze hover on the now-out-of-range point
      }
      return;
    }
    setBrush(null);
  };
  const onClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (brushed.current) claim(e);
    else bind.onClick(e);
  };
  // Don't abort an in-progress drag on leave (pointer capture normally keeps it
  // on the svg; without capture the drag survives until pointerup). Only clear
  // the hover cursor when we're not dragging.
  const onPointerLeave = () => {
    if (!drag.current) bind.onPointerLeave();
  };
  // A truly cancelled gesture (OS/scroll takeover) drops the brush cleanly.
  const onPointerCancel = () => {
    drag.current = null;
    setBrush(null);
    bind.onPointerLeave();
  };
  const columns = useMemo<DataColumn<string>[]>(
    () => [
      {
        heading: "Period",
        text: true,
        cell: (label) => {
          const href = hrefOf?.(label);
          return href ? <a href={href}>{label}</a> : label;
        },
      },
      {
        heading: title,
        cell: (_, i) => {
          const v = values[i] ?? null;
          return v === null ? null : format(v);
        },
      },
    ],
    [title, values, format, hrefOf],
  );
  const brushRect = brush
    ? { x: Math.min(brush.a, brush.b), w: Math.abs(brush.a - brush.b) }
    : null;
  return (
    <>
      <div className="chart-wrap">
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: pointer layer only; keyboard users read the data table below */}
        <svg
          ref={ref}
          className="burnchart hoverable"
          viewBox={`0 0 ${CHART_W} ${H}`}
          style={chartBox(CHART_W, H)}
          role="img"
          aria-label={`${title} line chart with ${full} points, peak ${tick(fullMax)}${
            zoomed ? `, zoomed to ${n}` : ""
          }`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={onPointerLeave}
          onPointerCancel={onPointerCancel}
          onClick={onClick}
        >
          <title>{title}</title>
          <LineMarks values={vValues} max={max} H={H} area={area} />
          {/* Drawn after the marks above, so a label's backdrop actually sits
           *  on top of whatever data crosses its point — see YAxis's doc. */}
          <YAxis max={max} y={y} format={tick} scale={scale} />
          {brushRect && (
            <rect
              className="brush-sel"
              x={brushRect.x}
              y={CHART_PAD}
              width={brushRect.w}
              height={H - CHART_PAD * 2}
            />
          )}
          {active && (
            <>
              <Crosshair x={active.x} bottom={H - CHART_PAD} pinned={pinned} />
              {active.p !== null && <ActiveDot cx={active.x} cy={y(active.p)} />}
            </>
          )}
        </svg>
        {active && (
          <ChartTip x={active.x} pinned={pinned}>
            <TipHead>{vLabels[active.i]}</TipHead>
            <TipRow
              label={title}
              value={active.p === null ? "no data" : tick(active.p)}
              color={color}
            />
            {pinned && <SessionsLink href={hrefOf?.(vLabels[active.i] ?? "")} />}
          </ChartTip>
        )}
      </div>
      <div className="axis">
        <span>{vLabels[0]}</span>
        <span>{vLabels[n - 1]}</span>
      </div>
      {full > 2 && (
        <ZoomControls
          title={title}
          labels={labels}
          window={[lo, hi]}
          zoomed={zoomed}
          center={pinned && active ? lo + active.i : undefined}
          onChange={(next) => {
            setZoom(next);
            unpin();
          }}
        />
      )}
      <ChartData name={title.toLowerCase()} rows={labels} columns={columns} />
    </>
  );
}

const SessionsLink = ({ href }: { href: string | undefined }) =>
  href ? <a href={href}>show sessions →</a> : null;

/** The way to zoom without dragging: halve the window (around a pinned point),
 *  then move it. */
function ZoomControls({
  title,
  labels,
  window: view,
  zoomed,
  center,
  onChange,
}: {
  title: string;
  labels: string[];
  window: ZoomWindow;
  zoomed: boolean;
  center?: number;
  onChange: (next: ZoomWindow | null) => void;
}) {
  const full = labels.length;
  const [lo, hi] = view;
  const enlarge = useRef<HTMLButtonElement>(null);
  // The other buttons leave with the zoom; the keyboard stays on this one.
  const reset = useRef(false);
  useEffect(() => {
    if (reset.current && !zoomed) enlarge.current?.focus({ preventScroll: true });
    reset.current = false;
  }, [zoomed]);
  const go = (next: ZoomWindow) => {
    if (next[0] === lo && next[1] === hi) return;
    onChange(next);
    announce(
      `${title}: ${labels[next[0]]} to ${labels[next[1]]}, ${next[1] - next[0] + 1} of ${full} points`,
    );
  };
  // Never `disabled` at an end: that would drop the focus of whoever just
  // pressed it.
  const step = (label: string, next: ZoomWindow, ref?: RefObject<HTMLButtonElement | null>) => (
    <button
      ref={ref}
      type="button"
      className="chart-button"
      aria-disabled={next[0] === lo && next[1] === hi}
      onClick={() => go(next)}
    >
      {label}
    </button>
  );
  return (
    <fieldset className="chart-zoom">
      <legend className="sr-only">Zoom: {title}</legend>
      {step("Zoom in", zoomIn(view, center), enlarge)}
      {zoomed ? (
        <>
          {step("← Earlier", pan(view, -1, full))}
          {step("Later →", pan(view, 1, full))}
          <button
            type="button"
            className="chart-button"
            onClick={() => {
              reset.current = true;
              onChange(null);
              announce(`${title}: all ${full} points`);
            }}
          >
            Reset zoom ({hi - lo + 1} of {full})
          </button>
        </>
      ) : (
        <span className="muted">or drag across the chart · click to pin</span>
      )}
    </fieldset>
  );
}

/* ——— Burn panel (owns its metric/granularity controls) ———————————————— */

export const BurnPanel = memo(function BurnPanel({
  daily,
  projectId,
}: {
  daily: DayRow[];
  projectId?: string;
}) {
  const metrics = ["cost", "tokens", "sessions"] as const;
  const granularities = ["day", "week", "month"] as const;
  const [metric, setMetric] = useHashParam<BurnMetric>("burn", "cost", metrics);
  const words = useCostWords();
  const title = { cost: words.Spend, tokens: "Tokens", sessions: "Sessions" }[metric];
  // Day granularity plots one point per calendar day, and a long history
  // collapses into moiré. `fitGranularity` picks the finest bucketing that
  // still gives each point `MIN_PX_PER_POINT`.
  //
  // Two things this must NOT do. It must not measure against `CHART_W`:
  // viewBox units are not pixels — every chart is `width: 100%`, so a
  // 900-unit box paints at ~795px on a laptop and ~360px on a phone, and
  // sizing off the viewBox under-buckets worst exactly where the screen is
  // smallest. And it must not ride in as `useHashParam`'s fallback: that hook
  // captures the fallback once via `useState(read)`, so a width-derived
  // default would freeze at whatever the first paint measured.
  //
  // So the URL carries an explicit `"auto"` instead, and the fit is derived
  // on every render from the measured width. An explicit `by=day` still wins
  // and still survives a resize.
  const filled = useMemo(() => fillDailyGaps(daily), [daily]);
  const [wrapRef, renderedWidth] = useRenderedWidth<HTMLDivElement>();
  const [byParam, setBy] = useHashParam<Granularity | "auto">("by", "auto", [
    "auto",
    ...granularities,
  ]);
  const granularity =
    byParam === "auto"
      ? fitGranularity(filled.length, Math.floor(renderedWidth / MIN_PX_PER_POINT))
      : byParam;
  const setGranularity = setBy as (next: Granularity) => void;
  const series = useMemo(() => bucketSeries(filled, granularity), [filled, granularity]);
  const values = useMemo(() => series.map((p) => metricValue(p, metric)), [series, metric]);
  const labels = useMemo(() => series.map((p) => p.label), [series]);
  const hrefOf = useCallback(
    (label: string) =>
      series.some((p) => p.label === label && p.sessions > 0)
        ? callDaysHref(bucketRange(label, granularity), projectId)
        : undefined,
    [series, granularity, projectId],
  );
  const total = seriesTotal(daily, metric);
  const peakIdx = values.reduce((b, v, i) => (v > (values[b] ?? -1) ? i : b), 0);
  const avg = seriesAverage(values, metric);
  return (
    // The ref rides the panel wrapper, not the chart itself: the SVG lives
    // inside LineChart, and the wrapper is the same width the chart paints at.
    <div ref={wrapRef}>
      <div className="trend-head">
        <h2>Burn</h2>
        <span className="seg-group">
          metric{" "}
          <Seg
            label="Burn metric"
            options={["cost", "tokens", "sessions"]}
            value={metric}
            onChange={setMetric}
          />
          <span className="seg-gap" />
          by{" "}
          <Seg
            label="Granularity"
            options={["day", "week", "month"]}
            value={granularity}
            onChange={setGranularity}
          />
        </span>
      </div>
      {series.length === 0 ? (
        <EmptyNotice>No dated sessions in the index.</EmptyNotice>
      ) : (
        <>
          <p className="muted">
            {fmt(metric, total)} total · peak {fmt(metric, values[peakIdx] ?? 0)} (
            {series[peakIdx]?.label}) · {metric === "sessions" ? count(avg) : fmt(metric, avg)}/
            {granularity} avg
          </p>
          <LineChart
            values={values}
            labels={labels}
            format={(v) => fmt(metric, v)}
            height={220}
            area
            title={title}
            hrefOf={hrefOf}
          />
        </>
      )}
    </div>
  );
});

/* ——— Model mix stacked area ————————————————————————————————————————— */

/** Distinct band colors (`mix-0`…`mix-6`). Past this the tail folds into one
 *  "other" band — reusing a color would make two bands claim one swatch. */
const MAX_MIX_BANDS = 7;
/** The band fill colors, in `mix-0`…`mix-6` order — mirrors styles.css so the
 *  tooltip keys match the stacked bands. */
const MIX_COLORS = [
  "var(--signal)",
  "var(--teal)",
  "var(--data-violet)",
  "var(--red)",
  "var(--data-blue)",
  "var(--data-clay)",
  "var(--data-neutral)",
];
/** Past this many days the tabular fallback buckets by ISO week; a two-year
 *  daily table is data, not a reading. */
const MIX_TABLE_MAX_DAYS = 92;

export const ModelMix = memo(function ModelMix({
  rows,
  projectId,
}: {
  rows: ModelDayRow[];
  projectId?: string;
}) {
  // Guard here so the chart body's hooks stay unconditional (rules of hooks).
  if (rows.length === 0) return <EmptyNotice>No dated model usage in the index.</EmptyNotice>;
  return <ModelMixChart rows={rows} projectId={projectId} />;
});

/** Half the width of the column a one-day model mix is drawn as. */
const LONE_DAY_HALF_W = 40;

function ModelMixChart({ rows, projectId }: { rows: ModelDayRow[]; projectId?: string }) {
  const words = useCostWords();
  const firstDay = rows[0]?.day ?? "";
  const lastDay = rows[rows.length - 1]?.day ?? "";
  const modelTotals = new Map<string, number>();
  for (const r of rows) modelTotals.set(r.model, (modelTotals.get(r.model) ?? 0) + r.cost);
  const ranked = [...modelTotals.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] === "other" ? 1 : -1))
    .map(([m]) => m);
  // Keep the top N-1 as themselves and fold the tail into one labelled band, so
  // every band on screen owns exactly one color.
  const folded = ranked.length > MAX_MIX_BANDS ? ranked.slice(MAX_MIX_BANDS - 1) : [];
  const otherLabel = folded.length > 0 ? `other (${folded.length} models)` : null;
  const foldedSet = new Set(folded);
  const bandOf = (model: string) => (foldedSet.has(model) ? (otherLabel as string) : model);
  const models = otherLabel ? [...ranked.slice(0, MAX_MIX_BANDS - 1), otherLabel] : [...ranked];
  const totals = new Map<string, number>();
  for (const [model, cost] of modelTotals) {
    const band = bandOf(model);
    totals.set(band, (totals.get(band) ?? 0) + cost);
  }
  const grandTotal = [...totals.values()].reduce((s, v) => s + v, 0);
  const days = calendarDays(firstDay, lastDay);
  const byDay = new Map<string, Map<string, number>>();
  for (const r of rows) {
    let m = byDay.get(r.day);
    if (!m) {
      m = new Map();
      byDay.set(r.day, m);
    }
    const band = bandOf(r.model);
    m.set(band, (m.get(band) ?? 0) + r.cost);
  }
  const W = CHART_W;
  const pad = CHART_PAD;
  const { ref, scale, H } = useChartFrame(220);
  const maxTotal = Math.max(
    ...days.map((d) => models.reduce((s, m) => s + (byDay.get(d)?.get(m) ?? 0), 0)),
    1e-9,
  );
  const x = xScale(days.length, W, pad);
  // One day has no width to fill between, so its bands become one stacked column.
  const edges = days.length === 1 ? [-LONE_DAY_HALF_W, LONE_DAY_HALF_W] : [0];
  const y = (v: number) => H - pad - (v / maxTotal) * (H - pad * 2);
  // Cumulative tops per band: band k fills between top(k-1) and top(k).
  const cum = days.map(() => 0);
  const bands = models.map((model, mi) => {
    const lower = [...cum];
    days.forEach((d, i) => {
      cum[i] = (cum[i] ?? 0) + (byDay.get(d)?.get(model) ?? 0);
    });
    const upper = [...cum];
    const along = (tops: number[]) =>
      tops.flatMap((v, i) => edges.map((dx) => `${(x(i) + dx).toFixed(1)},${y(v).toFixed(1)}`));
    const path = `M ${[...along(upper), ...along(lower).reverse()].join(" L ")} Z`;
    return { model, path, cls: `mix-${mi}` };
  });
  const share = (v: number) => (grandTotal > 0 ? `${((v / grandTotal) * 100).toFixed(0)}%` : "—");
  // Crosshair finds the day; the tooltip lists every band at that day. A legend
  // hover emphasizes one band across the stack (the second, standalone cursor).
  const { hover, pinned, bind } = usePointerIndex(days.length, lineLocate(days.length, W, pad), W);
  const hd = activeAt(hover, days, days.length, x);
  const [focusBand, setFocusBand] = useState<string | null>(null);
  const dayTotal = (day: string) => models.reduce((s, m) => s + (byDay.get(day)?.get(m) ?? 0), 0);
  return (
    <>
      <div className="chart-wrap">
        <svg
          ref={ref}
          className="burnchart hoverable"
          viewBox={`0 0 ${W} ${H}`}
          style={chartBox(W, H)}
          role="img"
          aria-label={`Daily ${words.spend} per model as a stacked area chart across ${bands.length} models`}
          {...bind}
        >
          <title>{`${words.Spend} per model over time`}</title>
          {bands.map((b) => (
            <path
              key={b.model}
              className={`mix-band ${b.cls}${focusBand === b.model ? " hot" : ""}${
                focusBand && focusBand !== b.model ? " dim" : ""
              }`}
              d={b.path}
            />
          ))}
          {/* After the bands, so a label's backdrop sits on top — see YAxis's doc. */}
          <YAxis max={maxTotal} y={y} format={usd} scale={scale} />
          {hd && <Crosshair x={hd.x} bottom={H - pad} top={pad} pinned={pinned} />}
        </svg>
        {hd && (
          <ChartTip x={hd.x} width={W} pinned={pinned}>
            <TipHead>{hd.p}</TipHead>
            {models.map((m, mi) => {
              const v = byDay.get(hd.p)?.get(m) ?? 0;
              return v > 0 ? (
                <TipRow
                  key={m}
                  label={m}
                  value={usd(v)}
                  color={MIX_COLORS[mi % MIX_COLORS.length]}
                  keyKind="swatch"
                />
              ) : null;
            })}
            <TipRow label="total" value={usd(dayTotal(hd.p))} />
            {pinned && (
              <SessionsLink
                href={
                  byDay.has(hd.p) ? callDaysHref({ start: hd.p, end: hd.p }, projectId) : undefined
                }
              />
            )}
          </ChartTip>
        )}
      </div>
      <div className="axis">
        <span>{days[0]}</span>
        <span>{days[days.length - 1]}</span>
      </div>
      <div className="legend">
        {bands.map((b) => (
          <button
            type="button"
            key={b.model}
            className="legend-item interactive"
            onMouseEnter={() => setFocusBand(b.model)}
            onMouseLeave={() => setFocusBand(null)}
            onFocus={() => setFocusBand(b.model)}
            onBlur={() => setFocusBand(null)}
          >
            <span className={`legend-swatch ${b.cls}`} />
            {b.model} · {usd(totals.get(b.model) ?? 0)} · {share(totals.get(b.model) ?? 0)}
          </button>
        ))}
      </div>
      {otherLabel && (
        <p className="muted spark-cap">
          “{otherLabel}” folds {folded.join(", ")}.
        </p>
      )}
      <ModelMixTable bands={models} days={days} byDay={byDay} projectId={projectId} />
    </>
  );
}

/** The model mix's tabular fallback: the daily series the bands are built from,
 *  bucketed by ISO week once a daily table stops being readable. */
function ModelMixTable({
  bands,
  days,
  byDay,
  projectId,
}: {
  bands: string[];
  days: string[];
  byDay: Map<string, Map<string, number>>;
  projectId?: string;
}) {
  const bucketed = days.length > MIX_TABLE_MAX_DAYS;
  const periods = new Map<string, Map<string, number>>();
  for (const day of days) {
    const key = bucketed ? weekOf(day) : day;
    let into = periods.get(key);
    if (!into) {
      into = new Map<string, number>();
      periods.set(key, into);
    }
    for (const [band, cost] of byDay.get(day) ?? []) into.set(band, (into.get(band) ?? 0) + cost);
  }
  const entries = [...periods.entries()].filter(([, m]) => [...m.values()].some((v) => v > 0));
  return (
    <DataDetails name="model mix">
      {() => (
        <>
          <p className="muted spark-cap">
            {bucketed ? "bucketed by ISO week" : "one row per day"} · {entries.length} periods ·
            dollars per model
          </p>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Period</th>
                  {bands.map((b) => (
                    <th key={b} className="num">
                      {b}
                    </th>
                  ))}
                  <th className="num">Total</th>
                </tr>
              </thead>
              <tbody>
                {entries.map(([key, m]) => (
                  <tr key={key}>
                    <td>
                      <a
                        href={callDaysHref(bucketRange(key, bucketed ? "week" : "day"), projectId)}
                      >
                        {bucketed ? `wk ${key}` : key}
                      </a>
                    </td>
                    {bands.map((b) => (
                      <td key={b} className="num">
                        {usd(m.get(b) ?? 0)}
                      </td>
                    ))}
                    <td className="num">{usd(bands.reduce((s, b) => s + (m.get(b) ?? 0), 0))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </DataDetails>
  );
}

/* ——— Cost × duration scatter (efficiency frontier) ————————————————— */

export type ScatterX = "wall" | "active";

/** Below this many plotted points, dots stay fully opaque — there's no
 *  overplotting to correct for yet. */
const SCATTER_DENSE_REF = 50;
/** However dense the plot gets, a dot never fades past this — some ink has to
 *  survive so the corner still reads as "many points", not "empty". */
const SCATTER_MIN_OPACITY = 0.08;

/**
 * Per-dot opacity that falls off with point count so the dense, cheap-and-short
 * corner (where sessions pile up) doesn't collapse into one saturated blob —
 * the opposite of what makes that corner worth reading. Total "ink" (opacity ×
 * count) grows only as √n, the standard overplotting fix for scatter plots;
 * simpler than binning and doesn't need a second visual language on the chart.
 */
function scatterDotOpacity(n: number): number {
  if (n <= SCATTER_DENSE_REF) return 1;
  return Math.max(Math.sqrt(SCATTER_DENSE_REF / n), SCATTER_MIN_OPACITY);
}

function ScatterDot({
  cx,
  cy,
  active,
  linked,
  density,
}: {
  cx: number;
  cy: number;
  active?: boolean;
  /** Whether this point opens a session on click (wrapped in an `<a>` by the
   *  caller) — unlinked points get a hollow, muted treatment so they don't
   *  read as clickable. */
  linked: boolean;
  /** Density-scaled opacity for the common (non-hovered) case; ignored once
   *  `active`, where the shared `.dot.active` rule takes over so the nearest
   *  point still pops regardless of how faint the plot is. */
  density: number;
}) {
  const cls = ["dot", active && "active", !linked && "unlinked"].filter(Boolean).join(" ");
  return (
    <circle
      cx={cx}
      cy={cy}
      r={active ? 5 : 3.5}
      className={cls}
      style={active || !linked ? undefined : { opacity: density }}
    />
  );
}

export const Scatter = memo(function Scatter({
  points,
  xAxis,
}: {
  points: ScatterSession[];
  xAxis: ScatterX;
}) {
  const usable = useMemo(() => points.filter((p) => p.cost > 0), [points]);
  // Sessions with no recorded cost can't place on a cost axis at all — dropped
  // from the plot AND its table, so the caption below has to say so rather
  // than let the count quietly read as "covered everything".
  const dropped = points.length - usable.length;
  const dotOpacity = scatterDotOpacity(usable.length);
  const W = CHART_W;
  const pad = 10;
  const { ref, scale, H } = useChartFrame(260);
  const xv = (p: ScatterSession) => (xAxis === "wall" ? p.durationMs : p.activeMs);
  const maxX = maxOf(usable.map(xv), 1);
  const maxY = maxOf(
    usable.map((p) => p.cost),
    1e-9,
  );
  // sqrt scales keep the dense cheap-and-short corner readable.
  const x = (p: ScatterSession) => pad + Math.sqrt(xv(p) / maxX) * (W - pad * 2);
  const y = (p: ScatterSession) => H - pad - Math.sqrt(p.cost / maxY) * (H - pad * 2);
  // The y grid is drawn on the same sqrt scale the dots sit on, so a labelled
  // line means what it says.
  const yOf = (v: number) => H - pad - Math.sqrt(v / maxY) * (H - pad * 2);
  // Nearest-point hit test: the reader only has to be closest, not dead-center
  // on a 3.5px dot. Hooks run before the empty-state early return.
  const { hover, pinned, bind } = usePointerNearest(usable, (p) => p.path, x, y, W, H);
  const hp = hover !== null ? usable[hover] : null;
  // Built once per series, not per hover; the active point is drawn on top.
  // biome-ignore lint/correctness/useExhaustiveDependencies: x/y are pure functions of these
  const dots = useMemo(
    () =>
      usable.map((p) =>
        link.sessionRow(p) ? (
          // Pointer-only: hundreds of unnamed links inside a role="img" would
          // block the keyboard from everything after the chart. The data table
          // below lists the same links by title.
          <a key={p.path} href={link.sessionRow(p)} tabIndex={-1}>
            <ScatterDot cx={x(p)} cy={y(p)} linked density={dotOpacity} />
          </a>
        ) : (
          <ScatterDot key={p.path} cx={x(p)} cy={y(p)} linked={false} density={dotOpacity} />
        ),
      ),
    [usable, xAxis, H, dotOpacity],
  );
  if (usable.length === 0) return <EmptyNotice>No timed, costed sessions yet.</EmptyNotice>;
  return (
    <>
      <div className="chart-wrap">
        <svg
          ref={ref}
          className="scatter"
          viewBox={`0 0 ${W} ${H}`}
          style={chartBox(W, H)}
          role="img"
          aria-label={`Session cost by ${xAxis === "wall" ? "wall time" : "active time"} scatter plot`}
          {...bind}
        >
          <title>Session cost vs duration</title>
          {/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: the links are tabIndex -1, pointer-only */}
          <g aria-hidden="true">
            {dots}
            {hp && (
              <ScatterDot cx={x(hp)} cy={y(hp)} active linked={!!link.sessionRow(hp)} density={1} />
            )}
          </g>
          {/* After the dots, so a label's backdrop sits on top — see YAxis's doc. */}
          <YAxis max={maxY} y={yOf} format={usd} width={W} pad={pad} scale={scale} />
        </svg>
        {hp && (
          <ChartTip
            x={x(hp)}
            width={W}
            pinned={pinned}
            // Away from the point, so a tap does not hide what it picked.
            y={y(hp) < H / 2 ? { bottom: 0 } : undefined}
          >
            <TipHead>{hp.title ?? hp.sessionId ?? "session"}</TipHead>
            <TipRow label="cost" value={usd(hp.cost)} color="var(--signal)" />
            <TipRow label="wall" value={duration(hp.durationMs)} />
            <TipRow label="active" value={duration(hp.activeMs)} />
            <TipRow label="turns" value={count(hp.turns)} />
            {pinned && link.sessionRow(hp) ? (
              <a href={link.sessionRow(hp)}>open session →</a>
            ) : null}
          </ChartTip>
        )}
      </div>
      <div className="axis">
        <span>0</span>
        <span>
          {xAxis} time → {duration(maxX)}
        </span>
      </div>
      {dropped > 0 && (
        <p className="muted spark-cap">
          {count(dropped)} session{dropped === 1 ? "" : "s"} with no recorded cost{" "}
          {dropped === 1 ? "is" : "are"} not plotted.
        </p>
      )}
      <DataDetails name="cost × duration">
        {() => (
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Session</th>
                  <th className="num">Cost</th>
                  <th className="num">Wall</th>
                  <th className="num">Active</th>
                  <th className="num">Turns</th>
                </tr>
              </thead>
              <tbody>
                {usable.map((point) => (
                  <tr key={point.path}>
                    <td>
                      <SessionLink row={point} />
                    </td>
                    <td className="num">{usd(point.cost)}</td>
                    <td className="num">{duration(point.durationMs)}</td>
                    <td className="num">{duration(point.activeMs)}</td>
                    <td className="num">{count(point.turns)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataDetails>
    </>
  );
});

/** Scatter with its own x-axis toggle and section head. */
export const ScatterPanel = memo(function ScatterPanel({ points }: { points: ScatterSession[] }) {
  const axes = ["wall", "active"] as const;
  const [xAxis, setXAxis] = useHashParam<ScatterX>("scatter", "wall", axes);
  return (
    <>
      <div className="trend-head">
        <h2>Cost × duration</h2>
        <span className="seg-group">
          x-axis{" "}
          <Seg
            label="Scatter x-axis"
            options={["wall", "active"]}
            value={xAxis}
            onChange={setXAxis}
          />
          <span className="muted">
            {" "}
            · sqrt scales · filled dots open their session, hollow dots aren’t linked to one
          </span>
        </span>
      </div>
      <Scatter points={points} xAxis={xAxis} />
    </>
  );
});
