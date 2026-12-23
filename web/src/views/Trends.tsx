import { memo, type ReactNode, type SyntheticEvent, useMemo, useState } from "react";
import { EmptyNotice, ErrorNotice, LoadingNotice } from "../AsyncNotice.tsx";
import {
  ATTRIBUTION_NOTE,
  api,
  type ConcurrencyDayRow,
  type ConcurrencySummary,
  calendarDays,
  calendarWeeks,
  type DayRow,
  type ErrorWeekRow,
  fitGranularity,
  type Granularity,
  type HeatCell,
  MIN_PX_PER_POINT,
  type SidechainDayRow,
  shiftDay,
  weekOf,
} from "../api.ts";
import { Card } from "../Card.tsx";
import { callDaysHref, sectionId } from "../evidence-link.ts";
import { maxOf } from "../extent.ts";
import { count, usd } from "../format.ts";
import { useCostWords } from "../live-store.ts";
import { useHashParam } from "../router.ts";
import { Seg } from "../Seg.tsx";
import {
  BurnPanel,
  CHART_TEXT_PX,
  fmt,
  type HeatMetric,
  LineChart,
  ModelMix,
  ScatterPanel,
  useChartFrame,
  useRenderedWidth,
} from "../trend-charts.tsx";
import { useAsync } from "../useAsync.ts";
import { usePageTitle } from "../usePageTitle.ts";
import { useSectionFocus } from "../useSectionFocus.ts";

const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // strftime %w, Monday first

/** Hover tooltips (`<title>`) never fire on touch or from the keyboard, so a
 *  heat/calendar chart pairs with its data table and says so: the hint button
 *  opens the `<details>` the chart already ships. */
function useDataTable(clickable = false) {
  const [open, setOpen] = useState(false);
  return {
    hint: (
      <p className="muted chart-hint">
        {clickable
          ? "Hover a cell for its value, click it for that day’s sessions."
          : "Hover a cell for its value."}{" "}
        <button type="button" className="linklike" onClick={() => setOpen(true)}>
          Show data table
        </button>{" "}
        for touch or keyboard.
      </p>
    ),
    detailsProps: {
      open,
      onToggle: (e: SyntheticEvent<HTMLDetailsElement>) => setOpen(e.currentTarget.open),
    },
  };
}

