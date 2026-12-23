import {
  type MouseEvent,
  memo,
  type PointerEvent,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { EmptyNotice } from "./AsyncNotice.tsx";
import { pct, type SessionAnalysis, shareOf, type Turn } from "./api.ts";
import {
  ChartTip,
  claimClick,
  TipHead,
  TipRow,
  useEscape,
  useOutsideClick,
} from "./chart-hover.tsx";
import { nextTip, type Tip, type TipEvent } from "./chart-pin.ts";
import { maxOf, minOf } from "./extent.ts";
import { count, duration, usd } from "./format.ts";
import { type LaneDot, mergeLaneDots } from "./timeline-dots.ts";
import {
  CHART_TEXT_PX,
  CHART_W,
  ChartData,
  chartBox,
  type DataColumn,
  useChartFrame,
} from "./trend-charts.tsx";
import { useWindowed } from "./useWindowed.tsx";

interface TimedTurn {
  turn: Turn;
  startMs: number;
  endMs: number;
  calls: { ms: number; hasError: boolean; ci: number }[];
}

/** One drawn lane, in viewBox units. */
interface Lane {
  turn: Turn;
  startMs: number;
  x: number;
  width: number;
  flags: string[];
  dots: LaneDot[];
}

const TIMELINE_WINDOW = 200;
/** Rendered lane height; the svg's viewBox is sized so this holds at any width. */
const LANE_PX = 16;
const PAD_PX = 4;
const DOT_PX = 3;
/** Matches `.timelinewrap`'s max-height: past it, lanes are below the fold. */
const VIEWPORT_PX = 480;
/** How close the pointer has to be to a dot to read that call. */
const DOT_REACH_PX = 6;

const TimelineMarks = memo(function TimelineMarks({
  lanes,
  scale,
}: {
  lanes: Lane[];
  scale: number;
}) {
  return lanes.map((lane, i) => {
    const top = (i * LANE_PX + PAD_PX) * scale;
    return (
      <g key={lane.turn.index}>
        <text
          className="tl-label"
          x={2 * scale}
          y={top + 10 * scale}
          style={{ fontSize: CHART_TEXT_PX * scale }}
        >
          #{lane.turn.index + 1}
        </text>
        <rect
          className={`tl-turn${lane.flags.length > 0 ? " flagged" : ""}`}
          x={lane.x}
          y={top + 2 * scale}
          width={lane.width}
          height={8 * scale}
          rx={2 * scale}
        />
        {lane.dots.map((dot) => (
          <circle
            key={`${dot.x}.${dot.sidechain}.${dot.error}`}
            className={`tl-call${dot.sidechain ? " side" : ""}${dot.error ? " err" : ""}`}
            cx={dot.x}
            cy={top + 6 * scale}
            r={DOT_PX * scale}
          />
        ))}
      </g>
    );
  });
});

/** Where the pointer is: a lane, maybe a dot on it, and that point in pixels of
 *  the scrolled content. */
interface TimelineHover {
  lane: number;
  dot: LaneDot | null;
  x: number;
  y: number;
}

/** What marks a lane red. Deliberately the user-intervention subset, not the full
 *  `turnFlags` thrash predicate: a red lane means "the human stepped in here"; tool
 *  errors already mark their own call dots. */
const laneFlags = (turn: Turn): string[] => [
  ...(turn.interrupted ? ["interrupted"] : []),
  ...(turn.correction ? ["correction prompt"] : []),
];

const sameTarget = (a: TimelineHover, b: TimelineHover) =>
  a.lane === b.lane && a.dot?.x === b.dot?.x;

/** Gantt: one lane per turn across the session's wall clock; dots are API
 * calls (teal = sidechain, red ring = a tool error inside the call). */
export function SessionTimeline({ a }: { a: SessionAnalysis }) {
  // Geometry is parsed once per session — huge sessions have tens of
  // thousands of calls, and Date.parse per render would jank every re-render.
  const timed = useMemo<TimedTurn[]>(
    () =>
      a.turns.flatMap((turn) => {
        const startMs = turn.startTime ? Date.parse(turn.startTime) : Number.NaN;
        const endMs = turn.endTime ? Date.parse(turn.endTime) : Number.NaN;
        if (Number.isNaN(startMs) || Number.isNaN(endMs)) return [];
        const calls = turn.apiCalls.flatMap((call, ci) => {
          const ms = call.timestamp ? Date.parse(call.timestamp) : Number.NaN;
          if (Number.isNaN(ms)) return [];
          return [{ ms, hasError: call.steps.some((s) => s.status === "error"), ci }];
        });
        calls.sort((p, q) => p.ms - q.ms);
        return [{ turn, startMs, endMs, calls }];
      }),
    [a],
  );
  const { limit, more } = useWindowed("timeline", timed.length, TIMELINE_WINDOW);
  const { ref, scale } = useChartFrame(0);
  const { t0, span } = useMemo(() => {
    const start = minOf(timed.map((t) => t.startMs));
    return { t0: start, span: Math.max(maxOf(timed.map((t) => t.endMs)) - start, 1) };
  }, [timed]);
  const shown = useMemo(() => timed.slice(0, limit), [timed, limit]);
  const digits = String(timed[timed.length - 1]?.turn.index ?? 0).length + 1;
  // Room for the turn numbers, then the plot.
  const left = (digits * CHART_TEXT_PX * 0.62 + 12) * scale;
  const lanes = useMemo<Lane[]>(() => {
    const x = (ms: number) => left + ((ms - t0) / span) * (CHART_W - left - 8 * scale);
    return shown.map(({ turn, startMs, endMs, calls }) => ({
      turn,
      startMs,
      x: x(startMs),
      width: Math.max(x(endMs) - x(startMs), 2 * scale),
      flags: laneFlags(turn),
      dots: mergeLaneDots(
        calls.map(({ ms, hasError, ci }) => {
          const call = turn.apiCalls[ci] as Turn["apiCalls"][number];
          return {
            x: x(ms),
            cost: call.cost.total,
            model: call.model,
            stopReason: call.stopReason,
            sidechain: call.isSidechain,
            error: hasError,
          };
        }),
        DOT_PX * 0.5 * scale,
      ),
    }));
  }, [shown, t0, span, left, scale]);
  const columns = useMemo<DataColumn<TimedTurn>[]>(
    () => [
      { heading: "Turn", cell: (t) => `#${t.turn.index + 1}` },
      { heading: "Starts", cell: (t) => `+${duration(t.startMs - t0)}` },
      { heading: "Lasts", cell: (t) => duration(t.endMs - t.startMs) },
      { heading: "Cost", cell: (t) => usd(t.turn.cost.total) },
      { heading: "Calls", cell: (t) => count(t.turn.apiCalls.length) },
      {
        heading: "By subagents",
        cell: (t) => count(t.turn.apiCalls.filter((c) => c.isSidechain).length),
      },
      {
        heading: "With a tool error",
        cell: (t) => count(t.calls.filter((c) => c.hasError).length),
      },
      { heading: "You stepped in", text: true, cell: (t) => laneFlags(t.turn).join(", ") },
      { heading: "Prompt", text: true, cell: (t) => t.turn.prompt.slice(0, 80) },
    ],
    [t0],
  );
  const [hover, setHover] = useState<Tip<TimelineHover> | null>(null);
  const pinned = hover?.pinned === true;
  // The tooltip tracks the pointer, so a move within one point still updates.
  const apply = (event: TipEvent<TimelineHover>) =>
    setHover((prev) => nextTip(prev, event, sameTarget, true));
  const clear = () => apply({ type: "dismiss" });
  useEscape(hover !== null, clear);
  useOutsideClick(pinned, setHover, clear);
  const scroller = useRef<HTMLElement>(null);
  const [, moved] = useReducer((n: number) => n + 1, 0);

  if (timed.length === 0) return <EmptyNotice>No timed turns in this session.</EmptyNotice>;

  const heightPx = shown.length * LANE_PX + PAD_PX * 2;
  const H = heightPx * scale;
  const locate = (e: MouseEvent<SVGSVGElement>): TimelineHover | undefined => {
    const svg = e.currentTarget.getBoundingClientRect();
    if (svg.width === 0) return;
    const i = Math.floor((e.clientY - svg.top - PAD_PX) / LANE_PX);
    const lane = lanes[i];
    if (!lane) return;
    const px = (e.clientX - svg.left) * scale;
    let dot: LaneDot | null = null;
    for (const d of lane.dots) {
      const reach = Math.abs(d.x - px);
      if (reach <= DOT_REACH_PX * scale && (!dot || reach < Math.abs(dot.x - px))) dot = d;
    }
    return { lane: i, dot, x: e.clientX - svg.left, y: e.clientY - svg.top };
  };
  /** The tooltip's place over the scroll box, or null while its lane is scrolled
   *  out of sight. Read off the box on every render, so a pinned tooltip moves
   *  with its lane. */
  const anchor = () => {
    const el = scroller.current;
    const svg = el?.querySelector("svg");
    if (!el || !svg || !hover) return null;
    const box = el.getBoundingClientRect();
    const drawn = svg.getBoundingClientRect();
    const left = drawn.left - box.left + hover.x;
    const top = drawn.top - box.top + hover.y;
    if (top < 0 || top > box.height || left < 0 || left > box.width) return null;
    const y =
      top < box.height / 2 ? { top: top + LANE_PX } : { bottom: box.height - top + LANE_PX };
    return { left, width: box.width, y };
  };
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const at = locate(e);
    apply(at ? { type: "move", at } : { type: "leave" });
  };
  const bind = {
    onPointerMove: move,
    onPointerDown: move,
    onPointerLeave: () => apply({ type: "leave" }),
    // Click (or tap) holds the tooltip, as on the other charts.
    onClick: (e: MouseEvent<SVGSVGElement>) => {
      claimClick(e, setHover);
      apply({ type: "tap", at: locate(e) });
    },
  };
  const lane = hover ? lanes[hover.lane] : undefined;
  const at = anchor();
  const overflows = heightPx > VIEWPORT_PX;
  return (
    <section>
      <p className="muted">
        {duration(span)} wall · {duration(a.totals.activeMs)} active · one lane per turn, dots are
        API calls
        {timed.length > limit ? ` · showing ${limit}/${timed.length} turns` : ""}
      </p>
      <div className="legend">
        <span className="legend-item">
          <span className="legend-swatch tl-turn" />
          turn lane
        </span>
        <span className="legend-item">
          <span className="legend-swatch tl-turn-flagged" />
          interrupted or correction turn
        </span>
        <span className="legend-item">
          <span className="legend-swatch tl-call" />
          API call
        </span>
        <span className="legend-item">
          <span className="legend-swatch tl-call-side" />
          subagent (sidechain) call
        </span>
        <span className="legend-item">
          <span className="legend-swatch tl-call-err" />
          tool error in that call
        </span>
      </div>
      <div className="chart-wrap">
        <section
          ref={scroller}
          className="timelinewrap"
          aria-label="Session timeline, scrollable"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll container has to be focusable to be scrolled from the keyboard
          tabIndex={0}
          onScroll={pinned ? moved : clear}
        >
          <svg
            ref={ref}
            className="timeline"
            viewBox={`0 0 ${CHART_W} ${H}`}
            style={chartBox(CHART_W, H)}
            role="img"
            aria-label={`Session timeline showing ${shown.length} turns and their API calls`}
            {...bind}
          >
            <title>Session timeline</title>
            {lane && hover && (
              <rect
                className="tl-hot"
                x={0}
                y={(hover.lane * LANE_PX + 2) * scale}
                width={CHART_W}
                height={LANE_PX * scale}
              />
            )}
            <TimelineMarks lanes={lanes} scale={scale} />
          </svg>
        </section>
        {lane && hover && at && (
          <ChartTip x={at.left} width={at.width} y={at.y} pinned={pinned}>
            <TipHead>
              turn #{lane.turn.index + 1} · +{duration(lane.startMs - t0)}
            </TipHead>
            <TipRow
              label="turn cost"
              value={`${usd(lane.turn.cost.total)} (${pct(
                shareOf(lane.turn.cost.total, a.totals.cost.total),
              )})`}
            />
            <TipRow label="calls" value={String(lane.turn.apiCalls.length)} />
            {hover.dot && (
              <TipRow
                label={
                  hover.dot.calls > 1
                    ? `${hover.dot.calls} calls here`
                    : (hover.dot.model ?? "call")
                }
                value={usd(hover.dot.cost)}
                color={hover.dot.sidechain ? "var(--teal)" : "var(--signal)"}
                keyKind="swatch"
              />
            )}
            {hover.dot?.sidechain && <div className="tip-note">subagent call</div>}
            {hover.dot?.error && <div className="tip-note">⚠ tool error in this call</div>}
            {lane.flags.length > 0 && <div className="tip-note">⚠ {lane.flags.join(" · ")}</div>}
            {lane.turn.prompt && <div className="tip-note">{lane.turn.prompt.slice(0, 140)}</div>}
          </ChartTip>
        )}
      </div>
      <div className="axis">
        <span>start</span>
        {overflows && <span>↕ scroll for all {shown.length} turns</span>}
        <span>{duration(span)}</span>
      </div>
      <ChartData name="timeline" rows={shown} columns={columns} />
      {more}
    </section>
  );
}
