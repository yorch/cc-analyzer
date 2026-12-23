import { memo, useMemo, useState } from "react";
import { EmptyNotice } from "./AsyncNotice.tsx";
import {
  type BurnGap,
  type BurnPoint,
  buildBurnSeries,
  buildCacheSeries,
  buildContextSeries,
  buildGapMarkers,
  buildTurnSeries,
  burstAttributionNote,
  type CachePoint,
  type CacheSeries,
  type Compaction,
  type ContextPoint,
  type ContextSeries,
  cumulativeShares,
  headroomTarget,
  modelMixRows,
  pct,
  pctOfLimit,
  projectHeadroom,
  type SessionAnalysis,
  type SessionModelRow,
  type SidechainBurst,
  shareOf,
  summarizeCompactions,
  type TurnPoint,
  turnCostShape,
  turnFlags,
} from "./api.ts";
import {
  ActiveDot,
  activeAt,
  barLocate,
  ChartTip,
  Crosshair,
  type HoverController,
  type IndexHover,
  lineLocate,
  TipHead,
  TipRow,
  usePointerIndex,
} from "./chart-hover.tsx";
import { linePath } from "./chart-path.ts";
import { maxOf } from "./extent.ts";
import { count, duration, usd } from "./format.ts";
import { MiniBar } from "./MiniBar.tsx";
import { useHashParam } from "./router.ts";
import { Seg } from "./Seg.tsx";
import {
  CHART_PAD,
  CHART_W,
  ChartData,
  chartBox,
  type DataColumn,
  fmt,
  LineMarks,
  useChartFrame,
  valueScale,
  xScale,
  YAxis,
} from "./trend-charts.tsx";

/** Session-scoped charts: context-window fill (with compaction markers),
 * cache efficiency, cumulative burn (with idle-gap markers), per-turn bars,
 * tool activity, model mix, and subagent bursts. Series come from core
 * `chart-series.ts` so these numbers match the TUI charts exactly.
 *
 * `onGoToTurn` / `onGoToTranscript` (when given) let a chart hand a turn number
 * back to the page — the subagent-burst table opens the Turns tab at that turn,
 * and the per-turn bars offer both destinations for the peak turn, so a chart
 * is a step in the trail rather than the end of it. */
export function SessionCharts({
  a,
  onGoToTurn,
  onGoToTranscript,
}: {
  a: SessionAnalysis;
  onGoToTurn?: (turnIndex: number) => void;
  onGoToTranscript?: (turnIndex: number) => void;
}) {
  const ctx = useMemo(() => buildContextSeries(a), [a]);
  const cache = useMemo(() => buildCacheSeries(ctx), [ctx]);
  const burn = useMemo(() => buildBurnSeries(a), [a]);
  const gaps = useMemo(() => buildGapMarkers(burn, a.totals.idlePeriods), [burn, a]);
  const turns = useMemo(() => buildTurnSeries(a), [a]);
  const models = useMemo(() => modelMixRows(a), [a]);
  const hasKinds = useMemo(() => turns.some((t) => Object.keys(t.kindCounts).length > 0), [turns]);
  // Guard against a payload from an older server (same staleness assumption
  // `insights` is optional for): absent means no bursts, not a crash.
  const bursts = a.sidechainBursts ?? [];
  // Context and cache chart the same per-main-chain-call axis (cache is derived
  // point-for-point from ctx), so one shared cursor drives both: hover either
  // and the same call lights up on the other.
  const callCursor = useState<IndexHover | null>(null);

  if (a.turns.length === 0) {
    return <EmptyNotice>No turns to chart in this session.</EmptyNotice>;
  }

  return (
    <>
      <section className="trend-panel">
        <div className="trend-head">
          <h2>Context window</h2>
          <span className="muted">prompt-side tokens per main-chain API call</span>
        </div>
        <ContextChart ctx={ctx} compactions={a.compactions} cursor={callCursor} />
      </section>

      {ctx.points.length > 0 && (
        <section className="trend-panel">
          <div className="trend-head">
            <h2>Cache efficiency</h2>
            <span className="muted">share of each call's context served from cache</span>
          </div>
          <CacheChart cache={cache} cursor={callCursor} />
        </section>
      )}

      <section className="trend-panel">
        <div className="trend-head">
          <h2>Cumulative cost</h2>
          <span className="muted">running total across every API call</span>
        </div>
        <BurnChart points={burn} gaps={gaps} />
      </section>

      <section className="trend-panel">
        <TurnBars turns={turns} onGoToTurn={onGoToTurn} onGoToTranscript={onGoToTranscript} />
      </section>

      {hasKinds && (
        <section className="trend-panel">
          <ToolActivity turns={turns} />
        </section>
      )}

      {models.length > 1 && (
        <section className="trend-panel">
          <div className="trend-head">
            <h2>Model mix</h2>
            <span className="muted">this session's models, ranked by cost</span>
          </div>
          <ModelMixPanel rows={models} />
        </section>
      )}

      {bursts.length > 0 && (
        <section className="trend-panel">
          <div className="trend-head">
            <h2>Subagent bursts</h2>
            <span className="muted">
              {usd(a.totals.sidechainCost)} total sidechain cost across {bursts.length} burst
              {bursts.length > 1 ? "s" : ""}
            </span>
          </div>
          <SidechainBursts bursts={bursts} onGoToTurn={onGoToTurn} />
        </section>
      )}
    </>
  );
}

/** A short stroke sample for legends whose distinction is a line style — a
 *  dashed compaction marker, the teal subagent line — not a solid fill. */