const Heatmap = memo(function Heatmap({
  cells,
  metric,
}: {
  cells: HeatCell[];
  metric: HeatMetric;
}) {
  const grid = WEEKDAY_ORDER.map(() => new Array<number>(24).fill(0));
  for (const c of cells) {
    const ri = WEEKDAY_ORDER.indexOf(c.weekday);
    if (ri >= 0 && c.hour >= 0 && c.hour < 24) {
      (grid[ri] as number[])[c.hour] = metric === "cost" ? c.cost : c.sessions;
    }
  }
  const max = maxOf(grid.flat(), 1e-9);
  const table = useDataTable();
  return (
    <>
      <div className="heatmap" aria-hidden="true">
        <div className="heat-row heat-axis">
          <span className="heat-label" />
          {Array.from({ length: 24 }, (_, h) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed 24-hour columns
            <span key={h} className="heat-hour">
              {h % 6 === 0 ? `${h}` : ""}
            </span>
          ))}
        </div>
        {grid.map((row, ri) => (
          <div className="heat-row" key={WEEKDAY_LABELS[ri]}>
            <span className="heat-label">{WEEKDAY_LABELS[ri]}</span>
            {row.map((v, h) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed 24-hour columns
                key={h}
                // An empty hour keeps a faint presence: a fully transparent
                // cell reads as a gap in the grid, not as "nothing happened".
                className={v > 0 ? "heat-cell" : "heat-cell empty"}
                style={v > 0 ? { opacity: 0.12 + 0.88 * (v / max) } : undefined}
                title={`${WEEKDAY_LABELS[ri]} ${h}:00 — ${fmt(metric, v)}`}
              />
            ))}
          </div>
        ))}
      </div>
      {table.hint}
      <details className="chart-data" {...table.detailsProps}>
        <summary>View Activity Data</summary>
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <th>Day</th>
                <th>Hour</th>
                <th className="num">{metric}</th>
              </tr>
            </thead>
            <tbody>
              {grid
                .flatMap((row, ri) =>
                  row.map((value, hour) => ({ day: WEEKDAY_LABELS[ri], hour, value })),
                )
                .filter((entry) => entry.value > 0)
                .map((entry) => (
                  <tr key={`${entry.day}-${entry.hour}`}>
                    <td>{entry.day}</td>
                    <td>{`${entry.hour}:00`}</td>
                    <td className="num">{fmt(metric, entry.value)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
});

/* ——— Contribution calendar ——————————————————————————————————————————— */

const CAL_WEEKS = 53;
/** Rendered height of the month-label row above the grid. */
const CAL_MONTH_ROW_PX = 16;
const MONTH_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
/** The four filled steps of the calendar's intensity ramp, least to most. */
const CAL_LEGEND_STEPS = [0.4, 0.6, 0.8, 1];

const CellLink = ({ day, children }: { day: string | undefined; children: ReactNode }) =>
  day ? (
    <a href={callDaysHref({ start: day, end: day })} tabIndex={-1}>
      {children}
    </a>
  ) : (
    children
  );

const Calendar = memo(function Calendar({
  daily,
  metric,
}: {
  daily: DayRow[];
  metric: HeatMetric;
}) {
  const table = useDataTable(true);
  const grid = calendarWeeks(
    daily.map((d) => ({ day: d.day, v: metric === "cost" ? d.cost : d.sessions })),
    CAL_WEEKS,
  );
  const cell = 11;
  const gap = 2;
  const W = Math.max(grid.weeks.length, 1) * (cell + gap);
  const { ref, scale } = useChartFrame(0, W);
  if (grid.weeks.length === 0) return <EmptyNotice>No dated sessions in the index.</EmptyNotice>;
  const top = CAL_MONTH_ROW_PX * scale;
  const H = 7 * (cell + gap) + top;
  // One label per column that opens a new month. The month is read off the day
  // string, never through a Date: parsing "YYYY-MM-DD" is UTC, and formatting
  // it locally would shift the 1st into the previous month west of Greenwich.
  const monthOf = (day: string) => day.slice(0, 7);
  const months = grid.weeks.flatMap((col, wi) => {
    const day = col[0]?.day;
    if (!day) return [];
    const previous = grid.weeks[wi - 1]?.[0]?.day;
    if (previous && monthOf(previous) === monthOf(day)) return [];
    return [
      {
        key: monthOf(day),
        x: wi * (cell + gap),
        label: MONTH_LABELS[Number(day.slice(5, 7)) - 1] ?? "",
      },
    ];
  });
  // Months whose label would print over the next one's stay unlabelled: the
  // first column's month is often a sliver, and on a phone every column is.
  const minLabelGap = 3.5 * CHART_TEXT_PX * 0.6 * scale;
  const monthLabels: typeof months = [];
  for (const m of months.toReversed()) {
    const next = monthLabels[0];
    if (!next || next.x - m.x >= minLabelGap) monthLabels.unshift(m);
  }
  return (
    <>
      <svg
        ref={ref}
        className="calendar"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Calendar heatmap of ${metric} over the last ${CAL_WEEKS} weeks`}
      >
        <title>Daily activity calendar</title>
        {monthLabels.map((m) => (
          <text
            key={m.key}
            className="cal-month"
            x={m.x}
            y={11 * scale}
            style={{ fontSize: CHART_TEXT_PX * scale }}
          >
            {m.label}
          </text>
        ))}
        {grid.weeks.map((col, wi) =>
          col.map((c, ri) => (
            // Out of the tab order: the table below holds the same links, and
            // 371 stops would be no help.
            <CellLink key={c.day} day={c.v > 0 ? c.day : undefined}>
              <rect
                x={wi * (cell + gap)}
                y={ri * (cell + gap) + top}
                width={cell}
                height={cell}
                rx={2}
                className={c.v > 0 ? "cal-cell on" : "cal-cell"}
                style={
                  c.v > 0 ? { opacity: 0.25 + 0.75 * Math.sqrt(c.v / (grid.max || 1)) } : undefined
                }
              >
                <title>{`${c.day} — ${fmt(metric, c.v)}`}</title>
              </rect>
            </CellLink>
          )),
        )}
      </svg>
      <div className="axis">
        <span>{grid.firstDay}</span>
        <span>{grid.lastDay}</span>
      </div>
      <div className="cal-legend">
        <span>less</span>
        <span className="cal-swatch empty" title={`no ${metric}`} />
        {CAL_LEGEND_STEPS.map((step) => (
          <span key={step} className="cal-swatch" style={{ opacity: step }} />
        ))}
        <span>more</span>
        <span className="muted">· up to {fmt(metric, grid.max)} in a day</span>
      </div>
      {table.hint}
      <details className="chart-data" {...table.detailsProps}>
        <summary>View Calendar Data</summary>
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th className="num">{metric}</th>
              </tr>
            </thead>
            <tbody>
              {grid.weeks
                .flat()
                .filter((cell) => cell.v > 0)
                .map((cell) => (
                  <tr key={cell.day}>
                    <td>
                      <a href={callDaysHref({ start: cell.day, end: cell.day })}>{cell.day}</a>
                    </td>
                    <td className="num">{fmt(metric, cell.v)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
});

/* ——— Weekly trends (error rate, sidechain share, concurrency) ————————— */

/** Every Monday from the first week to the last, so a break is as wide on the
 *  axis as it was on the calendar. */
const weeksBetween = (weeks: string[]): string[] => {
  const first = weeks[0];
  const last = weeks[weeks.length - 1];
  return first === undefined || last === undefined ? [] : calendarDays(first, last, 7);
};

const formatErrorRate = (v: number): string => `${v.toFixed(1)}%`;

const ErrorTrend = memo(function ErrorTrend({ rows }: { rows: ErrorWeekRow[] }) {
  const { values, labels } = useMemo(() => {
    const byWeek = new Map(rows.map((r) => [r.week, r]));
    const weeks = weeksBetween(rows.map((r) => r.week));
    return {
      // No tool calls is no rate: a gap in the line, not a perfect 0%.
      values: weeks.map((wk) => {
        const row = byWeek.get(wk);
        return row ? row.errorRate * 100 : null;
      }),
      labels: weeks.map((wk) => {
        const row = byWeek.get(wk);
        return `wk ${wk} (${row ? `${count(row.errors)}/${count(row.toolCalls)}` : "no tool calls"})`;
      }),
    };
  }, [rows]);
  if (rows.length === 0) return <EmptyNotice>No tool calls in the index.</EmptyNotice>;
  return (
    <LineChart values={values} labels={labels} format={formatErrorRate} title="Tool error rate" />
  );
});

const formatShare = (v: number): string => `${v.toFixed(1)}%`;

const SidechainTrend = memo(function SidechainTrend({ rows }: { rows: SidechainDayRow[] }) {
  const { values, labels, hasUsage } = useMemo(() => {
    // Weekly buckets keep the share line readable on long histories.
    const byWeek = new Map<string, { side: number; total: number }>();
    for (const r of rows) {
      if (r.totalCost <= 0) continue;
      const wk = weekOf(r.day);
      const a = byWeek.get(wk) ?? { side: 0, total: 0 };
      a.side += r.sidechainCost;
      a.total += r.totalCost;
      byWeek.set(wk, a);
    }
    const weeks = weeksBetween([...byWeek.keys()].sort());
    return {
      hasUsage: [...byWeek.values()].some((w) => w.side > 0),
      // A week without spend has no share: a gap, not a 0%.
      values: weeks.map((wk) => {
        const w = byWeek.get(wk);
        return w ? (w.side / w.total) * 100 : null;
      }),
      labels: weeks.map((wk) => {
        const w = byWeek.get(wk);
        return `wk ${wk} (${w ? `${usd(w.side)} of ${usd(w.total)}` : "no usage"})`;
      }),
    };
  }, [rows]);
  if (!hasUsage) return <EmptyNotice>No subagent (sidechain) usage recorded yet.</EmptyNotice>;
  return <LineChart values={values} labels={labels} format={formatShare} title="Subagent share" />;
});

/** The concurrency series with quiet days as 0 open sessions. */
function fillConcurrency(days: ConcurrencyDayRow[]): ConcurrencyDayRow[] {
  const first = days[0]?.day;
  const last = days[days.length - 1]?.day;
  if (first === undefined || last === undefined) return [];
  const byDay = new Map(days.map((d) => [d.day, d]));
  return calendarDays(first, last).map((day) => byDay.get(day) ?? { day, maxConcurrent: 0 });
}

/**
 * Bucket the day-scale concurrency series the same way the Burn chart buckets
 * spend — by whatever granularity `fitGranularity` says fits the plot width —
 * but by max rather than sum: "max concurrent sessions in a week" is the
 * meaningful rollup for a peak, where a total would just double-count overlap.
 */
function bucketConcurrency(
  days: ConcurrencyDayRow[],
  granularity: Granularity,
): { label: string; maxConcurrent: number }[] {
  if (granularity === "day")
    return days.map((d) => ({ label: d.day, maxConcurrent: d.maxConcurrent }));
  const out: { label: string; maxConcurrent: number }[] = [];
  let curKey = "";
  for (const d of days) {
    const key = granularity === "month" ? d.day.slice(0, 7) : weekOf(d.day);
    let p = out[out.length - 1];
    if (!p || key !== curKey) {
      p = { label: key, maxConcurrent: 0 };
      out.push(p);
      curKey = key;
    }
    p.maxConcurrent = Math.max(p.maxConcurrent, d.maxConcurrent);
  }
  return out;
}

const formatConcurrent = (v: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(1));

const Concurrency = memo(function Concurrency({ summary }: { summary: ConcurrencySummary }) {
  const [ref, width] = useRenderedWidth<HTMLDivElement>();
  const filled = useMemo(() => fillConcurrency(summary.days), [summary.days]);
  // Same density fit the Burn chart uses (see trend-charts.tsx): a year of
  // daily peaks in a fixed-width chart is as unreadable as a year of daily
  // spend. No user-facing granularity toggle here, so this is the only
  // choice, not a default with an override.
  const granularity = fitGranularity(filled.length, Math.floor(width / MIN_PX_PER_POINT));
  const { values, labels } = useMemo(() => {
    const series = bucketConcurrency(filled, granularity);
    return { values: series.map((d) => d.maxConcurrent), labels: series.map((d) => d.label) };
  }, [filled, granularity]);
  if (summary.days.length === 0) return <EmptyNotice>No timed sessions in the index.</EmptyNotice>;
  return (
    <div ref={ref}>
      <p className="muted">
        peak <strong>{summary.peak}</strong> sessions open at once ·{" "}
        {(summary.parallelDayShare * 100).toFixed(0)}% of active days ran ≥2 in parallel
      </p>
      <LineChart
        values={values}
        labels={labels}
        format={formatConcurrent}
        height={100}
        title="Sessions open at once"
      />
    </div>
  );
});

/**
 * Two equal-length calendar windows ending on the newest indexed day: the last
 * `days` days and the `days` before those. Days without sessions count as $0,
 * which is the point — a quiet fortnight should read as a decline.
 */
function calendarWindows(
  daily: DayRow[],
  days: number,
): { recent: number; previous: number } | null {
  const last = daily[daily.length - 1]?.day;
  if (!last) return null;
  const start = shiftDay(last, -(days - 1));
  const priorEnd = shiftDay(start, -1);
  const priorStart = shiftDay(start, -days);
  const sum = (from: string, to: string) =>
    daily.reduce((total, d) => (d.day >= from && d.day <= to ? total + d.cost : total), 0);
  return { recent: sum(start, last), previous: sum(priorStart, priorEnd) };
}

/** Signed, coloured percent change — up is red because this is money. */
function CostDelta({ recent, previous }: { recent: number; previous: number }) {
  if (previous <= 0) return <>no usage in the previous 30 days</>;
  const change = ((recent - previous) / previous) * 100;
  return (
    <>
      <span className={change >= 0 ? "delta-up" : "delta-down"}>
        {change >= 0 ? "+" : "−"}
        {Math.abs(change).toFixed(0)}%
      </span>{" "}
      vs previous 30 days ({usd(previous)})
    </>
  );
}

export function Trends() {
  const { data, error, loading, retry } = useAsync(() => api.trends(), []);
  const words = useCostWords();
  useSectionFocus();
  usePageTitle("Trends");
  const metrics = ["sessions", "cost"] as const;
  const [heatMetric, setHeatMetric] = useHashParam<HeatMetric>("heat", "sessions", metrics);
  const [calMetric, setCalMetric] = useHashParam<HeatMetric>("calendar", "cost", metrics);
  if (loading) return <LoadingNotice>Loading trends…</LoadingNotice>;
  if (error) return <ErrorNotice error={error} retry={retry} label="Couldn’t load trends." />;
  if (!data) return null;
  // Calendar windows, not "the last 30 rows": `daily` only carries days that
  // had sessions, so slicing rows compares 30 *active* days against however
  // long the 30 before them took — two windows of different lengths.
  const last30 = calendarWindows(data.daily, 30);
  const peakDay = data.daily.reduce<DayRow | null>(
    (peak, day) => (!peak || day.cost > peak.cost ? day : peak),
    null,
  );
  const latestError = data.errorWeekly[data.errorWeekly.length - 1];

  return (
    <>
      <header className="top">
        <h1>Trends</h1>
        <span className="muted">{words.spend} over time and when you work</span>
      </header>
      <p className="muted">{ATTRIBUTION_NOTE}</p>
      <section className="trend-summary" aria-labelledby="trend-summary-heading">
        <h2 id="trend-summary-heading">At a Glance</h2>
        <div className="cards trend-kpis">
          <Card
            label="Latest 30 Days"
            value={usd(last30?.recent ?? 0)}
            sub={
              last30 ? (
                <CostDelta recent={last30.recent} previous={last30.previous} />
              ) : (
                "No dated sessions"
              )
            }
          />
          <Card
            label={`Peak ${words.Spend} Day`}
            value={peakDay ? usd(peakDay.cost) : "—"}
            sub={
              peakDay ? (
                <a href={callDaysHref({ start: peakDay.day, end: peakDay.day })}>
                  {peakDay.day} sessions →
                </a>
              ) : (
                "No dated sessions"
              )
            }
          />
          <Card
            label="Latest Tool Error Rate"
            value={latestError ? `${(latestError.errorRate * 100).toFixed(1)}%` : "—"}
            sub={latestError ? `week ${latestError.week}` : "No tool calls"}
          />
        </div>
        <p className="muted">Every metric choice is saved in this URL.</p>
      </section>

      <section className="trend-panel">
        <BurnPanel daily={data.daily} />
      </section>

      <section className="trend-panel">
        <div className="trend-head">
          <h2>Calendar</h2>
          <span className="seg-group">
            metric{" "}
            <Seg
              label="Calendar metric"
              options={["cost", "sessions"]}
              value={calMetric}
              onChange={setCalMetric}
            />
            <span className="muted"> · last {CAL_WEEKS} weeks</span>
          </span>
        </div>
        <Calendar daily={data.daily} metric={calMetric} />
      </section>

      <section className="trend-panel">
        <div className="trend-head">
          <h2>Model mix</h2>
          <span className="muted">daily {words.spend} per model — watch migrations happen</span>
        </div>
        <ModelMix rows={data.modelMix} />
      </section>

      <section className="trend-panel">
        <div className="trend-head">
          <h2>Activity heatmap</h2>
          <span className="seg-group">
            metric{" "}
            <Seg
              label="Heatmap metric"
              options={["sessions", "cost"]}
              value={heatMetric}
              onChange={setHeatMetric}
            />
            <span className="muted"> · local time</span>
          </span>
        </div>
        {data.heatmap.length === 0 ? (
          <EmptyNotice>No dated sessions in the index.</EmptyNotice>
        ) : (
          <Heatmap cells={data.heatmap} metric={heatMetric} />
        )}
      </section>

      <section className="trend-panel">
        <ScatterPanel points={data.scatter} />
      </section>

      <section className="trend-panel" id={sectionId("tool-error-trend")}>
        <div className="trend-head">
          <h2>Tool error rate</h2>
          <span className="muted">per week, across all tools</span>
        </div>
        <ErrorTrend rows={data.errorWeekly} />
      </section>

      <section className="trend-panel">
        <div className="trend-head">
          <h2>Subagent share</h2>
          <span className="muted">sidechain {words.spend} as % of weekly total</span>
        </div>
        <SidechainTrend rows={data.sidechainDaily} />
      </section>

      <section className="trend-panel">
        <div className="trend-head">
          <h2>Parallel sessions</h2>
          <span className="muted">max sessions open at once, per day</span>
        </div>
        <Concurrency summary={data.concurrency} />
      </section>
    </>
  );
}
