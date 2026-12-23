/**
 * Pure data shapes (and the tiny pure helpers on them) shared by the stats
 * layer and the web SPA. This module must stay free of bun-typed imports —
 * the browser tsconfig type-checks it too.
 */

/* ——— Shared date helpers ————————————————————————————————————————————
 * One canonical implementation of each date rule; the indexer, stats layer,
 * TUI, and web all bucket days/weeks through these so they cannot drift. */

/** No session predates this or, for any index in use, follows it. */
const MIN_PLAUSIBLE_MS = Date.UTC(2020, 0, 1);
const MAX_PLAUSIBLE_MS = Date.UTC(2100, 0, 1);

/**
 * Could a session have happened at this instant? A corrupt timestamp (year 1,
 * year 9999, epoch zero) must be treated as missing: its day string breaks the
 * `YYYY-MM-DD` math every weekly series runs on, for the whole portfolio.
 */
export const isPlausibleMs = (ms: number): boolean =>
  ms >= MIN_PLAUSIBLE_MS && ms < MAX_PLAUSIBLE_MS;

/** Local-time YYYY-MM-DD of an epoch ms (the rule behind the `day` column). */
export function localDayOfMs(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Shift a YYYY-MM-DD day string by n days. */
export function shiftDay(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday (UTC) of the ISO week containing a YYYY-MM-DD day. */
export function weekOf(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** Sort a counter record descending and render "k:n, k:n, …" (top `limit`). */
export function topEntries(rec: Record<string, number>, limit = Number.POSITIVE_INFINITY): string {
  return Object.entries(rec)
    .sort((x, y) => y[1] - x[1])
    .slice(0, limit)
    .map(([k, n]) => `${k}:${n}`)
    .join(", ");
}

/* ——— Series bucketing shared by both frontends ——————————————————————
 * The TUI trends/preview charts and the web Trends/Project pages bucket the
 * same `DayRow` series; one implementation here means they cannot total a
 * week or month differently. */

/**
 * An inclusive YYYY-MM-DD day range: spend matches it by the day of each API
 * call, activity by the day its session started. Used by the period-scoped rollups the weekly digest
 * builds on, and by the digest's own period math — one name for one shape.
 */
export interface DayRange {
  start: string;
  end: string;
}

export type Granularity = "day" | "week" | "month";
export type BurnMetric = "cost" | "tokens" | "sessions";

export interface SeriesPoint {
  label: string;
  cost: number;
  sessions: number;
  ioTokens: number;
  cacheTokens: number;
}

/** Every YYYY-MM-DD from `from` to `to` inclusive, `step` days apart (7 walks
 *  the Mondays `weekOf` returns). Empty when `from` is after `to`. */
export function calendarDays(from: string, to: string, step = 1): string[] {
  const out: string[] = [];
  for (let day = from; day <= to; day = shiftDay(day, step)) out.push(day);
  return out;
}

/**
 * The daily series with every quiet day between its first and last row present
 * as a zero. `spendByDay` only returns days that had sessions; charted as is, a
 * two-week break takes the width of one day, and an average over the rows is
 * per *active* day while reading as per day. Its length is also the number to
 * hand to `fitGranularity`. Quantities only: a day with no calls has no error
 * *rate*, so rates must leave a gap instead of a 0%.
 */
export function fillDailyGaps(daily: DayRow[]): DayRow[] {
  const first = daily[0]?.day;
  const last = daily[daily.length - 1]?.day;
  if (first === undefined || last === undefined) return [];
  const byDay = new Map(daily.map((d) => [d.day, d]));
  return calendarDays(first, last).map(
    (day) => byDay.get(day) ?? { day, cost: 0, sessions: 0, ioTokens: 0, cacheTokens: 0 },
  );
}

/** `fillDailyGaps` for monthly rows (`spendByMonth`, ascending `YYYY-MM`). */
export function fillMonthGaps(rows: MonthRow[]): MonthRow[] {
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  const last = rows[rows.length - 1]?.month ?? "";
  const out: MonthRow[] = [];
  for (let month = rows[0]?.month; month !== undefined && month <= last; ) {
    out.push(byMonth.get(month) ?? { month, cost: 0, sessions: 0, ioTokens: 0, cacheTokens: 0 });
    // 31 days after the 1st is always in the next month.
    month = shiftDay(`${month}-01`, 31).slice(0, 7);
  }
  return out;
}

/** The days a `bucketSeries` label stands for. */
export function bucketRange(label: string, granularity: Granularity): DayRange {
  if (granularity === "day") return { start: label, end: label };
  if (granularity === "week") return { start: label, end: shiftDay(label, 6) };
  const start = `${label}-01`;
  // 31 days on is always the next month, whose first day minus one ends this one.
  return { start, end: shiftDay(`${shiftDay(start, 31).slice(0, 7)}-01`, -1) };
}

/**
 * Regroup the daily series into day / week / month buckets, summing each metric.
 * Quiet periods are kept as zero buckets (`fillDailyGaps`), so the points are
 * evenly spaced in time and their mean is a calendar average. Relies on `daily`
 * being sorted ascending (as `spendByDay` returns it).
 */
export function bucketSeries(daily: DayRow[], granularity: Granularity): SeriesPoint[] {
  const filled = fillDailyGaps(daily);
  if (granularity === "day") {
    return filled.map((d) => ({
      label: d.day,
      cost: d.cost,
      sessions: d.sessions,
      ioTokens: d.ioTokens,
      cacheTokens: d.cacheTokens,
    }));
  }
  const out: SeriesPoint[] = [];
  let curKey = "";
  for (const d of filled) {
    const key = granularity === "month" ? d.day.slice(0, 7) : weekOf(d.day);
    let p = out[out.length - 1];
    if (!p || key !== curKey) {
      p = { label: key, cost: 0, sessions: 0, ioTokens: 0, cacheTokens: 0 };
      out.push(p);
      curKey = key;
    }
    p.cost += d.cost;
    p.sessions += d.sessions - (d.repeat?.[granularity] ?? 0);
    p.ioTokens += d.ioTokens;
    p.cacheTokens += d.cacheTokens;
  }
  return out;
}

/**
 * Horizontal room one plotted point needs to read as a point rather than as
 * ink. Sized to the mark, not guessed: the line charts draw an `r={3.5}` dot
 * per point, so anything under ~7px overlaps its neighbours and the series
 * becomes a texture. 8 gives the dot its diameter plus a hairline of gap.
 *
 * This is the browser's number. The TUI passes terminal columns straight in as
 * slots (one cell per point), since a braille column IS the mark there —
 * `fitGranularity` takes a slot count precisely so each frontend converts its
 * own medium.
 *
 * A smaller value looks defensible and is not: at 3px this constant admitted
 * 265 daily points into a 795px chart — exactly 3.0px each, a hair under the
 * fit threshold, and every dot overlapping the next two.
 */
export const MIN_PX_PER_POINT = 8;

/**
 * The finest granularity whose bucket count still fits `slots` — the one
 * density policy both frontends apply before charting a daily series, so a
 * 13-month portfolio opens readable instead of opening as moiré.
 *
 * Bucket counts are approximated by dividing the day span (7 for weeks, 30.44
 * for months) rather than by actually bucketing: this picks a granularity, it
 * does not measure one, and a partial bucket either side cannot change the
 * answer by enough to matter. Callers keep their manual override — the fit is
 * the *default*, not a ceiling, and someone deliberately asking for daily
 * detail on a long range should get it.
 */
export function fitGranularity(dayCount: number, slots: number): Granularity {
  if (slots <= 0) return "month";
  if (dayCount <= slots) return "day";
  if (dayCount / 7 <= slots) return "week";
  return "month";
}

/** Total of one burn metric over the series: each session once, however many
 * buckets it was active in. */
export function seriesTotal(daily: DayRow[], metric: BurnMetric): number {
  return daily.reduce(
    (sum, d) =>
      sum +
      (metric === "sessions"
        ? d.sessions - (d.repeat?.all ?? 0)
        : metric === "cost"
          ? d.cost
          : d.ioTokens + d.cacheTokens),
    0,
  );
}

/**
 * Average height of a burn chart's bars. Not `seriesTotal` over the bucket count:
 * a session active on four days is in four bars but once in the total. A small
 * session average keeps one decimal, since 1.5 a day is neither 1 nor 2.
 */
export function seriesAverage(values: number[], metric: BurnMetric): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  if (metric !== "sessions") return mean;
  return mean < 100 ? Math.round(mean * 10) / 10 : Math.round(mean);
}

export function metricValue(p: SeriesPoint, metric: BurnMetric): number {
  if (metric === "cost") return p.cost;
  if (metric === "sessions") return p.sessions;
  return p.ioTokens + p.cacheTokens;
}

/**
 * Dense weekly totals across a daily series' active span (gap weeks count as
 * 0), oldest first — the series behind the adoption sparklines. Each bucket is
 * an ISO week (Monday-anchored, via `weekOf`).
 *
 * Pass `span` to pad the series to a range wider than the data's own, which is
 * what makes several series *comparable*: rows drawn one above another are read
 * as sharing an x-axis, so a per-series span silently aligns week 1 of a model
 * used since spring with week 1 of one adopted last month. A caller stacking
 * rows must pass the union span (and one shared ceiling) or the stack lies.
 */
export function weeklySeries(daily: { day: string; count: number }[], span?: DayRange): number[] {
  if (daily.length === 0 && span === undefined) return [];
  const byWeek = new Map<string, number>();
  for (const d of daily) byWeek.set(weekOf(d.day), (byWeek.get(weekOf(d.day)) ?? 0) + d.count);
  const keys = [...byWeek.keys()].sort();
  const first = span ? weekOf(span.start) : keys[0];
  const last = span ? weekOf(span.end) : keys[keys.length - 1];
  if (first === undefined || last === undefined) return [];
  const out: number[] = [];
  const cur = new Date(`${first}T00:00:00Z`);
  const end = new Date(`${last}T00:00:00Z`);
  while (cur <= end) {
    out.push(byWeek.get(cur.toISOString().slice(0, 10)) ?? 0);
    cur.setUTCDate(cur.getUTCDate() + 7);
  }
  return out;
}

/* ——— Contribution calendar ——————————————————————————————————————————
 * Grid math shared by the TUI (ramp chars) and web (SVG rects) calendars:
 * one column per week ending at the newest day, Monday-first rows, padded
 * final column clamped so future days emit no cells. */

export interface CalendarCell {
  day: string;
  v: number;
}

export interface CalendarGrid {
  /** Columns of up to 7 cells (Mon…Sun); future days are omitted. */
  weeks: CalendarCell[][];
  /** Busiest day's value (0 when there is no data). */
  max: number;
  firstDay: string;
  lastDay: string;
}

/** Bucket a daily series into a contribution-calendar grid of `weeks` columns. */
export function calendarWeeks(daily: { day: string; v: number }[], weeks: number): CalendarGrid {
  const last = daily[daily.length - 1]?.day;
  if (!last) return { weeks: [], max: 0, firstDay: "", lastDay: "" };
  const byDay = new Map(daily.map((d) => [d.day, d.v]));
  // Pad the final column out to its Sunday so the last week renders whole —
  // but emit no cells past `last`: those days haven't happened.
  const end = new Date(`${last}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + ((7 - ((end.getUTCDay() + 6) % 7) - 1) % 7));
  const grid: CalendarCell[][] = [];
  let max = 0;
  let firstDay = "";
  for (let w = weeks - 1; w >= 0; w--) {
    const col: CalendarCell[] = [];
    for (let r = 6; r >= 0; r--) {
      const d = new Date(end);
      d.setUTCDate(d.getUTCDate() - w * 7 - r);
      const day = d.toISOString().slice(0, 10);
      if (w === weeks - 1 && r === 6) firstDay = day;
      if (day > last) continue;
      const v = byDay.get(day) ?? 0;
      if (v > max) max = v;
      col.push({ day, v });
    }
    grid.push(col);
  }
  return { weeks: grid, max, firstDay, lastDay: last };
}

export interface UnpricedModel {
  model: string;
  tokens: number;
}

export interface PortfolioSummary {
  sessions: number;
  projects: number;
  cost: number;
  /** Share of `cost` priced from a borrowed or incomplete rate. */
  estimatedShare: number;
  /** Models with no known price: their tokens count as $0 in `cost`, so
   * `estimatedShare` cannot show them. Most tokens first; print with
   * `unpricedNote` wherever `cost` is the headline. */
  unpriced: UnpricedModel[];
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  firstDay: string | null;
  lastDay: string | null;
}

export interface MonthRow {
  month: string;
  cost: number;
  sessions: number;
  ioTokens: number;
  cacheTokens: number;
}

/** One day of the spend burn series (day is the stored YYYY-MM-DD column). */
export interface DayRow {
  day: string;
  cost: number;
  sessions: number;
  ioTokens: number;
  cacheTokens: number;
  /** Sessions of this day that an earlier day already holds: in the same ISO
   * week, in the same month, at all. Subtracting them counts each session once
   * in a wider bucket or a total. Absent when there are none. */
  repeat?: { week: number; month: number; all: number };
}

/** One weekday×hour cell of the activity heatmap (local time). */
export interface HeatCell {
  /** 0=Sunday … 6=Saturday, from strftime('%w'). */
  weekday: number;
  /** 0…23, local hour. */
  hour: number;
  sessions: number;
  cost: number;
}

export interface ProjectRow {
  projectId: string;
  projectAlias?: string | null;
  projectPath: string | null;
  /** The Claude data dir the project lives under — what tells two same-named
   *  projects from different roots apart in a ranked list. `''` means an alias
   *  group spanning several roots (never counted as a root, never tagged). */
  claudeDir: string;
  cost: number;
  sessions: number;
  ioTokens: number;
  cacheTokens: number;
}

export interface SessionRankRow {
  sessionId: string | null;
  /** The transcript file. `sessionId` can repeat across rows; this cannot. */
  path: string;
  /** Set by the web API: what `/api/sessions/:ref` and `#/session/:ref` take. */
  ref?: string;
  projectPath: string | null;
  title: string | null;
  cost: number;
  ioTokens: number;
  cacheTokens: number;
  startTime: string | null;
}

export interface ModelRow {
  model: string;
  calls: number;
  cost: number;
  ioTokens: number;
  cacheTokens: number;
}

/** Cache-efficiency metrics shared by the project and session insight rows. */
export interface CacheMetrics {
  writeTokens: number;
  readTokens: number;
  writeCost: number;
  readCost: number;
  inputCost: number;
  outputCost: number;
  totalCost: number;
  /** readTokens / writeTokens; 0 when nothing was written. */
  ratio: number;
  /** `rewriteCost` plus the cost of the other writes nothing read back. */
  waste: number;
  /** Calls that wrote a prefix again although it had already been cached. */
  rewrites: number;
  /** What those rewrites cost beyond reading the prefix back. */
  rewriteCost: number;
}

export interface ProjectCacheRow extends CacheMetrics {
  projectId: string;
  projectAlias?: string | null;
  projectPath: string | null;
  /** The Claude data dir the project lives under — what tells two same-named
   *  projects from different roots apart in a ranked list. `''` means an alias
   *  group spanning several roots (never counted as a root, never tagged). */
  claudeDir: string;
  sessions: number;
}

export interface SessionCacheRow extends CacheMetrics {
  sessionId: string | null;
  /** The transcript file. `sessionId` can repeat across rows; this cannot. */
  path: string;
  /** Set by the web API: what `/api/sessions/:ref` and `#/session/:ref` take. */
  ref?: string;
  title: string | null;
  startTime: string | null;
  projectPath: string | null;
}

export interface CacheSummary {
  writeCost: number;
  readCost: number;
  /** Rewrites of an already cached prefix plus writes nothing read back. */
  waste: number;
  totalCost: number;
}

export type CacheVerdict = "efficient" | "ok" | "leaky" | "unrated";

/** Cache writes under this many dollars get no verdict: a first short session
 * always writes more than it reads, and calling that leaky is noise. */
export const CACHE_VERDICT_MIN_WRITE_COST = 0.5;

/** A fifth of cache-write spend wasted is a leak whatever the ratio says; a
 * twentieth is still too much to call efficient. */
export const CACHE_WASTE_SHARE = 0.2;
const CACHE_EFFICIENT_WASTE_SHARE = 0.05;

/** What "waste" is, for every surface that prints one. */
export const CACHE_WASTE_NOTE =
  "Waste is an estimate from token counts: what it cost to write an already cached prefix again " +
  "instead of reading it, plus writes nothing ever read back.";

/** What each verdict means, for the surfaces that explain it. */
export const CACHE_VERDICT_NOTE =
  "efficient = reads at least 2× writes, under 5% of write $ wasted and less than one rewrite " +
  "per session; leaky = reads below writes, or 20% or more of write $ wasted; ok = in between; " +
  "unrated = under $0.50 of cache writes, too little to judge.";

/**
 * Classify how well a session's or project's cache paid off. The read:write ratio
 * alone would call a session efficient while it keeps rewriting its cache, since
 * the reads in between hide it; so waste counts too, and a session with any
 * rewrite is never "efficient" (for a project, one per session on average).
 * Too few writes to judge get no verdict at all.
 */
export function cacheVerdict(
  row: Pick<CacheMetrics, "ratio" | "waste" | "writeCost" | "rewrites"> & { sessions?: number },
): CacheVerdict {
  if (row.writeCost < CACHE_VERDICT_MIN_WRITE_COST) return "unrated";
  const wasted = row.waste / row.writeCost;
  if (row.ratio < 1 || wasted >= CACHE_WASTE_SHARE) return "leaky";
  if (
    row.ratio >= 2 &&
    wasted < CACHE_EFFICIENT_WASTE_SHARE &&
    row.rewrites < (row.sessions ?? 1)
  ) {
    return "efficient";
  }
  return "ok";
}

/** Aggregate tool usage across all sessions, with error counts and rate. */
export interface ToolUsageRow {
  tool: string;
  uses: number;
  errors: number;
  /** errors / uses, in [0, 1]. */
  errorRate: number;
  sessions: number;
}

/** A name (subagent) and how many sessions used it. */
export interface NameUsageRow {
  name: string;
  sessions: number;
}

/** A prompt-type slash command users typed, and when it last ran. */
export interface SlashCommandRow extends NameUsageRow {
  lastUsed: string | null;
}

/** A day and how many times a skill was invoked on it (adoption sparkline). */
export interface SkillDayCount {
  day: string;
  count: number;
}

/** Rich per-skill analytics: invocation depth, reach, reliability, adoption, and
 * cost at two scopes — turn-scoped attribution (the primary number) plus the
 * session-scoped upper bound. */
export interface SkillUsageRow {
  name: string;
  /** Total `Skill` invocations across all sessions. */
  invocations: number;
  /** Sessions that invoked the skill at least once. */
  sessions: number;
  /** Distinct projects that invoked the skill. */
  projects: number;
  /** Invocations whose result was an error. */
  errors: number;
  /** errors / invocations, in [0, 1]. */
  errorRate: number;
  /** Earliest / latest day (YYYY-MM-DD) the skill was used, or null if undated. */
  firstUsed: string | null;
  lastUsed: string | null;
  /** Turns (across all sessions) that invoked the skill, and Σ cost of those
   * turns — the turn-scoped attribution, which is the primary cost number.
   * Tighter than `totalCost`, but still correlational at the margin: a turn
   * invoking several skills counts its full cost toward each. */
  attributedTurns: number;
  attributedCost: number;
  /** Σ cost_total over sessions that used the skill — the whole-session upper
   * bound. Correlational, not causal: a session using N skills counts its full
   * cost toward each of them. */
  totalCost: number;
  avgCostPerSession: number;
  /** Per-day invocation counts, oldest first, for the adoption sparkline. */
  daily: SkillDayCount[];
}

/**
 * The caveat every skill-cost surface must print, verbatim — the two scopes
 * mean different things and neither is causal, so the wording cannot drift
 * between the CLI, the TUI and the web app.
 */
export const SKILL_COST_CAVEAT =
  "Turn-scoped cost is the cost of the turns that invoked the skill (a turn invoking several " +
  "skills counts its full cost toward each); session-scoped is the whole-session upper bound. " +
  "Correlational, not causal.";

/**
 * Which day a number belongs to. Printed wherever spend and activity for one
 * period appear together, because the two are dated differently.
 */
export const ATTRIBUTION_NOTE =
  "Cost, tokens, cache and session counts go by the day of each API call, so a session running " +
  "past midnight is split and counts as active on both days; active time, turns, tools, " +
  "corrections and skills go by the day the session started.";

/**
 * The note every indexed-cost portfolio surface prints, verbatim — once per
 * surface, beside the cost-framing note. Cross-file de-dup (schema v16) means
 * an indexed continuation session's cost can legitimately read lower than its
 * standalone `analyze` view, and portfolio totals can drop after the rebuild;
 * the wording cannot drift between the CLI, the TUI and the web app.
 */
export const INDEXED_COST_CAVEAT =
  "Indexed costs count each real API call once across files: a continuation session's share " +
  "can read lower than its standalone analysis, which always prices the full transcript.";

export interface DurationSummary {
  /** Sessions carrying a positive duration. */
  sessions: number;
  totalMs: number;
  avgMs: number;
  medianMs: number;
  p90Ms: number;
  /** Σ active_ms over the same sessions (event gaps ≤ 5m). */
  totalActiveMs: number;
  /** totalActiveMs / totalMs — how much of the open time was real work. */
  activeShare: number;
}

/** One session as a scatter point (cost vs duration/activity/prompt length). */
export interface ScatterSession {
  sessionId: string | null;
  /** The transcript file. `sessionId` can repeat across rows; this cannot. */
  path: string;
  /** Set by the web API: what `/api/sessions/:ref` and `#/session/:ref` take. */
  ref?: string;
  title: string | null;
  projectPath: string | null;
  cost: number;
  durationMs: number;
  activeMs: number;
  turns: number;
  promptChars: number;
}

export interface CostBucket {
  label: string;
  count: number;
}

export interface CostDistribution {
  sessions: number;
  mean: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
  /** Share of total spend carried by the most expensive 10% of sessions. */
  /** Null when the portfolio has fewer than 10 sessions — no real decile. */
  topDecileShare: number | null;
  /** Log-scale cost buckets, cheapest first. */
  buckets: CostBucket[];
}

export interface StreakSummary {
  /** Distinct days with at least one session. */
  activeDays: number;
  longestStreak: number;
  /** Consecutive active days ending today or yesterday (0 when cold). */
  currentStreak: number;
  /** Active days in the 30-day window ending `today`. */
  last30ActiveDays: number;
}

export interface RunRate {
  /** Current month (YYYY-MM) and its spend so far. */
  month: string;
  monthToDate: number;
  /** Previous month: spend through the same day-of-month, and its final total. */
  prevMonth: string;
  prevMonthSamePoint: number;
  prevMonthTotal: number;
  /** Naive month-end projection: monthToDate / dayOfMonth × daysInMonth. */
  projected: number;
}

export interface CacheTtlSplit {
  write5mTokens: number;
  write1hTokens: number;
  writeCost: number;
}

export interface WebToolsSummary {
  searches: number;
  fetches: number;
  /** Sessions that used web search or fetch at least once. */
  sessions: number;
}

export interface WebToolsProjectRow {
  projectId: string;
  projectAlias?: string | null;
  projectPath: string | null;
  /** The Claude data dir the project lives under (disambiguates same-named projects across roots).
   *  `''` means an alias group spanning several roots (never counted as a root, never tagged). */
  claudeDir: string;
  searches: number;
  fetches: number;
}

export interface EstimatedShareRow {
  projectId: string;
  projectAlias?: string | null;
  projectPath: string | null;
  /** The Claude data dir the project lives under (disambiguates same-named projects across roots).
   *  `''` means an alias group spanning several roots (never counted as a root, never tagged). */
  claudeDir: string;
  cost: number;
  estimatedCost: number;
  /** estimatedCost / cost, in [0, 1]. */
  share: number;
}

export interface SidechainSummary {
  cost: number;
  calls: number;
  totalCost: number;
  totalCalls: number;
  /** cost / totalCost. */
  share: number;
}

export interface SidechainDayRow {
  day: string;
  sidechainCost: number;
  totalCost: number;
}

export interface SidechainProjectRow {
  projectId: string;
  projectAlias?: string | null;
  projectPath: string | null;
  /** The Claude data dir the project lives under (disambiguates same-named projects across roots).
   *  `''` means an alias group spanning several roots (never counted as a root, never tagged). */
  claudeDir: string;
  cost: number;
  sidechainCost: number;
  share: number;
}

export interface HotFileRow {
  file: string;
  /** Sessions that wrote/edited the file (per-session deduped). */
  sessions: number;
  lastDay: string | null;
}

export interface ModelDayRow {
  day: string;
  model: string;
  cost: number;
}

export interface PermissionModeRow {
  mode: string;
  turns: number;
  sessions: number;
  /** Σ cost_total of sessions using the mode — correlational, like skill cost. */
  totalCost: number;
  avgCostPerSession: number;
}

export interface StopReasonRow {
  reason: string;
  count: number;
  sessions: number;
}

export interface DepthBucket {
  label: string;
  turns: number;
}

export interface TurnDepthStats {
  turns: number;
  avgDepth: number;
  maxDepth: number;
  /** Turn counts bucketed by API calls per turn: 1 / 2–3 / 4–7 / 8–15 / 16+. */
  buckets: DepthBucket[];
  /** Average depth per month (is delegation deepening over time?). */
  byMonth: { month: string; avgDepth: number; turns: number }[];
}

export interface VersionRow {
  version: string;
  sessions: number;
  firstDay: string | null;
  lastDay: string | null;
}

export interface BranchRow {
  branch: string;
  sessions: number;
  cost: number;
}

export interface BashCommandRow {
  command: string;
  uses: number;
  errors: number;
  errorRate: number;
  sessions: number;
}

export interface TestRunSummary {
  runs: number;
  failures: number;
  /** Sessions that ran tests at least once. */
  sessions: number;
  failureRate: number;
}

export interface RetryToolRow {
  tool: string;
  retries: number;
  sessions: number;
}

/* ——— Thrash: edit→test→fail loops and redundant same-file re-reads ——————
 * Both signals come off the schema v12 columns (`test_fail_streak`,
 * `redundant_reads`, `reread_files_json`). The per-session cutoffs live here,
 * beside the shape, so the rollup, the session diagnostics, and the portfolio
 * rules count a "thrashing session" identically. */

/** A session counts as test-thrashing at this many consecutive failing test runs
 * without a pass, with or without edits in between. Two fails in a row is a
 * normal debugging step; three is no progress. */
export const THRASH_STREAK_MIN = 3;

/** A session counts as reread-heavy at this many redundant reads (3rd+ read of
 * a file on one chain). One or two redundant reads happen in any long session;
 * four means whole files are being re-paid into context repeatedly. */
export const THRASH_REREAD_MIN = 4;

/** A file portfolio-wide and how many sessions re-read it (≥ 3 reads). */
export interface RereadFileRow {
  file: string;
  sessions: number;
}

/** Portfolio thrash rollup (part of `AnalyticsRollup`). */
export interface ThrashStats {
  /** Sessions whose longest consecutive-failing-test streak ≥ THRASH_STREAK_MIN. */
  testThrashSessions: number;
  /** The part of those with a file edit between the runs of that streak: an
   * edit-test loop. In the rest the tests were run again without an edit. */
  editTestSessions: number;
  /** The worst such streak anywhere in the portfolio. */
  worstTestFailStreak: number;
  /** Σ redundant Read invocations across all sessions. */
  redundantReads: number;
  /** Sessions with ≥ THRASH_REREAD_MIN redundant reads. */
  rereadSessions: number;
  /** Most re-read files by session count, top 10. */
  topRereadFiles: RereadFileRow[];
}

/* ——— Corrections: prompts that redo the previous turn ————————————————
 * Two schema v13 columns: `correction_turns` (real prompts opening with a
 * correction marker, per `isCorrectionPrompt` in events.ts) and
 * `interruption_turns` (turns carrying the machine-written "[Request
 * interrupted by user…]" marker). The strongest available prompt-quality
 * signal: a high correction share means tokens were spent redoing work. */

/** One ISO week of the correction trend (weeks with sessions but no dated
 * corrections still appear, with correctionTurns 0). */
export interface CorrectionWeekRow {
  week: string;
  correctionTurns: number;
  /** Real-prompt turns that week (the share's denominator). */
  turns: number;
}

/** Portfolio corrections rollup (part of `AnalyticsRollup`). */
export interface CorrectionStats {
  /** Sessions with ≥ 1 correction turn. */
  sessions: number;
  correctionTurns: number;
  interruptionTurns: number;
  /** Real-prompt turns portfolio-wide (Σ of the `turns` column). */
  turns: number;
  /** correctionTurns / turns; 0 when there are no turns. */
  correctionShare: number;
  /** interruptionTurns / turns; 0 when there are no turns. */
  interruptionShare: number;
  /** Weekly trend, oldest first (sessions without a day are excluded). */
  weekly: CorrectionWeekRow[];
}

/**
 * The caveat every corrections surface must print, verbatim — the detection is
 * a language-biased heuristic, so the wording cannot drift between the CLI,
 * the TUI and the web app.
 */
export const CORRECTION_CAVEAT =
  "Corrections are detected by a conservative English-only keyword heuristic over how prompts " +
  "open; it undercounts by design, and non-English corrections are missed entirely.";

/** The portfolio overview shared by `cc-analyzer stats` and `/api/stats` —
 * assembled only by `buildPortfolioStats`, so the two surfaces cannot drift. */
export interface PortfolioStats {
  summary: PortfolioSummary;
  byMonth: MonthRow[];
  byProject: ProjectRow[];
  byModel: ModelRow[];
  top: SessionRankRow[];
  duration: DurationSummary;
  distribution: CostDistribution;
  streaks: StreakSummary;
  runRate: RunRate;
  sidechain: SidechainSummary;
  estimatedByProject: EstimatedShareRow[];
}

/** Everything `analyticsRollup` computes in its single table scan. */
export interface AnalyticsRollup {
  tools: ToolUsageRow[];
  skills: SkillUsageRow[];
  /** `/name` runs, most used first: evidence a skill is in use (see the setup
   * audit), never counted into `skills`. */
  slashCommands: SlashCommandRow[];
  subagents: NameUsageRow[];
  bash: BashCommandRow[];
  tests: TestRunSummary;
  retries: RetryStats;
  thrash: ThrashStats;
  corrections: CorrectionStats;
  permissionModes: PermissionModeRow[];
  stopReasons: StopReasonRow[];
  turnDepth: TurnDepthStats;
  versions: VersionRow[];
  branches: BranchRow[];
}

export interface RetryStats {
  /** Total repeated-identical tool calls across the portfolio. */
  total: number;
  /** The part of `total` that ran the same test command again. */
  testReruns: number;
  /** Sessions with at least one retry. */
  sessions: number;
  byTool: RetryToolRow[];
}

/** Everything the project page charts need — `/api/projects/:id/trends`. */
export interface ProjectTrends {
  daily: DayRow[];
  modelMix: ModelDayRow[];
  scatter: ScatterSession[];
  distribution: CostDistribution;
  turnDepth: TurnDepthStats;
  tools: ToolUsageRow[];
}

/**
 * Portfolio compaction pressure. "Own" compactions exclude both subagent
 * compactions (their own context windows) and inherited boundaries (copied
 * from the parent session at the start of a continuation file) — so one real
 * compaction is never counted in two session rows.
 */
export interface CompactionSummary {
  /** Sessions with ≥1 own main-chain compaction. */
  sessions: number;
  totalSessions: number;
  /** Own main-chain compactions across the portfolio. */
  compactions: number;
  auto: number;
  manual: number;
  /** Own compactions whose trigger wasn't recorded (older Claude Code files
   * log only the summary prompt, which carries no trigger). */
  unknown: number;
  /** Compactions inside subagent transcripts (not counted above). */
  sidechain: number;
  /** Inherited boundaries at continuation-file starts (not counted above). */
  inherited: number;
}

export interface CompactionProjectRow {
  projectId: string;
  projectAlias?: string | null;
  projectPath: string | null;
  /** The Claude data dir the project lives under (disambiguates same-named projects across roots).
   *  `''` means an alias group spanning several roots (never counted as a root, never tagged). */
  claudeDir: string;
  sessions: number;
  sessionsWithCompaction: number;
  /** Own main-chain compactions as RAW per-row sums of the `compactions`
   * column — a copied session file counts in each row here, unlike the
   * uuid-deduped portfolio summary. */
  compactions: number;
  /** sessionsWithCompaction / sessions. */
  share: number;
}

export interface CompactionUsage {
  summary: CompactionSummary;
  byProject: CompactionProjectRow[];
}

/* ——— Parse coverage ——————————————————————————————————————————————————
 * How much of the indexed JSONL this build of the parser understood. The
 * session format is undocumented and moves between Claude Code releases, and
 * the parser is deliberately tolerant (invalid JSON is skipped, a drifted
 * schema is kept as an "unknown" event) — this is what makes that tolerance
 * visible instead of silent. Split by Claude Code version, because a format
 * change lands with a version. */

export interface ParseCoverageSummary {
  /** Indexed sessions the counters were summed over. */
  sessions: number;
  lines: number;
  /** Lines that produced no event at all (invalid JSON / non-object). */
  parseErrors: number;
  /** Lines kept only as tolerant "unknown" events (drifted or unknown type). */
  unknownEvents: number;
  /** (parseErrors + unknownEvents) / lines; 0 when no lines are indexed. */
  unparsedShare: number;
}

export interface ParseCoverageVersionRow extends ParseCoverageSummary {
  /** The Claude Code version the session is attributed to (best effort). */
  version: string;
}

export interface ParseCoverageStats {
  summary: ParseCoverageSummary;
  /** Newest version first — the first row is the version to judge the parser by. */
  byVersion: ParseCoverageVersionRow[];
}

/* ——— Context tax ————————————————————————————————————————————————————
 * What a session costs before the user types anything: the prompt-side tokens
 * of its first main-chain API call (system prompt + CLAUDE.md + MCP tool
 * schemas). Per project, because that overhead is a property of the project's
 * configuration. A heuristic — see `SessionAnalysis.firstPromptTokens`. */

export interface ContextTaxRow {
  projectId: string;
  projectAlias?: string | null;
  projectPath: string | null;
  /** The Claude data dir the project lives under — what tells two same-named
   *  projects from different roots apart in a ranked list. `''` means an alias
   *  group spanning several roots (never counted as a root, never tagged). */
  claudeDir: string;
  /** Sessions carrying a baseline (a main-chain API call). */
  sessions: number;
  avgTokens: number;
  medianTokens: number;
  p90Tokens: number;
}

export interface ContextTaxSummary {
  /** Sessions carrying a baseline, portfolio-wide. */
  sessions: number;
  medianTokens: number;
  p90Tokens: number;
}

export interface ContextTax {
  summary: ContextTaxSummary;
  byProject: ContextTaxRow[];
}

/* ——— What-if model repricing ————————————————————————————————————————
 * Each model's ACTUAL token mix, replayed at another model's rates. Strictly a
 * rate comparison: a different model would have produced a different number of
 * tokens (and different quality), neither of which is priced in here. Carry
 * that caveat to every render site. */

export interface WhatIfAlternative {
  model: string;
  /** The actual mix priced at this model's rates. */
  cost: number;
  /** cost − the actual cost; negative means the alternative is cheaper. */
  delta: number;
}

export interface WhatIfRow {
  model: string;
  calls: number;
  /** What this model's mix actually cost (as indexed). */
  cost: number;
  /** Cheapest alternative first. */
  alternatives: WhatIfAlternative[];
}

/** A model that could not have done the work: some prompts exceed its window. */
export interface WhatIfExclusion {
  model: string;
  /** Its context window, in tokens. */
  window: number;
  /** Prompt-side tokens of the largest prompt sent. */
  prompt: number;
}

export interface WhatIfSummary {
  /** Σ actual cost over the models that could be repriced. */
  actualCost: number;
  /** The single model that would be cheapest if EVERY repriced model's mix ran
   * on it. Null when there is nothing to compare against. */
  bestModel: string | null;
  bestCost: number;
  /** bestCost − actualCost; negative means routing everything there is cheaper. */
  bestDelta: number;
  /** The models compared against: the same set on every surface. */
  models: string[];
  /** Whether those are a fixed set rather than the models that were used. Always
   * true since every what-if compares with `models`; kept because scripts read it. */
  fallbackAlternatives: boolean;
  /** Those of them whose window is too small for some of the prompts sent. */
  excluded: WhatIfExclusion[];
  /** Those of them whose window size is not known, so it was not checked. */
  unknownWindow: string[];
}

export interface WhatIfRepricing {
  summary: WhatIfSummary;
  rows: WhatIfRow[];
}

/**
 * The caveat every context-growth surface prints, verbatim. The per-call token
 * delta is an *attribution heuristic*, not a bill: it says how much bigger the
 * next prompt was, and charges that to the steps the previous call issued.
 * Anything else that entered the context between the two calls — a hook's
 * output, a queued user message, an injected reminder — lands in the same
 * number, and no dollar figure is derived from it (cache TTL expiry and
 * compactions both break the "Δtokens × remaining calls × cache-read rate"
 * multiplication that would look so plausible).
 */
export const CONTEXT_GROWTH_CAVEAT =
  "Context growth attributes each prompt-side increase to the steps the previous API call issued. " +
  "It is an attribution heuristic over main-chain calls, not a bill: anything else that entered the " +
  "context between two calls lands in the same number, and no dollar cost is derived from it.";

/** Every render site of a what-if repricing (portfolio or single-session)
 * prints this verbatim. */
export const WHATIF_CAVEAT =
  "What-if repricing replays the actual token mix at other models' rates. A different model " +
  "would produce a different number of tokens, and output quality is not priced in — read it " +
  "as a rate comparison, not a bill.";

/** A cohort below this size makes a percentile noise, not signal — render
 * sites hide the rank rather than show "p50 of 2 sessions". */
export const MIN_RANK_COHORT = 5;

/**
 * Row cap for "every project" queries behind client-side-filtered lists (the
 * web dashboard/insights payloads, the TUI's full-width joins). A top-N slice
 * would make low-ranked projects vanish from a filter that plainly matches
 * them; this instead caps only pathological portfolios so no payload is
 * unbounded. Far above any realistic project count.
 */
export const MAX_PROJECT_ROWS = 2000;

/** What a redacted export still shows. Printed in the export itself and wherever
 *  one is chosen, so nobody has to guess what they are about to send. */
export const REDACTED_EXPORT_NOTE =
  "Redacted export: costs, counts, dates and times, session ids, cost ranks among your " +
  "sessions, Claude Code versions and the names of public models and built-in tools are kept. " +
  "Prompts, results, paths, titles, branches and commands are hidden; other names are " +
  "numbered (tool-1).";

/** Its counterpart, wherever a full export is chosen or was just written. */
export const FULL_EXPORT_NOTE =
  "Full export: contains prompts, titles, file paths, branches, commands and the names of " +
  "skills, agents and servers. Keep it private.";

/** What `--split` and the web's "Both" produce. */
export const SPLIT_EXPORT_NOTE =
  "Holds both versions: send only the shareable/ folder, never the whole export.";

/** One comparison cohort for a session's cost rank. */
export interface CostRankCohort {
  sessions: number;
  /** Share of the cohort costing STRICTLY LESS than this session, in whole
   * percent — so a tied-cheapest session reads p0, never p100. */
  pct: number;
}

/** Where one session's cost sits among indexed sessions (see `sessionCostRank`). */
export interface SessionCostRank {
  cost: number;
  portfolio: CostRankCohort;
  /** The session's own project. Optional for forward compatibility, but
   *  `sessionCostRank` always populates it — `project_id` is NOT NULL, so the
   *  cohort holds at least the session itself. Render sites gate on
   *  `sessions` being large enough to be worth showing, not on presence. */
  project?: CostRankCohort;
}

export interface ConcurrencyDayRow {
  day: string;
  maxConcurrent: number;
}

export interface ConcurrencySummary {
  /** Highest number of sessions ever open at once. */
  peak: number;
  /** Share of active days with ≥2 sessions overlapping. */
  parallelDayShare: number;
  days: ConcurrencyDayRow[];
}

export interface IdleCacheBucket {
  /** Idle-share bucket label ("<25%", …): 1 − activeMs/durationMs. */
  bucket: string;
  sessions: number;
  /** Aggregate cache read:write token ratio for the bucket. */
  ratio: number;
  /** Share of the bucket's cache-write $ that was wasted. */
  wasteShare: number;
}

export interface ErrorWeekRow {
  week: string;
  toolCalls: number;
  errors: number;
  errorRate: number;
}

/** A project needs at least this many sessions before `compaction-pressure`
 * may fire on it (one long session in a three-session project is not a
 * pattern). Shared so `compactionUsage()` ranks by share only among projects
 * the rule can actually judge. */
export const COMPACTION_MIN_SESSIONS = 5;

/** Sessions a project needs before `context-tax-heavy` judges its median; five
 * so a single continuation file can't set it by itself. */
export const CONTEXT_TAX_MIN_SESSIONS = 5;