function LegendLine({ cls, label }: { cls: string; label: string }) {
  return (
    <span className="legend-item">
      <svg className="legend-mark" viewBox="0 0 18 6" aria-hidden="true">
        <line className={cls} x1={0} x2={18} y1={3} y2={3} />
      </svg>
      {label}
    </span>
  );
}

/** A filled sample for legends keyed to a bar or lane color. */
function LegendSwatch({ cls, label }: { cls: string; label: string }) {
  return (
    <span className="legend-item">
      <span className={`legend-swatch ${cls}`} />
      {label}
    </span>
  );
}

/** "2 auto + 1 manual compactions", from the own-compaction trigger split. */
function triggerLabel(triggers: Record<string, number>, total: number): string {
  if (total === 0) return "no compactions";
  const parts = Object.entries(triggers)
    .map(([t, c]) => `${c} ${t}`)
    .join(" + ");
  return `${parts} compaction${total > 1 ? "s" : ""}`;
}

/** A between-calls marker sits between the previous call and the one at `pos`. */
const betweenX = (pos: number, n: number, x: (i: number) => number): number =>
  pos <= 0 ? CHART_PAD : pos >= n ? CHART_W - CHART_PAD : (x(pos - 1) + x(pos)) / 2;

const formatTokens = (v: number): string => count(Math.round(v));
const formatPct = (v: number): string => `${Math.round(v)}%`;

/** The first two columns of the call-indexed charts' data tables. */
const CALL_COLUMN: DataColumn<unknown> = { heading: "Call", cell: (_, i) => i + 1 };
const TURN_COLUMN: DataColumn<{ turnIndex: number }> = {
  heading: "Turn",
  cell: (p) => `#${p.turnIndex + 1}`,
};

/** Markers that sit between two calls, as notes on the call after each one, or
 *  on the last call for what came after it. */
export function notesByCall(
  marks: { pos: number; text: string }[],
  n: number,
): Map<number, string> {
  const notes = new Map<number, string>();
  for (const { pos, text } of marks) {
    const row = Math.min(pos, n - 1);
    const note = `${text} ${pos >= n ? "after" : "before"} this call`;
    notes.set(row, notes.has(row) ? `${notes.get(row)}; ${note}` : note);
  }
  return notes;
}

function ContextChart({
  ctx,
  compactions,
  cursor,
}: {
  ctx: ContextSeries;
  compactions: Compaction[];
  cursor?: HoverController;
}) {
  const { points, markers, peakTokens, contextLimit } = ctx;
  // The one canonical split: own vs subagent vs inherited (see chart-series.ts).
  const b = summarizeCompactions(compactions);
  const headroom = projectHeadroom(ctx);
  const n = points.length;
  const { ref, scale, H } = useChartFrame(220);
  const values = useMemo(() => points.map((p) => p.contextTokens), [points]);
  // When the window size is known, scale to it: the empty headroom above the
  // sawtooth IS the signal (how close this session ran to the ceiling).
  const max = Math.max(peakTokens, contextLimit ?? 0, 1);
  const x = xScale(n);
  const y = valueScale(max, H);
  const t0 = points.find((p) => p.ms !== undefined)?.ms;
  const offset = (ms?: number) => (ms !== undefined && t0 !== undefined ? duration(ms - t0) : "?");
  // A marker sits between the last pre-compaction call and the first one after.
  const markerX = (pos: number) => betweenX(pos, n, x);
  // Clamp the shared cursor to this chart's range: context and cache can differ
  // by a point at the edges, and a stale index from the sibling must not read
  // out of bounds.
  const { hover, pinned, bind } = usePointerIndex(n, lineLocate(n), CHART_W, cursor);
  const active = activeAt(hover, points, n, x);
  const columns = useMemo<DataColumn<ContextPoint>[]>(() => {
    const notes = notesByCall(
      markers.map((m) => ({
        pos: m.pos,
        text: `compaction (${m.compaction.trigger ?? "unknown trigger"}${
          m.reclaimed !== undefined ? `, reclaimed ${count(m.reclaimed)} tokens` : ""
        })`,
      })),
      points.length,
    );
    return [
      CALL_COLUMN,
      TURN_COLUMN,
      { heading: "Context tokens", cell: (p) => count(p.contextTokens) },
      ...(contextLimit
        ? [
            {
              heading: "Of window",
              cell: (p: ContextPoint) => `${pctOfLimit(p.contextTokens, contextLimit)}%`,
            },
          ]
        : []),
      { heading: "Cached", cell: (p) => count(p.cachedTokens) },
      { heading: "Output", cell: (p) => count(p.outputTokens) },
      { heading: "Cost", cell: (p) => usd(p.cost) },
      { heading: "Model", text: true, cell: (p) => p.model },
      ...(notes.size > 0
        ? [{ heading: "Notes", text: true, cell: (_: ContextPoint, i: number) => notes.get(i) }]
        : []),
    ];
  }, [points, markers, contextLimit]);
  if (n === 0) return <EmptyNotice>No main-chain API calls in this session.</EmptyNotice>;
  return (
    <>
      <p className="muted">
        peak {count(peakTokens)} tokens
        {contextLimit
          ? ` (${pctOfLimit(peakTokens, contextLimit)}% of the ${count(contextLimit)} window)`
          : ""}{" "}
        · {triggerLabel(b.triggers, b.own.length)}
        {b.own.length > markers.length && " (some without timestamps, not placed)"}
        {b.inherited > 0 && " · started post-compaction (inherited boundary, not marked)"}
        {b.sidechain > 0 && ` · ${b.sidechain} in subagents (own context windows, not marked)`}
        {headroom &&
          ` · ~${count(headroom.callsToLimit)} calls to ${headroomTarget(headroom, count)} at +${count(
            Math.round(headroom.perCallTokens),
          )} tokens/call`}
      </p>
      <div className="chart-wrap">
        <svg
          ref={ref}
          className="burnchart hoverable"
          viewBox={`0 0 ${CHART_W} ${H}`}
          style={chartBox(CHART_W, H)}
          role="img"
          aria-label={`Context-window token usage over ${n} API calls, peak ${count(peakTokens)} tokens`}
          {...bind}
        >
          <title>Context-window tokens per call</title>
          <LineMarks values={values} max={max} H={H} area />
          {contextLimit && (
            <line
              className="ctx-limit"
              x1={CHART_PAD}
              x2={CHART_W - CHART_PAD}
              y1={y(contextLimit)}
              y2={y(contextLimit)}
            >
              <title>{`context window · ${count(contextLimit)} tokens`}</title>
            </line>
          )}
          {markers.map((m, mi) => (
            <line
              // biome-ignore lint/suspicious/noArrayIndexKey: markers are order-stable
              key={mi}
              className="ctx-marker"
              x1={markerX(m.pos)}
              x2={markerX(m.pos)}
              y1={CHART_PAD}
              y2={H - CHART_PAD}
            >
              <title>{`compaction (${m.compaction.trigger ?? "unknown trigger"}) · +${offset(
                m.compaction.timestamp ? Date.parse(m.compaction.timestamp) : undefined,
              )}${m.compaction.preTokens ? ` · ${count(m.compaction.preTokens)} tokens before` : ""}${
                m.reclaimed !== undefined ? ` · reclaimed ${count(m.reclaimed)} tokens` : ""
              }`}</title>
            </line>
          ))}
          <YAxis max={max} y={y} format={formatTokens} scale={scale} />
          {active && (
            <>
              <Crosshair x={active.x} bottom={H - CHART_PAD} pinned={pinned} />
              <ActiveDot cx={active.x} cy={y(active.p.contextTokens)} />
            </>
          )}
        </svg>
        {active && (
          <ChartTip x={active.x} pinned={pinned}>
            <TipHead>{`call ${active.i + 1} · turn #${active.p.turnIndex + 1} · +${offset(
              active.p.ms,
            )}`}</TipHead>
            <TipRow
              label="context"
              value={`${count(active.p.contextTokens)}${
                contextLimit ? ` (${pctOfLimit(active.p.contextTokens, contextLimit)}%)` : ""
              }`}
              color="var(--signal)"
            />
            <TipRow label="cached" value={count(active.p.cachedTokens)} />
            <TipRow label="output" value={count(active.p.outputTokens)} />
            <TipRow label="cost" value={usd(active.p.cost)} />
            {active.p.model ? <TipRow label="model" value={active.p.model} /> : null}
          </ChartTip>
        )}
      </div>
      <div className="axis">
        <span>call 1</span>
        <span>call {n}</span>
      </div>
      <div className="legend">
        <LegendLine cls="burn-line" label="context tokens" />
        {markers.length > 0 && <LegendLine cls="ctx-marker" label="compaction" />}
        {contextLimit ? <LegendLine cls="ctx-limit" label="context window limit" /> : null}
      </div>
      <ChartData name="context window" rows={points} columns={columns} />
    </>
  );
}

const CACHE_COLUMNS: DataColumn<CachePoint>[] = [
  CALL_COLUMN,
  TURN_COLUMN,
  { heading: "Hit rate", cell: (p) => formatPct(p.hitPct) },
  { heading: "Cached", cell: (p) => count(p.cached) },
  { heading: "Fresh", cell: (p) => count(p.fresh) },
];

/** Per-call cache hit rate on a fixed 0–100% scale — dips are cold starts. */
function CacheChart({ cache, cursor }: { cache: CacheSeries; cursor?: HoverController }) {
  const { points, hitPct, coldCalls } = cache;
  const n = points.length;
  const { ref, scale, H } = useChartFrame(160);
  const values = useMemo(() => points.map((p) => p.hitPct), [points]);
  const x = xScale(n);
  const y = valueScale(100, H);
  const { hover, pinned, bind } = usePointerIndex(n, lineLocate(n), CHART_W, cursor);
  const active = activeAt(hover, points, n, x);
  if (n === 0) return <EmptyNotice>No main-chain API calls in this session.</EmptyNotice>;
  return (
    <>
      <p className="muted">
        hit rate {hitPct}% (token-weighted) · {coldCalls} cold call{coldCalls === 1 ? "" : "s"}
      </p>
      <div className="chart-wrap">
        <svg
          ref={ref}
          className="burnchart hoverable"
          viewBox={`0 0 ${CHART_W} ${H}`}
          style={chartBox(CHART_W, H)}
          role="img"
          aria-label={`Cache hit rate per API call, ${hitPct}% overall`}
          {...bind}
        >
          <title>Cache hit rate per call</title>
          <LineMarks values={values} max={100} H={H} />
          <YAxis max={100} y={y} format={formatPct} scale={scale} />
          {active && (
            <>
              <Crosshair x={active.x} bottom={H - CHART_PAD} pinned={pinned} />
              <ActiveDot cx={active.x} cy={y(active.p.hitPct)} />
            </>
          )}
        </svg>
        {active && (
          <ChartTip x={active.x} pinned={pinned}>
            <TipHead>{`call ${active.i + 1} · turn #${active.p.turnIndex + 1}`}</TipHead>
            <TipRow label="hit rate" value={`${active.p.hitPct}%`} color="var(--signal)" />
            <TipRow label="cached" value={count(active.p.cached)} />
            <TipRow label="fresh" value={count(active.p.fresh)} />
          </ChartTip>
        )}
      </div>
      <div className="axis">
        <span>call 1</span>
        <span>call {n}</span>
      </div>
      <ChartData name="cache efficiency" rows={points} columns={CACHE_COLUMNS} />
    </>
  );
}

function BurnChart({ points, gaps }: { points: BurnPoint[]; gaps: BurnGap[] }) {
  const n = points.length;
  const { ref, scale, H } = useChartFrame(160);
  const values = useMemo(() => points.map((p) => p.cost), [points]);
  const last = points[n - 1];
  const max = Math.max(last?.cost ?? 0, 1e-9);
  const x = xScale(n);
  const y = valueScale(max, H);
  const hasSide = last !== undefined && last.sidechainCost > 0;
  const side = useMemo(
    () =>
      hasSide
        ? linePath(
            points.map((p) => p.sidechainCost),
            xScale(n),
            valueScale(max, H),
          )
        : null,
    [points, hasSide, n, max, H],
  );
  const t0 = points.find((p) => p.ms !== undefined)?.ms;
  const offset = (ms?: number) => (ms !== undefined && t0 !== undefined ? duration(ms - t0) : "?");
  const idleMs = gaps.reduce((s, g) => s + g.durationMs, 0);
  const { hover, pinned, bind } = usePointerIndex(n, lineLocate(n));
  const active = activeAt(hover, points, n, x);
  const columns = useMemo<DataColumn<BurnPoint>[]>(() => {
    const notes = notesByCall(
      gaps.map((g) => ({ pos: g.pos, text: `idle ${duration(g.durationMs)}` })),
      points.length,
    );
    return [
      CALL_COLUMN,
      {
        heading: "At",
        cell: (p) => (p.ms !== undefined && t0 !== undefined ? `+${duration(p.ms - t0)}` : null),
      },
      { heading: "This call", cell: (p) => usd(p.callCost) },
      { heading: "Cumulative", cell: (p) => usd(p.cost) },
      ...(hasSide
        ? [
            { heading: "Of which subagents", cell: (p: BurnPoint) => usd(p.sidechainCost) },
            {
              heading: "Made by",
              text: true,
              cell: (p: BurnPoint) => (p.isSidechain ? "subagent" : "main"),
            },
          ]
        : []),
      ...(notes.size > 0
        ? [{ heading: "Notes", text: true, cell: (_: BurnPoint, i: number) => notes.get(i) }]
        : []),
    ];
  }, [points, gaps, hasSide, t0]);
  if (n === 0 || !last) return <EmptyNotice>No API calls in this session.</EmptyNotice>;
  return (
    <>
      <p className="muted">
        {usd(last.cost)} total
        {last.sidechainCost > 0 ? ` · ${usd(last.sidechainCost)} on subagents` : ""}
        {gaps.length > 0 &&
          ` · ${gaps.length} idle gap${gaps.length > 1 ? "s" : ""} (${duration(idleMs)} idle)`}
      </p>
      <div className="chart-wrap">
        <svg
          ref={ref}
          className="burnchart hoverable"
          viewBox={`0 0 ${CHART_W} ${H}`}
          style={chartBox(CHART_W, H)}
          role="img"
          aria-label={`Cumulative session cost over ${n} API calls, ${usd(last.cost)} total`}
          {...bind}
        >
          <title>Cumulative session cost</title>
          {gaps.map((g) => (
            <line
              key={g.pos}
              className="gap-marker"
              x1={betweenX(g.pos, n, x)}
              x2={betweenX(g.pos, n, x)}
              y1={CHART_PAD}
              y2={H - CHART_PAD}
            >
              <title>{`idle ${duration(g.durationMs)}`}</title>
            </line>
          ))}
          <LineMarks values={values} max={max} H={H} />
          {side && <path className="burn-line side" d={side} />}
          <YAxis max={max} y={y} format={usd} scale={scale} />
          {active && (
            <>
              <Crosshair x={active.x} bottom={H - CHART_PAD} pinned={pinned} />
              {side && <ActiveDot cx={active.x} cy={y(active.p.sidechainCost)} cls="side" />}
              <ActiveDot cx={active.x} cy={y(active.p.cost)} />
            </>
          )}
        </svg>
        {active && (
          <ChartTip x={active.x} pinned={pinned}>
            <TipHead>{`+${offset(active.p.ms)}${
              active.p.isSidechain ? " · sidechain call" : ""
            }`}</TipHead>
            <TipRow label="cumulative" value={usd(active.p.cost)} color="var(--signal)" />
            <TipRow label="this call" value={usd(active.p.callCost)} />
            {side ? (
              <TipRow label="subagent" value={usd(active.p.sidechainCost)} color="var(--teal)" />
            ) : null}
          </ChartTip>
        )}
      </div>
      <div className="axis">
        <span>start</span>
        <span>{offset(points.reduce((m, p) => Math.max(m, p.ms ?? 0), 0) || undefined)}</span>
      </div>
      <div className="legend">
        <LegendLine cls="burn-line" label="total cost" />
        {side && <LegendLine cls="burn-line side" label="subagent (sidechain) cost" />}
        {gaps.length > 0 && <LegendLine cls="gap-marker" label="idle gap" />}
      </div>
      <ChartData name="cumulative cost" rows={points} columns={columns} />
    </>
  );
}

type TurnMetric = "cost" | "tokens" | "calls" | "depth" | "time";

const turnValue = (t: TurnPoint, m: TurnMetric): number =>
  m === "cost"
    ? t.cost
    : m === "tokens"
      ? t.ioTokens + t.cacheTokens
      : m === "calls"
        ? t.apiCalls
        : m === "depth"
          ? t.mainApiCalls
          : (t.wallMs ?? 0);

/** Metric label: dollars for cost, durations for time, counts otherwise. */
const fmtTurn = (m: TurnMetric, v: number): string => (m === "time" ? duration(v) : fmt(m, v));

/** The four cost categories, bottom-up in stacking order. `color` mirrors each
 *  segment's fill in styles.css, so the tooltip key matches the bar. */
const COST_SEGS = [
  { cls: "tb-input", key: "costInput", label: "input", color: "var(--signal)" },
  { cls: "tb-output", key: "costOutput", label: "output", color: "var(--teal)" },
  { cls: "tb-write", key: "costCacheWrite", label: "cache write", color: "var(--data-violet)" },
  { cls: "tb-read", key: "costCacheRead", label: "cache read", color: "var(--data-blue)" },
] as const;

/** What the per-turn bars and their tooltip say about a turn, whatever metric
 *  the bars are drawn in. */
export const TURN_COLUMNS: DataColumn<TurnPoint>[] = [
  { heading: "Cost", cell: (t) => usd(t.cost) },
  ...COST_SEGS.map((s) => ({ heading: `Cost: ${s.label}`, cell: (t: TurnPoint) => usd(t[s.key]) })),
  { heading: "Of which subagents", cell: (t) => usd(t.costSidechain) },
  { heading: "Tokens", cell: (t) => count(t.ioTokens + t.cacheTokens) },
  { heading: "Calls", cell: (t) => count(t.apiCalls) },
  { heading: "Depth", cell: (t) => count(t.mainApiCalls) },
  { heading: "Time", cell: (t) => (t.wallMs === undefined ? null : duration(t.wallMs)) },
  { heading: "Flags", text: true, cell: (t) => turnFlags(t).join(", ") },
  { heading: "Cost shape", text: true, cell: (t) => turnCostShape(t)?.label },
  { heading: "Prompt", text: true, cell: (t) => t.prompt.slice(0, 80) },
];

/**
 * Bar order. `turn` is the session's own narrative; `rank` sorts descending by
 * the active metric, which is what makes the cumulative-share overlay a real
 * **Pareto** curve rather than a cumulative burn line wearing a share's label.
 * A running share is only a "the top few turns are most of the spend" reading
 * when the bars are already ranked, so the curve rides on the order rather
 * than being drawn unconditionally over chronological bars.
 */
/** The peak turn's number, as links out of the chart: into the Turns tab and
 *  into the transcript at that turn. Without the second one, a chart that just
 *  identified the expensive turn leaves the reader to find its words by hand. */
function PeakTurnLinks({
  turnIndex,
  onGoToTurn,
  onGoToTranscript,
}: {
  turnIndex: number;
  onGoToTurn?: (turnIndex: number) => void;
  onGoToTranscript?: (turnIndex: number) => void;
}) {
  return (
    <>
      {onGoToTurn ? (
        <button
          type="button"
          className="row-button"
          title={`Open turn #${turnIndex + 1} in the Turns tab`}
          onClick={() => onGoToTurn(turnIndex)}
        >
          turn #{turnIndex + 1}
        </button>
      ) : (
        <>turn #{turnIndex + 1}</>
      )}
      {onGoToTranscript && (
        <>
          {" "}
          <button
            type="button"
            className="row-button"
            title={`Read turn #${turnIndex + 1} in the transcript`}
            onClick={() => onGoToTranscript(turnIndex)}
          >
            read
          </button>
        </>
      )}
    </>
  );
}

type TurnOrder = "turn" | "rank";

/** Turns summed into the ranked chart's "top N = X%" headline. Five is small
 *  enough that the claim is still surprising when it is true, and it matches
 *  the Summary tab's "Costliest turns" block so the two agree on screen. */
const PARETO_HEAD = 5;

/** Width of one turn's slot when `n` turns share the plot. */
const turnSlot = (n: number): number => (CHART_W - CHART_PAD * 2) / n;

interface TurnBarScale {
  metric: TurnMetric;
  max: number;
  H: number;
}

/** One turn's bar, split by cost category under the cost metric. */
function TurnBar({
  t,
  i,
  v,
  n,
  metric,
  max,
  H,
  hot = false,
}: TurnBarScale & { t: TurnPoint; i: number; v: number; n: number; hot?: boolean }) {
  const slot = turnSlot(n);
  const gap = Math.min(2, slot * 0.2);
  const h = v > 0 ? Math.max((v / max) * (H - CHART_PAD * 2), 1.5) : 0;
  const x = CHART_PAD + i * slot + gap / 2;
  const width = Math.max(slot - gap, 1);
  const cls = `turnbar${hot ? " hot" : ""}`;
  let yCursor = H - CHART_PAD;
  return (
    <>
      {metric === "cost" && t.cost > 0 ? (
        COST_SEGS.map((s) => {
          const segH = (t[s.key] / t.cost) * h;
          yCursor -= segH;
          return (
            <rect
              key={s.cls}
              className={`${cls} ${s.cls}`}
              x={x}
              y={yCursor}
              width={width}
              height={segH}
            />
          );
        })
      ) : (
        <rect className={cls} x={x} y={H - CHART_PAD - h} width={width} height={h} />
      )}
      {turnFlags(t).length > 0 && (
        <rect className="turn-signal" x={x} y={H - CHART_PAD + 1.5} width={width} height={3} />
      )}
    </>
  );
}

/** Every turn's bar. Memoized apart from the hovered one, so moving the
 *  pointer over a 3,000-turn session redraws one bar. */
const TurnBarMarks = memo(function TurnBarMarks({
  turns,
  values,
  ...scale
}: TurnBarScale & { turns: TurnPoint[]; values: number[] }) {
  return turns.map((t, i) => (
    <TurnBar key={t.index} t={t} i={i} v={values[i] ?? 0} n={turns.length} {...scale} />
  ));
});

function TurnBars({
  turns,
  onGoToTurn,
  onGoToTranscript,
}: {
  turns: TurnPoint[];
  onGoToTurn?: (turnIndex: number) => void;
  onGoToTranscript?: (turnIndex: number) => void;
}) {
  const metrics = ["cost", "tokens", "calls", "depth", "time"] as const;
  const orders = ["turn", "rank"] as const;
  const [metric, setMetric] = useHashParam<TurnMetric>("turnMetric", "cost", metrics);
  const [order, setOrder] = useHashParam<TurnOrder>("turnOrder", "turn", orders);
  const n = turns.length;
  const { ref, scale, H } = useChartFrame(160);
  const ordered = useMemo(
    () =>
      order === "rank"
        ? [...turns].sort((a, b) => turnValue(b, metric) - turnValue(a, metric))
        : turns,
    [turns, order, metric],
  );
  const values = useMemo(() => ordered.map((t) => turnValue(t, metric)), [ordered, metric]);
  const format = useMemo(() => (v: number) => fmtTurn(metric, v), [metric]);
  const max = maxOf(values, 1e-9);
  const peakIdx = values.reduce((best, v, i) => (v > (values[best] ?? -1) ? i : best), 0);
  const slot = turnSlot(n);
  const y = valueScale(max, H);
  const flagged = turns.filter((t) => turnFlags(t).length > 0).length;
  // The Pareto overlay runs on its own 0–100% scale, independent of the bars'
  // value axis; `shareOf` keeps a $0 (or 0-call) session at 0% instead of NaN%.
  const metricTotal = values.reduce((sum, v) => sum + v, 0);
  const cum = cumulativeShares(values, metricTotal);
  const yShare = (share: number) => H - CHART_PAD - share * (H - CHART_PAD * 2);
  const columns = useMemo<DataColumn<TurnPoint>[]>(() => {
    const total = values.reduce((sum, v) => sum + v, 0);
    const running = order === "rank" ? cumulativeShares(values, total) : null;
    return [
      { heading: "Turn", cell: (t) => `#${t.index + 1}` },
      { heading: `Share of ${metric}`, cell: (_, i) => pct(shareOf(values[i] ?? 0, total)) },
      ...(running
        ? [{ heading: "Cumulative", cell: (_: TurnPoint, i: number) => pct(running[i] ?? 0) }]
        : []),
      ...TURN_COLUMNS,
    ];
  }, [values, metric, order]);
  // The mark is the hit target on a bar chart: snap to the slot under the
  // pointer and anchor the tooltip at that bar's center (no crosshair).
  const xCenter = (i: number) => CHART_PAD + i * slot + slot / 2;
  const { hover, pinned, bind } = usePointerIndex(n, barLocate(n, slot));
  const active = activeAt(hover, ordered, n, xCenter);
  return (
    <>
      <div className="trend-head">
        <h2>Per turn</h2>
        <span className="seg-group">
          metric{" "}
          <Seg label="Turn bar metric" options={metrics} value={metric} onChange={setMetric} />{" "}
          order <Seg label="Turn bar order" options={orders} value={order} onChange={setOrder} />
        </span>
      </div>
      <p className="muted">
        peak {fmtTurn(metric, values[peakIdx] ?? 0)} (
        <PeakTurnLinks
          turnIndex={ordered[peakIdx]?.index ?? 0}
          onGoToTurn={onGoToTurn}
          onGoToTranscript={onGoToTranscript}
        />{" "}
        · {ordered[peakIdx]?.prompt.slice(0, 60) || "no text"})
        {order === "rank" && n > 0
          ? ` · top ${Math.min(PARETO_HEAD, n)} = ${pct(cum[Math.min(PARETO_HEAD, n) - 1] ?? 0)} of ${metric}`
          : ""}
      </p>
      <div className="chart-wrap">
        <svg
          ref={ref}
          className="burnchart"
          viewBox={`0 0 ${CHART_W} ${H}`}
          style={chartBox(CHART_W, H)}
          role="img"
          aria-label={`Per-turn ${metric} bar chart across ${n} turns, peak ${fmtTurn(
            metric,
            values[peakIdx] ?? 0,
          )}`}
          {...bind}
        >
          <title>Per-turn {metric}</title>
          <TurnBarMarks turns={ordered} values={values} metric={metric} max={max} H={H} />
          {active && (
            <TurnBar
              t={active.p}
              i={active.i}
              v={values[active.i] ?? 0}
              n={n}
              metric={metric}
              max={max}
              H={H}
              hot
            />
          )}
          {order === "rank" && n > 1 && (
            <path className="pareto-line" d={linePath(cum, xCenter, yShare)} />
          )}
          <YAxis max={max} y={y} format={format} scale={scale} />
        </svg>
        {active && (
          <ChartTip x={active.x} pinned={pinned}>
            <TipHead>
              {order === "rank"
                ? `turn #${active.p.index + 1} · rank ${(hover?.i ?? 0) + 1}`
                : `turn #${active.p.index + 1}`}
            </TipHead>
            {order === "rank" ? (
              <TipRow
                label="cumulative"
                value={pct(cum[hover?.i ?? 0] ?? 0)}
                color="var(--data-clay)"
              />
            ) : null}
            <TipRow label="share" value={pct(shareOf(values[hover?.i ?? 0] ?? 0, metricTotal))} />
            <TipRow label="cost" value={usd(active.p.cost)} color="var(--signal)" />
            <TipRow label="tokens" value={count(active.p.ioTokens + active.p.cacheTokens)} />
            <TipRow label="calls" value={`${active.p.apiCalls} (${active.p.mainApiCalls} main)`} />
            {active.p.wallMs !== undefined ? (
              <TipRow label="time" value={duration(active.p.wallMs)} />
            ) : null}
            {metric === "cost" && active.p.cost > 0
              ? COST_SEGS.map((s) => (
                  <TipRow
                    key={s.cls}
                    label={s.label}
                    value={usd(active.p[s.key])}
                    color={s.color}
                  />
                ))
              : null}
            {turnCostShape(active.p) ? (
              <div className="tip-note">{turnCostShape(active.p)?.detail}</div>
            ) : null}
            {turnFlags(active.p).length > 0 ? (
              <div className="tip-note">⚠ {turnFlags(active.p).join(" · ")}</div>
            ) : null}
            {active.p.prompt ? (
              <div className="tip-note">{active.p.prompt.slice(0, 140)}</div>
            ) : null}
          </ChartTip>
        )}
      </div>
      <div className="axis">
        {order === "rank" ? (
          <>
            <span>highest {metric}</span>
            <span>lowest {metric}</span>
          </>
        ) : (
          <>
            <span>turn 1</span>
            <span>turn {n}</span>
          </>
        )}
      </div>
      <div className="legend">
        {metric === "cost" &&
          COST_SEGS.map((s) => <LegendSwatch key={s.cls} cls={s.cls} label={s.label} />)}
        {order === "rank" && n > 1 && (
          <LegendLine cls="pareto-line" label="cumulative share (Pareto, 0–100%)" />
        )}
        {flagged > 0 && (
          <LegendSwatch
            cls="turn-signal"
            label={`flagged turn (${flagged}) — interruption, correction, retry, test failure, re-read, or tool error`}
          />
        )}
      </div>
      <ChartData name="per turn" rows={ordered} columns={columns} />
    </>
  );
}

/** Step-kind groups for the tool-activity bars; the rest fold into "other".
 *  `color` mirrors each group's fill in styles.css. */
const KIND_GROUPS = [
  { key: "run", cls: "tk-run", color: "var(--signal)" },
  { key: "read", cls: "tk-read", color: "var(--teal)" },
  { key: "edit", cls: "tk-edit", color: "var(--data-violet)" },
  { key: "search", cls: "tk-search", color: "var(--data-blue)" },
] as const;
/** The "other" fold that closes the group list (its own colour). */
const KIND_OTHER = { key: "other", cls: "tk-other", color: "var(--data-neutral)" } as const;

const KIND_LEGEND = [...KIND_GROUPS, KIND_OTHER];

/** Fold a turn's kindCounts into the chart's five groups (order preserved). */
function groupCounts(kindCounts: Record<string, number>): number[] {
  const grouped = KIND_GROUPS.map((g) => kindCounts[g.key] ?? 0);
  const named = grouped.reduce((s, v) => s + v, 0);
  const total = Object.values(kindCounts).reduce((s, v) => s + v, 0);
  return [...grouped, total - named];
}

/** One turn's operation steps, stacked by kind. */
function KindBar({
  groups,
  total,
  i,
  n,
  max,
  H,
  hot = false,
}: {
  groups: number[];
  total: number;
  i: number;
  n: number;
  max: number;
  H: number;
  hot?: boolean;
}) {
  if (total === 0) return null;
  const slot = turnSlot(n);
  const gap = Math.min(2, slot * 0.2);
  const h = Math.max((total / max) * (H - CHART_PAD * 2), 1.5);
  let yCursor = H - CHART_PAD;
  return KIND_LEGEND.map((g, gi) => {
    const v = groups[gi] ?? 0;
    if (v === 0) return null;
    const segH = (v / total) * h;
    yCursor -= segH;
    return (
      <rect
        key={g.key}
        className={`turnbar ${g.cls}${hot ? " hot" : ""}`}
        x={CHART_PAD + i * slot + gap / 2}
        y={yCursor}
        width={Math.max(slot - gap, 1)}
        height={segH}
      />
    );
  });
}

const KindBarMarks = memo(function KindBarMarks({
  perTurn,
  totals,
  max,
  H,
}: {
  perTurn: number[][];
  totals: number[];
  max: number;
  H: number;
}) {
  return perTurn.map((groups, i) => (
    <KindBar
      // biome-ignore lint/suspicious/noArrayIndexKey: turn order is fixed
      key={i}
      groups={groups}
      total={totals[i] ?? 0}
      i={i}
      n={perTurn.length}
      max={max}
      H={H}
    />
  ));
});

function ToolActivity({ turns }: { turns: TurnPoint[] }) {
  const n = turns.length;
  const { ref, scale, H } = useChartFrame(160);
  // Identical on every render while `turns` is stable (it's memoized
  // upstream) — don't re-fold thousands of kind maps per re-render.
  const { perTurn, totals, max, columns } = useMemo(() => {
    const perTurn = turns.map((t) => groupCounts(t.kindCounts));
    const totals = perTurn.map((g) => g.reduce((s, v) => s + v, 0));
    const columns: DataColumn<TurnPoint>[] = [
      { heading: "Turn", cell: (t) => `#${t.index + 1}` },
      { heading: "Steps", cell: (_, i) => count(totals[i] ?? 0) },
      ...KIND_LEGEND.map((g, gi) => ({
        heading: g.key,
        cell: (_: TurnPoint, i: number) => count(perTurn[i]?.[gi] ?? 0),
      })),
      { heading: "Tool errors", cell: (t) => count(t.toolErrors) },
    ];
    return { perTurn, totals, max: maxOf(totals, 1), columns };
  }, [turns]);
  const slot = turnSlot(n);
  const y = valueScale(max, H);
  const xCenter = (i: number) => CHART_PAD + i * slot + slot / 2;
  const { hover, pinned, bind } = usePointerIndex(n, barLocate(n, slot));
  const active = activeAt(hover, turns, n, xCenter);
  const hgroups = active ? (perTurn[active.i] ?? []) : [];
  const htotal = active ? (totals[active.i] ?? 0) : 0;
  return (
    <>
      <div className="trend-head">
        <h2>Tool activity</h2>
        <span className="muted">operation steps per turn, by kind</span>
      </div>
      <div className="chart-wrap">
        <svg
          ref={ref}
          className="burnchart"
          viewBox={`0 0 ${CHART_W} ${H}`}
          style={chartBox(CHART_W, H)}
          role="img"
          aria-label={`Per-turn tool activity stacked bar chart across ${n} turns, busiest ${max} steps`}
          {...bind}
        >
          <title>Per-turn tool activity</title>
          <KindBarMarks perTurn={perTurn} totals={totals} max={max} H={H} />
          {active && (
            <KindBar groups={hgroups} total={htotal} i={active.i} n={n} max={max} H={H} hot />
          )}
          <YAxis max={max} y={y} format={formatTokens} scale={scale} />
        </svg>
        {active && (
          <ChartTip x={active.x} pinned={pinned}>
            <TipHead>{`turn #${active.p.index + 1} · ${htotal} steps`}</TipHead>
            {KIND_LEGEND.map((g, gi) =>
              (hgroups[gi] ?? 0) > 0 ? (
                <TipRow
                  key={g.key}
                  label={g.key}
                  value={count(hgroups[gi] ?? 0)}
                  color={g.color}
                  keyKind="swatch"
                />
              ) : null,
            )}
            {active.p.toolErrors > 0 ? (
              <TipRow
                label="tool errors"
                value={count(active.p.toolErrors)}
                color="var(--red)"
                keyKind="swatch"
              />
            ) : null}
          </ChartTip>
        )}
      </div>
      <div className="axis">
        <span>turn 1</span>
        <span>turn {n}</span>
      </div>
      <div className="legend">
        {KIND_LEGEND.map((g) => (
          <LegendSwatch key={g.key} cls={g.cls} label={g.key} />
        ))}
      </div>
      <ChartData name="tool activity" rows={turns} columns={columns} />
    </>
  );
}

function ModelMixPanel({ rows }: { rows: SessionModelRow[] }) {
  const max = maxOf(
    rows.map((r) => r.cost),
    1e-9,
  );
  return (
    <div className="tablewrap">
      <table>
        <thead>
          <tr>
            <th>Model</th>
            <th className="num">Calls</th>
            <th className="num">Cost</th>
            <th className="num">Share</th>
            <th>
              <span className="sr-only">Cost bar</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.model}>
              <td>{r.model}</td>
              <td className="num">{count(r.apiCalls)}</td>
              <td className="num">{usd(r.cost)}</td>
              <td className="num">{pct(r.share)}</td>
              <td>
                <MiniBar value={r.cost} max={max} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SidechainBursts({
  bursts,
  onGoToTurn,
}: {
  bursts: SidechainBurst[];
  onGoToTurn?: (turnIndex: number) => void;
}) {
  const note = burstAttributionNote(bursts);
  return (
    <>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th className="num">#</th>
              <th>Type</th>
              <th className="num">Turn</th>
              <th className="num">Calls</th>
              <th className="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {bursts.map((b, i) => {
              const turn = b.turnIndex;
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: bursts are order-stable
                <tr key={i}>
                  <td className="num">{i + 1}</td>
                  <td>{b.subagentType ?? "(unmatched)"}</td>
                  <td className="num">
                    {turn === undefined ? (
                      "-"
                    ) : onGoToTurn ? (
                      <button
                        type="button"
                        className="row-button"
                        title={`Open turn #${turn + 1} in the Turns tab`}
                        onClick={() => onGoToTurn(turn)}
                      >
                        #{turn + 1}
                      </button>
                    ) : (
                      `#${turn + 1}`
                    )}
                  </td>
                  <td className="num">{count(b.apiCalls)}</td>
                  <td className="num">{usd(b.cost)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {note && <p className="muted">{note}</p>}
    </>
  );
}
