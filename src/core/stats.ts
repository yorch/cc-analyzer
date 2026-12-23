import type { Database } from "bun:sqlite";
import { isTestCommand } from "./analyze.ts";
import { ownCompactions } from "./compactions.ts";
import { parseJson } from "./db.ts";
import type { PricingTable, TokenCounts } from "./pricing.ts";
import { cacheTokens, ioTokens } from "./pricing.ts";
import { GROUP_CLAUDE_DIR, ROW_CLAUDE_DIR, sessionRowById } from "./queries.ts";
import { compareVersions } from "./release.ts";
import { type CallGroup, repriceModelMixes } from "./session-insights.ts";
import type {
  AnalyticsRollup,
  CacheSummary,
  CacheTtlSplit,
  CompactionProjectRow,
  CompactionUsage,
  ConcurrencySummary,
  ContextTax,
  ContextTaxRow,
  CostBucket,
  CostDistribution,
  CostRankCohort,
  DayRange,
  DayRow,
  DepthBucket,
  DurationSummary,
  ErrorWeekRow,
  EstimatedShareRow,
  HeatCell,
  HotFileRow,
  IdleCacheBucket,
  ModelDayRow,
  ModelRow,
  MonthRow,
  ParseCoverageStats,
  ParseCoverageSummary,
  PortfolioStats,
  PortfolioSummary,
  ProjectCacheRow,
  ProjectRow,
  ProjectTrends,
  RunRate,
  ScatterSession,
  SessionCacheRow,
  SessionCostRank,
  SessionRankRow,
  SidechainDayRow,
  SidechainProjectRow,
  SidechainSummary,
  StreakSummary,
  ToolUsageRow,
  TurnDepthStats,
  UnpricedModel,
  WebToolsProjectRow,
  WebToolsSummary,
  WhatIfRepricing,
} from "./stats-types.ts";
import {
  bucketSeries,
  COMPACTION_MIN_SESSIONS,
  CONTEXT_TAX_MIN_SESSIONS,
  localDayOfMs,
  shiftDay,
  THRASH_REREAD_MIN,
  THRASH_STREAK_MIN,
  weekOf,
} from "./stats-types.ts";

export * from "./stats-types.ts";

/** The two token roll-ups every table scan sums. Exported so period-scoped
 * consumers (the weekly digest) reuse the exact expression instead of keeping a
 * copy that could drift from the column list. */
export const IO_TOKENS = "input_tokens + output_tokens";
export const CACHE_TOKENS = "cache_write_5m + cache_write_1h + cache_read";

/**
 * `FROM` source for anything bucketed by time: one row per session, local hour
 * and model, dated by when its API calls were made. The token and cost columns
 * are named as in `sessions` and sum to them, so one expression serves both.
 * Activity (turns, tools, corrections) has no such split and stays on the day
 * its session started; `ATTRIBUTION_NOTE` says so to the reader.
 */
export const USAGE = `(SELECT u.*, s.project_id, s.project_alias, s.project_path, s.claude_dir,
      s.project_root
    FROM session_usage u JOIN sessions s ON s.path = u.path)`;

/** Sessions active in a group of `USAGE` rows, each counted once. */
const ACTIVE_SESSIONS = "COUNT(DISTINCT path)";

/** `AND day BETWEEN ? AND ?` when a period is given — pair with the period's
 * two bind values, appended after any project scope. */
const periodScope = (period?: DayRange): string => (period ? "AND day BETWEEN ? AND ?" : "");
const periodBinds = (period?: DayRange): string[] => (period ? [period.start, period.end] : []);

/** `AND project_id = ?` when scoped — pair with `scopedAll` so the bind list
 * can't drift from the SQL fragment across the two branches. */
const projectScope = (projectId?: string): string => (projectId ? "AND project_id = ?" : "");

/** Run a query whose SQL embeds `projectScope(projectId)`: the project id (when
 * present) binds first, then the remaining params — one call site per query
 * instead of a hand-rolled two-branch ternary at each. */
function scopedAll<T>(
  db: Database,
  sql: string,
  projectId: string | undefined,
  ...params: (string | number)[]
): T[] {
  return (
    projectId ? db.query(sql).all(projectId, ...params) : db.query(sql).all(...params)
  ) as T[];
}

function scopedGet<T>(
  db: Database,
  sql: string,
  projectId: string | undefined,
  ...params: (string | number)[]
): T {
  return (projectId ? db.query(sql).get(projectId, ...params) : db.query(sql).get(...params)) as T;
}

/** Tokens per model that no price is known for (they count as $0). */
function unpricedModels(db: Database, projectId?: string): UnpricedModel[] {
  return scopedAll<UnpricedModel>(
    db,
    `SELECT json_extract(gap.value, '$.model') AS model,
        SUM(json_extract(gap.value, '$.tokens')) AS tokens
      FROM sessions, json_each(sessions.pricing_gaps_json) AS gap
      WHERE json_extract(gap.value, '$.quality') = 'unpriced' ${projectScope(projectId)}
      GROUP BY 1 ORDER BY tokens DESC, model`,
    projectId,
  );
}

export function portfolioSummary(db: Database, projectId?: string): PortfolioSummary {
  const r = scopedGet<{
    sessions: number;
    projects: number;
    cost: number;
    est_cost: number;
    it: number;
    ot: number;
    cw: number;
    cr: number;
  }>(
    db,
    `SELECT
        COUNT(*) AS sessions,
        COUNT(DISTINCT project_id) AS projects,
        COALESCE(SUM(cost_total), 0) AS cost,
        COALESCE(SUM(estimated_cost), 0) AS est_cost,
        COALESCE(SUM(input_tokens), 0) AS it,
        COALESCE(SUM(output_tokens), 0) AS ot,
        COALESCE(SUM(cache_write_5m + cache_write_1h), 0) AS cw,
        COALESCE(SUM(cache_read), 0) AS cr
      FROM sessions WHERE 1 = 1 ${projectScope(projectId)}`,
    projectId,
  );
  const days = scopedGet<{ first: string | null; last: string | null }>(
    db,
    `SELECT MIN(day) AS first, MAX(day) AS last FROM ${USAGE} WHERE 1 = 1 ${projectScope(projectId)}`,
    projectId,
  );
  return {
    sessions: r.sessions,
    projects: r.projects,
    cost: r.cost,
    estimatedShare: r.cost > 0 ? r.est_cost / r.cost : 0,
    unpriced: unpricedModels(db, projectId),
    inputTokens: r.it,
    outputTokens: r.ot,
    cacheWriteTokens: r.cw,
    cacheReadTokens: r.cr,
    firstDay: days.first,
    lastDay: days.last,
  };
}

export function spendByMonth(db: Database, projectId?: string): MonthRow[] {
  return scopedAll<MonthRow>(
    db,
    `SELECT substr(day, 1, 7) AS month,
        SUM(cost_total) AS cost,
        ${ACTIVE_SESSIONS} AS sessions,
        SUM(${IO_TOKENS}) AS ioTokens,
        SUM(${CACHE_TOKENS}) AS cacheTokens
      FROM ${USAGE} WHERE 1 = 1 ${projectScope(projectId)}
      GROUP BY 1 ORDER BY 1`,
    projectId,
  );
}

/** Projects ranked by spend, optionally only what was spent in one day range. */
export function spendByProject(db: Database, limit = 20, period?: DayRange): ProjectRow[] {
  return db
    .query(
      `SELECT project_id AS projectId,
        MAX(project_alias) AS projectAlias,
        MAX(project_path) AS projectPath,
        ${GROUP_CLAUDE_DIR} AS claudeDir,
        SUM(cost_total) AS cost,
        ${ACTIVE_SESSIONS} AS sessions,
        SUM(${IO_TOKENS}) AS ioTokens,
        SUM(${CACHE_TOKENS}) AS cacheTokens
      FROM ${period ? USAGE : "sessions"} WHERE 1 = 1 ${periodScope(period)}
      GROUP BY project_id ORDER BY cost DESC LIMIT ?`,
    )
    .all(...periodBinds(period), limit) as ProjectRow[];
}

export function topSessions(db: Database, limit = 10, projectId?: string): SessionRankRow[] {
  return scopedAll<SessionRankRow>(
    db,
    `SELECT session_id AS sessionId,
        path,
        project_path AS projectPath,
        title,
        cost_total AS cost,
        (${IO_TOKENS}) AS ioTokens,
        (${CACHE_TOKENS}) AS cacheTokens,
        start_time AS startTime
      FROM sessions WHERE 1 = 1 ${projectScope(projectId)}
      ORDER BY cost_total DESC LIMIT ?`,
    projectId,
    limit,
  );
}

/** Per-model totals: calls, indexed cost, and the full token mix (what
 * repricing needs). */
export interface ModelTotals {
  calls: number;
  cost: number;
  tokens: TokenCounts;
}

/**
 * Every model's totals across the index, optionally scoped to one project
 * and/or one period. `spendByModel`, `whatIfRepricing`, and the weekly digest's
 * model mix all read it, so a model's calls/cost/token mix is folded in exactly
 * one place no matter which surface asks.
 */
export function modelTotals(
  db: Database,
  projectId?: string,
  period?: DayRange,
): Map<string, ModelTotals> {
  const rows = scopedAll<{ model: string; calls: number; cost: number } & TokenCounts>(
    db,
    `SELECT model, SUM(api_calls) AS calls, SUM(cost_total) AS cost,
        SUM(input_tokens) AS inputTokens,
        SUM(output_tokens) AS outputTokens,
        SUM(cache_write_5m) AS cacheWrite5mTokens,
        SUM(cache_write_1h) AS cacheWrite1hTokens,
        SUM(cache_read) AS cacheReadTokens
      FROM ${USAGE} WHERE model <> '' ${projectScope(projectId)} ${periodScope(period)}
      GROUP BY model ORDER BY model`,
    projectId,
    ...periodBinds(period),
  );
  return new Map(
    rows.map(({ model, calls, cost, ...tokens }) => [model, { calls, cost, tokens }] as const),
  );
}

/** Aggregate per-model spend across all sessions. */
export function spendByModel(db: Database, projectId?: string): ModelRow[] {
  return [...modelTotals(db, projectId).entries()]
    .map(([model, v]) => ({
      model,
      calls: v.calls,
      cost: v.cost,
      ioTokens: ioTokens(v.tokens),
      cacheTokens: cacheTokens(v.tokens),
    }))
    .sort((a, b) => b.cost - a.cost);
}

export const CACHE_WRITE = "cache_write_5m + cache_write_1h";

const withRatio = <T extends { writeTokens: number; readTokens: number }>(
  r: T,
): T & { ratio: number } => ({
  ...r,
  ratio: r.writeTokens > 0 ? r.readTokens / r.writeTokens : 0,
});

/** Portfolio-wide cache totals for the insights header — or one period's, when
 * a day range is given (the weekly digest's cache section is this same query
 * with the `day` filter). `cache_waste` is worked out per call at index time
 * (see `CacheWaste` in cache-rewrites.ts). */
export function cacheSummary(db: Database, period?: DayRange): CacheSummary {
  return db
    .query(
      `SELECT COALESCE(SUM(cost_cache_write), 0) AS writeCost,
        COALESCE(SUM(cost_cache_read), 0) AS readCost,
        COALESCE(SUM(cache_waste), 0) AS waste,
        COALESCE(SUM(cost_total), 0) AS totalCost
      FROM ${period ? USAGE : "sessions"} WHERE 1 = 1 ${periodScope(period)}`,
    )
    .get(...periodBinds(period)) as CacheSummary;
}

/** Projects ranked by cache waste (worst offenders first). */
export function cacheWasteByProject(db: Database, limit = 50): ProjectCacheRow[] {
  const rows = db
    .query(
      `SELECT project_id AS projectId,
        MAX(project_alias) AS projectAlias,
        MAX(project_path) AS projectPath,
        ${GROUP_CLAUDE_DIR} AS claudeDir,
        COUNT(*) AS sessions,
        SUM(${CACHE_WRITE}) AS writeTokens,
        SUM(cache_read) AS readTokens,
        SUM(cost_cache_write) AS writeCost,
        SUM(cost_cache_read) AS readCost,
        SUM(cost_input) AS inputCost,
        SUM(cost_output) AS outputCost,
        SUM(cost_total) AS totalCost,
        COALESCE(SUM(cache_waste), 0) AS waste,
        COALESCE(SUM(cache_rewrites), 0) AS rewrites,
        COALESCE(SUM(cache_rewrite_cost), 0) AS rewriteCost
      FROM sessions
      GROUP BY project_id
      HAVING SUM(${CACHE_WRITE}) > 0
      ORDER BY waste DESC, writeCost DESC
      LIMIT ?`,
    )
    .all(limit) as Omit<ProjectCacheRow, "ratio">[];
  return rows.map(withRatio);
}

/** Sessions in one project ranked by cache waste. */
export function cacheWasteBySession(
  db: Database,
  projectId: string,
  limit = 100,
): SessionCacheRow[] {
  const rows = db
    .query(
      `SELECT session_id AS sessionId,
        path,
        title,
        start_time AS startTime,
        project_path AS projectPath,
        (${CACHE_WRITE}) AS writeTokens,
        cache_read AS readTokens,
        cost_cache_write AS writeCost,
        cost_cache_read AS readCost,
        cost_input AS inputCost,
        cost_output AS outputCost,
        cost_total AS totalCost,
        COALESCE(cache_waste, 0) AS waste,
        COALESCE(cache_rewrites, 0) AS rewrites,
        COALESCE(cache_rewrite_cost, 0) AS rewriteCost
      FROM sessions
      WHERE project_id = ? AND (${CACHE_WRITE}) > 0
      ORDER BY waste DESC, cost_cache_write DESC
      LIMIT ?`,
    )
    .all(projectId, limit) as Omit<SessionCacheRow, "ratio">[];
  return rows.map(withRatio);
}

/**
 * Daily spend series for the burn charts (optionally one project), oldest day
 * first. `sessions` are the sessions active that day, so one running past
 * midnight is on both; `repeat` says how many of them a wider bucket has already
 * counted, which is what lets `bucketSeries` count each session once.
 */
export function spendByDay(db: Database, projectId?: string): DayRow[] {
  interface Row extends Omit<DayRow, "repeat"> {
    inWeek: number;
    inMonth: number;
    ever: number;
  }
  // `prev` is the session's previous active day. In the same week (or month) as
  // this one, it means an earlier day of that bucket holds the session already.
  const rows = scopedAll<Row>(
    db,
    `WITH per_day AS (
        SELECT path, day,
          LAG(day) OVER (PARTITION BY path ORDER BY day) AS prev,
          SUM(cost_total) AS cost,
          SUM(${IO_TOKENS}) AS io,
          SUM(${CACHE_TOKENS}) AS cached
        FROM ${USAGE} WHERE 1 = 1 ${projectScope(projectId)}
        GROUP BY path, day)
      SELECT day,
        SUM(cost) AS cost,
        COUNT(*) AS sessions,
        SUM(io) AS ioTokens,
        SUM(cached) AS cacheTokens,
        COALESCE(SUM(prev >= date(day, 'weekday 0', '-6 days')), 0) AS inWeek,
        COALESCE(SUM(substr(prev, 1, 7) = substr(day, 1, 7)), 0) AS inMonth,
        COUNT(prev) AS ever
      FROM per_day GROUP BY day ORDER BY day`,
    projectId,
  );
  return rows.map(({ inWeek, inMonth, ever, ...row }) =>
    ever > 0 ? { ...row, repeat: { week: inWeek, month: inMonth, all: ever } } : row,
  );
}

/** Local weekday × hour cells for the activity heatmap: sessions by when they
 * started, cost by when its API calls were made. `localtime` converts the stored
 * UTC start_time to the machine's timezone. */
export function activityHeatmap(db: Database): HeatCell[] {
  return db
    .query(
      `SELECT weekday, hour, SUM(sessions) AS sessions, SUM(cost) AS cost FROM (
        SELECT CAST(strftime('%w', start_time, 'localtime') AS INTEGER) AS weekday,
          CAST(strftime('%H', start_time, 'localtime') AS INTEGER) AS hour,
          1 AS sessions, 0.0 AS cost
        FROM sessions WHERE start_time IS NOT NULL
        UNION ALL
        SELECT CAST(strftime('%w', day) AS INTEGER), hour, 0, cost_total FROM session_usage)
      GROUP BY weekday, hour`,
    )
    .all() as HeatCell[];
}

export { parseJson };

/* ————————————————————————————————————————————————————————————————————————
 * Duration, distribution, cadence
 * ———————————————————————————————————————————————————————————————————————— */

/** Linear-interpolated percentile of an ascending-sorted array (p in [0,1]). */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const a = sorted[lo] ?? 0;
  const b = sorted[hi] ?? a;
  return a + (b - a) * (idx - lo);
}

/** Session-duration and active-time rollup, optionally for one project. */
export function durationSummary(db: Database, projectId?: string): DurationSummary {
  const rows = scopedAll<{ d: number; a: number }>(
    db,
    `SELECT duration_ms AS d, COALESCE(active_ms, 0) AS a
      FROM sessions WHERE duration_ms IS NOT NULL AND duration_ms > 0 ${projectScope(projectId)}`,
    projectId,
  );
  const durations = rows.map((r) => r.d).sort((x, y) => x - y);
  const totalMs = durations.reduce((s, v) => s + v, 0);
  const totalActiveMs = rows.reduce((s, r) => s + r.a, 0);
  return {
    sessions: rows.length,
    totalMs,
    avgMs: rows.length ? totalMs / rows.length : 0,
    medianMs: percentile(durations, 0.5),
    p90Ms: percentile(durations, 0.9),
    totalActiveMs,
    activeShare: totalMs > 0 ? totalActiveMs / totalMs : 0,
  };
}

/** Per-session points for the cost/duration and prompt-length/cost scatters
 * (optionally one project). */
export function sessionScatter(db: Database, limit = 1000, projectId?: string): ScatterSession[] {
  const query = `SELECT session_id AS sessionId,
      path,
      title,
      project_path AS projectPath,
      cost_total AS cost,
      duration_ms AS durationMs,
      COALESCE(active_ms, 0) AS activeMs,
      turns,
      COALESCE(prompt_chars, 0) AS promptChars
    FROM sessions
    WHERE duration_ms IS NOT NULL AND duration_ms > 0 ${projectScope(projectId)}
    ORDER BY cost_total DESC LIMIT ?`;
  return scopedAll<ScatterSession>(db, query, projectId, limit);
}

/** Buckets are ascending with an Infinity-capped tail, so every value lands. */
function bucketIndex(value: number, buckets: { max: number }[]): number {
  const i = buckets.findIndex((b) => value < b.max);
  return i === -1 ? buckets.length - 1 : i;
}

const COST_BUCKETS: { label: string; max: number }[] = [
  { label: "<1¢", max: 0.01 },
  { label: "1–10¢", max: 0.1 },
  { label: "10¢–$1", max: 1 },
  { label: "$1–10", max: 10 },
  { label: "$10–100", max: 100 },
  { label: "$100+", max: Number.POSITIVE_INFINITY },
];

/** Distribution of per-session cost (optionally one project): percentiles,
 * histogram, spend concentration. */
export function costDistribution(db: Database, projectId?: string): CostDistribution {
  const query = `SELECT cost_total AS c FROM sessions
    WHERE cost_total > 0 ${projectScope(projectId)} ORDER BY cost_total ASC`;
  const rows = scopedAll<{ c: number }>(db, query, projectId);
  const costs = rows.map((r) => r.c);
  const total = costs.reduce((s, v) => s + v, 0);
  const buckets = COST_BUCKETS.map((b) => ({ label: b.label, count: 0 }));
  for (const c of costs) {
    (buckets[bucketIndex(c, COST_BUCKETS)] as CostBucket).count += 1;
  }
  // A "top 10%" cohort only exists with ≥10 sessions; below that the slice
  // would just be the single most expensive session, mislabeled — null.
  const topDecileShare =
    costs.length >= 10 && total > 0
      ? costs.slice(Math.floor(costs.length * 0.9)).reduce((s, v) => s + v, 0) / total
      : null;
  return {
    sessions: costs.length,
    mean: costs.length ? total / costs.length : 0,
    p50: percentile(costs, 0.5),
    p90: percentile(costs, 0.9),
    p99: percentile(costs, 0.99),
    max: costs[costs.length - 1] ?? 0,
    topDecileShare,
    buckets,
  };
}

/** Active-day streaks. `today` is the caller's local YYYY-MM-DD. */
export function streaks(db: Database, today: string, projectId?: string): StreakSummary {
  const rows = scopedAll<{ day: string }>(
    db,
    `SELECT DISTINCT day FROM ${USAGE} WHERE 1 = 1 ${projectScope(projectId)} ORDER BY day`,
    projectId,
  );
  const days = rows.map((r) => r.day);
  const daySet = new Set(days);

  let longest = 0;
  let run = 0;
  let prev: string | undefined;
  for (const day of days) {
    run = prev !== undefined && shiftDay(prev, 1) === day ? run + 1 : 1;
    if (run > longest) longest = run;
    prev = day;
  }

  // The streak is alive if the last active day is today or yesterday.
  let current = 0;
  let cursor = daySet.has(today)
    ? today
    : daySet.has(shiftDay(today, -1))
      ? shiftDay(today, -1)
      : "";
  while (cursor && daySet.has(cursor)) {
    current += 1;
    cursor = shiftDay(cursor, -1);
  }

  const windowStart = shiftDay(today, -29);
  const last30 = days.filter((d) => d >= windowStart && d <= today).length;

  return {
    activeDays: days.length,
    longestStreak: longest,
    currentStreak: current,
    last30ActiveDays: last30,
  };
}

/** Month-to-date spend vs last month, plus a run-rate projection. */
export function runRate(db: Database, today: string, projectId?: string): RunRate {
  const month = today.slice(0, 7);
  const dayOfMonth = Number(today.slice(8, 10));
  const [y, m] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  const prev = new Date(Date.UTC(y, m - 2, 1));
  const prevMonth = prev.toISOString().slice(0, 7);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const prevSamePointEnd = `${prevMonth}-${String(Math.min(dayOfMonth, new Date(Date.UTC(y, m - 1, 0)).getUTCDate())).padStart(2, "0")}`;

  const sum = (from: string, to: string): number =>
    scopedGet<{ c: number }>(
      db,
      `SELECT COALESCE(SUM(cost_total), 0) AS c FROM ${USAGE}
      WHERE 1 = 1 ${projectScope(projectId)} AND day >= ? AND day <= ?`,
      projectId,
      from,
      to,
    ).c;

  const monthToDate = sum(`${month}-01`, today);
  const prevMonthSamePoint = sum(`${prevMonth}-01`, prevSamePointEnd);
  const prevMonthTotal = sum(`${prevMonth}-01`, `${prevMonth}-31`);
  return {
    month,
    monthToDate,
    prevMonth,
    prevMonthSamePoint,
    prevMonthTotal,
    // dayOfMonth ≥ 1 for any YYYY-MM-DD input.
    projected: (monthToDate / dayOfMonth) * daysInMonth,
  };
}

/* ————————————————————————————————————————————————————————————————————————
 * Cache TTL split, web tools, estimated share, sidechain
 * ———————————————————————————————————————————————————————————————————————— */

/** How cache writes split between the 5-minute and 1-hour (2× priced) TTLs. */
export function cacheTtlSplit(db: Database, projectId?: string): CacheTtlSplit {
  return scopedGet<CacheTtlSplit>(
    db,
    `SELECT COALESCE(SUM(cache_write_5m), 0) AS write5mTokens,
        COALESCE(SUM(cache_write_1h), 0) AS write1hTokens,
        COALESCE(SUM(cost_cache_write), 0) AS writeCost
      FROM sessions WHERE 1 = 1 ${projectScope(projectId)}`,
    projectId,
  );
}

/** Server-side web search/fetch usage: portfolio summary + top projects. */
export function webToolUsage(
  db: Database,
  limit = 20,
): { summary: WebToolsSummary; byProject: WebToolsProjectRow[] } {
  const summary = db
    .query(
      `SELECT COALESCE(SUM(web_searches), 0) AS searches,
        COALESCE(SUM(web_fetches), 0) AS fetches,
        COALESCE(SUM(web_searches + web_fetches > 0), 0) AS sessions
      FROM sessions`,
    )
    .get() as WebToolsSummary;
  const byProject = db
    .query(
      `SELECT project_id AS projectId,
        MAX(project_alias) AS projectAlias,
        MAX(project_path) AS projectPath,
        ${GROUP_CLAUDE_DIR} AS claudeDir,
        SUM(web_searches) AS searches,
        SUM(web_fetches) AS fetches
      FROM sessions
      GROUP BY project_id
      HAVING SUM(web_searches + web_fetches) > 0
      ORDER BY SUM(web_searches + web_fetches) DESC LIMIT ?`,
    )
    .all(limit) as WebToolsProjectRow[];
  return { summary, byProject };
}

/** Projects whose totals lean on heuristic (non-exact) pricing. */
export function estimatedShareByProject(db: Database, limit = 20): EstimatedShareRow[] {
  return db
    .query(
      `SELECT project_id AS projectId,
        MAX(project_alias) AS projectAlias,
        MAX(project_path) AS projectPath,
        ${GROUP_CLAUDE_DIR} AS claudeDir,
        SUM(cost_total) AS cost,
        SUM(estimated_cost) AS estimatedCost,
        CASE WHEN SUM(cost_total) > 0
          THEN SUM(estimated_cost) / SUM(cost_total) ELSE 0 END AS share
      FROM sessions
      GROUP BY project_id
      HAVING SUM(estimated_cost) > 0
      ORDER BY estimatedCost DESC LIMIT ?`,
    )
    .all(limit) as EstimatedShareRow[];
}

/** How much spend ran on sidechains (subagents), optionally for one project. */
export function sidechainSummary(db: Database, projectId?: string): SidechainSummary {
  const r = scopedGet<Omit<SidechainSummary, "share">>(
    db,
    `SELECT COALESCE(SUM(sidechain_cost), 0) AS cost,
        COALESCE(SUM(sidechain_calls), 0) AS calls,
        COALESCE(SUM(cost_total), 0) AS totalCost,
        COALESCE(SUM(api_calls), 0) AS totalCalls
      FROM sessions WHERE 1 = 1 ${projectScope(projectId)}`,
    projectId,
  );
  return { ...r, share: r.totalCost > 0 ? r.cost / r.totalCost : 0 };
}

/** Daily sidechain vs total spend, oldest first (delegation trend). */
export function sidechainByDay(db: Database): SidechainDayRow[] {
  return db
    .query(
      `SELECT day,
        SUM(sidechain_cost) AS sidechainCost,
        SUM(cost_total) AS totalCost
      FROM session_usage
      GROUP BY day ORDER BY day`,
    )
    .all() as SidechainDayRow[];
}

/** Projects ranked by sidechain (subagent) spend. */
export function sidechainByProject(db: Database, limit = 20): SidechainProjectRow[] {
  return db
    .query(
      `SELECT project_id AS projectId,
        MAX(project_alias) AS projectAlias,
        MAX(project_path) AS projectPath,
        ${GROUP_CLAUDE_DIR} AS claudeDir,
        SUM(cost_total) AS cost,
        COALESCE(SUM(sidechain_cost), 0) AS sidechainCost,
        CASE WHEN SUM(cost_total) > 0
          THEN COALESCE(SUM(sidechain_cost), 0) / SUM(cost_total) ELSE 0 END AS share
      FROM sessions
      GROUP BY project_id
      HAVING COALESCE(SUM(sidechain_cost), 0) > 0
      ORDER BY sidechainCost DESC LIMIT ?`,
    )
    .all(limit) as SidechainProjectRow[];
}

/* ————————————————————————————————————————————————————————————————————————
 * JSON-blob rollups: files, model mix, modes, stop reasons, depth, bash, …
 * ———————————————————————————————————————————————————————————————————————— */

/** Files Claude keeps coming back to, across sessions (optionally one project). */
export function hotFiles(db: Database, projectId?: string, limit = 30): HotFileRow[] {
  const rows = (
    projectId
      ? db.query("SELECT files_json AS j, day FROM sessions WHERE project_id = ?").all(projectId)
      : db.query("SELECT files_json AS j, day FROM sessions").all()
  ) as { j: string | null; day: string | null }[];
  const acc = new Map<string, { sessions: number; lastDay: string | null }>();
  for (const r of rows) {
    for (const file of new Set(parseJson<string[]>(r.j, []))) {
      const a = acc.get(file) ?? { sessions: 0, lastDay: null };
      a.sessions += 1;
      if (r.day && (a.lastDay === null || r.day > a.lastDay)) a.lastDay = r.day;
      acc.set(file, a);
    }
  }
  return [...acc.entries()]
    .map(([file, a]) => ({ file, sessions: a.sessions, lastDay: a.lastDay }))
    .sort((a, b) => b.sessions - a.sessions || (a.file < b.file ? -1 : 1))
    .slice(0, limit);
}

/**
 * Daily spend per model (top `topN` models by total cost; the rest fold into
 * "other"), for the model-mix stacked chart, optionally for one project.
 */
export function modelMixByDay(db: Database, topN = 6, projectId?: string): ModelDayRow[] {
  const top = new Set(
    [...modelTotals(db, projectId).entries()]
      .sort((a, b) => b[1].cost - a[1].cost)
      .slice(0, topN)
      .map(([model]) => model),
  );
  const rows = scopedAll<ModelDayRow>(
    db,
    `SELECT day, model, SUM(cost_total) AS cost FROM ${USAGE}
      WHERE model <> '' ${projectScope(projectId)}
      GROUP BY day, model HAVING SUM(cost_total) > 0 ORDER BY day, model`,
    projectId,
  );
  const out: ModelDayRow[] = [];
  let other: ModelDayRow | undefined;
  for (const row of rows) {
    if (other && other.day !== row.day) {
      out.push(other);
      other = undefined;
    }
    if (top.has(row.model)) out.push(row);
    else if (other) other.cost += row.cost;
    else other = { ...row, model: "other" };
  }
  if (other) out.push(other);
  return out;
}

const DEPTH_BUCKETS: { label: string; max: number }[] = [
  { label: "1", max: 2 },
  { label: "2–3", max: 4 },
  { label: "4–7", max: 8 },
  { label: "8–15", max: 16 },
  { label: "16+", max: Number.POSITIVE_INFINITY },
];

/* Shared row folds: `analyticsRollup`'s single portfolio scan and the
 * per-project slices below feed rows through the SAME accumulator, so the
 * portfolio Tools view and the project pages can never disagree about
 * error rates or bucket boundaries. */

interface ToolFold {
  uses: Map<string, number>;
  errors: Map<string, number>;
  sessions: Map<string, number>;
}

const newToolFold = (): ToolFold => ({ uses: new Map(), errors: new Map(), sessions: new Map() });

function addToolRow(acc: ToolFold, toolsJson: string | null, errorsJson: string | null): void {
  for (const [tool, n] of Object.entries(parseJson<Record<string, number>>(toolsJson, {}))) {
    acc.uses.set(tool, (acc.uses.get(tool) ?? 0) + n);
    acc.sessions.set(tool, (acc.sessions.get(tool) ?? 0) + 1);
  }
  for (const [tool, n] of Object.entries(parseJson<Record<string, number>>(errorsJson, {}))) {
    acc.errors.set(tool, (acc.errors.get(tool) ?? 0) + n);
  }
}

function toolRows(acc: ToolFold): ToolUsageRow[] {
  return [...acc.uses.entries()]
    .map(([tool, uses]) => {
      const errors = acc.errors.get(tool) ?? 0;
      return {
        tool,
        uses,
        errors,
        errorRate: uses > 0 ? errors / uses : 0,
        sessions: acc.sessions.get(tool) ?? 0,
      };
    })
    .sort((a, b) => b.uses - a.uses);
}

interface DepthFold {
  buckets: DepthBucket[];
  byMonth: Map<string, { sum: number; turns: number }>;
  turns: number;
  sum: number;
  maxDepth: number;
}

const newDepthFold = (): DepthFold => ({
  buckets: DEPTH_BUCKETS.map((b) => ({ label: b.label, turns: 0 })),
  byMonth: new Map(),
  turns: 0,
  sum: 0,
  maxDepth: 0,
});

function addDepthRow(acc: DepthFold, depthsJson: string | null, month: string | null): void {
  for (const depth of parseJson<number[]>(depthsJson, [])) {
    if (depth <= 0) continue;
    acc.turns += 1;
    acc.sum += depth;
    if (depth > acc.maxDepth) acc.maxDepth = depth;
    (acc.buckets[bucketIndex(depth, DEPTH_BUCKETS)] as DepthBucket).turns += 1;
    if (month) {
      const m = acc.byMonth.get(month) ?? { sum: 0, turns: 0 };
      m.sum += depth;
      m.turns += 1;
      acc.byMonth.set(month, m);
    }
  }
}

function depthStats(acc: DepthFold): TurnDepthStats {
  return {
    turns: acc.turns,
    avgDepth: acc.turns > 0 ? acc.sum / acc.turns : 0,
    maxDepth: acc.maxDepth,
    buckets: acc.buckets,
    byMonth: [...acc.byMonth.entries()]
      .map(([month, m]) => ({ month, avgDepth: m.sum / m.turns, turns: m.turns }))
      .sort((a, b) => (a.month < b.month ? -1 : 1)),
  };
}

/** Turn-depth stats (buckets + monthly trend), optionally for one project. */
export function turnDepthStats(db: Database, projectId?: string): TurnDepthStats {
  const query = `SELECT turn_depths_json AS j, month FROM sessions
    WHERE 1 = 1 ${projectScope(projectId)}`;
  const rows = scopedAll<{ j: string | null; month: string | null }>(db, query, projectId);
  const acc = newDepthFold();
  for (const r of rows) addDepthRow(acc, r.j, r.month);
  return depthStats(acc);
}

/** Everything the project page charts need, in one bundle. The two JSON-blob
 * series (tools, turn depth) fold in ONE pass over the project's rows; the rest
 * are SQL aggregates and stay in SQLite where they're cheapest. */
export function projectTrends(db: Database, projectId: string): ProjectTrends {
  const rows = db
    .query(
      `SELECT month, tools_json, tool_errors_json, turn_depths_json
      FROM sessions WHERE project_id = ?`,
    )
    .all(projectId) as {
    month: string | null;
    tools_json: string | null;
    tool_errors_json: string | null;
    turn_depths_json: string | null;
  }[];
  const toolFold = newToolFold();
  const depthFold = newDepthFold();
  for (const r of rows) {
    addToolRow(toolFold, r.tools_json, r.tool_errors_json);
    addDepthRow(depthFold, r.turn_depths_json, r.month);
  }
  return {
    daily: spendByDay(db, projectId),
    modelMix: modelMixByDay(db, 6, projectId),
    scatter: sessionScatter(db, 500, projectId),
    distribution: costDistribution(db, projectId),
    turnDepth: depthStats(depthFold),
    tools: toolRows(toolFold),
  };
}

/** How many hot files the TUI project preview lists — the pane is ~half a
 * terminal wide, so a top-3 teaser (the full list lives in the web project
 * Files tab) beats a scrolling table. */
export const PREVIEW_HOT_FILES = 3;

/** The per-project chart lines the TUI project preview renders — computed at
 * the screen boundary (ProjectsView) and passed in as plain props, so the
 * preview component stays free of database access. */
export interface ProjectPreviewStats {
  /** Weekly cost series, oldest first. */
  weeklyBurn: number[];
  distribution: CostDistribution;
  turnDepth: TurnDepthStats;
  /** The project's most-touched files (top PREVIEW_HOT_FILES). */
  hotFiles: HotFileRow[];
}

export function projectPreviewStats(db: Database, projectId: string): ProjectPreviewStats {
  return {
    weeklyBurn: bucketSeries(spendByDay(db, projectId), "week").map((p) => p.cost),
    distribution: costDistribution(db, projectId),
    turnDepth: turnDepthStats(db, projectId),
    hotFiles: hotFiles(db, projectId, PREVIEW_HOT_FILES),
  };
}

/**
 * Compaction pressure: which sessions/projects chronically hit the context
 * ceiling. Own = not subagent, not inherited, not a copy's (`ownCompactions`);
 * the `compactions` INT column is a per-row convenience that counts copies.
 */
export function compactionUsage(db: Database, limit = 30): CompactionUsage {
  const totalSessions = (db.query("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
  let sessions = 0;
  let compactions = 0;
  let auto = 0;
  let manual = 0;
  let unknown = 0;
  let sidechain = 0;
  let inherited = 0;
  const perProject = new Map<string, { sessions: number; compactions: number }>();
  for (const b of ownCompactions(db)) {
    if (b.own.length > 0) {
      sessions += 1;
      const p = perProject.get(b.projectId) ?? { sessions: 0, compactions: 0 };
      p.sessions += 1;
      p.compactions += b.own.length;
      perProject.set(b.projectId, p);
    }
    compactions += b.own.length;
    auto += b.triggers.auto ?? 0;
    manual += b.triggers.manual ?? 0;
    unknown += b.own.length - (b.triggers.auto ?? 0) - (b.triggers.manual ?? 0);
    sidechain += b.sidechain;
    inherited += b.inherited;
  }
  // Top-N by raw compaction count UNION top-N by share: the `compaction-pressure`
  // rule ranks by share, so a small high-share project must stay reachable even
  // when bigger projects out-count it.
  const projectRows = db
    .query(
      `SELECT project_id AS projectId,
          MAX(project_alias) AS projectAlias,
          MAX(project_path) AS projectPath,
          ${GROUP_CLAUDE_DIR} AS claudeDir,
          COUNT(*) AS sessions
        FROM sessions
        GROUP BY project_id`,
    )
    .all() as Omit<CompactionProjectRow, "share" | "sessionsWithCompaction" | "compactions">[];
  const withShare: CompactionProjectRow[] = projectRows.flatMap((p) => {
    const own = perProject.get(p.projectId);
    if (!own) return [];
    return {
      ...p,
      sessionsWithCompaction: own.sessions,
      compactions: own.compactions,
      share: own.sessions / p.sessions,
    };
  });
  // Half the budget each, so the union never exceeds `limit`. The share half
  // only ranks projects the rule can judge (COMPACTION_MIN_SESSIONS), or
  // one-session share-1.0 projects would crowd out every qualifying one.
  const countBudget = Math.ceil(limit / 2);
  const shareBudget = Math.floor(limit / 2);
  const byCount = [...withShare]
    .sort((a, b) => b.compactions - a.compactions || a.projectId.localeCompare(b.projectId))
    .slice(0, countBudget);
  const byShare = withShare
    .filter((p) => p.sessions >= COMPACTION_MIN_SESSIONS)
    .sort(
      (a, b) =>
        b.share - a.share || b.sessions - a.sessions || a.projectId.localeCompare(b.projectId),
    )
    .slice(0, shareBudget);
  const keep = new Set([...byCount, ...byShare].map((p) => p.projectId));
  const byProject = withShare
    .filter((p) => keep.has(p.projectId))
    .sort((a, b) => b.compactions - a.compactions || a.projectId.localeCompare(b.projectId));
  return {
    summary: { sessions, totalSessions, compactions, auto, manual, unknown, sidechain, inherited },
    byProject,
  };
}

/* ————————————————————————————————————————————————————————————————————————
 * Concurrency and cross-insights
 * ———————————————————————————————————————————————————————————————————————— */

/** Sanity cap on one session's wall-clock span: a garbage-but-parseable
 * end_time must not make the day walk crawl to the year 3000. */
const MAX_SESSION_SPAN_MS = 7 * 24 * 60 * 60 * 1000;

/** How many sessions overlap in time — parallel-Claude usage, optionally for one project. */
export function concurrency(db: Database, projectId?: string): ConcurrencySummary {
  const rows = scopedAll<{ s: string; e: string }>(
    db,
    `SELECT start_time AS s, end_time AS e FROM sessions
      WHERE start_time IS NOT NULL AND end_time IS NOT NULL ${projectScope(projectId)}`,
    projectId,
  );
  interface Edge {
    ms: number;
    delta: 1 | -1;
  }
  const edges: Edge[] = [];
  for (const r of rows) {
    const start = Date.parse(r.s);
    const end = Date.parse(r.e);
    if (Number.isNaN(start) || Number.isNaN(end) || end < start) continue;
    // A zero-duration session still counts: give it a 1ms floor so its start
    // edge isn't cancelled before it is observed.
    const clampedEnd = Math.min(Math.max(end, start + 1), start + MAX_SESSION_SPAN_MS);
    edges.push({ ms: start, delta: 1 }, { ms: clampedEnd, delta: -1 });
  }
  // Ends sort before starts at the same instant so touching sessions don't
  // count as overlapping.
  edges.sort((a, b) => a.ms - b.ms || a.delta - b.delta);
  const perDay = new Map<string, number>();
  let open = 0;
  let peak = 0;
  // Rolling local-day cursor: consecutive edges almost always share a day, so
  // recompute the day string only on rollover instead of per edge.
  let dayStr = "";
  let dayEndMs = Number.NEGATIVE_INFINITY;
  const dayAt = (ms: number): string => {
    if (ms >= dayEndMs || dayStr === "") {
      dayStr = localDayOfMs(ms);
      const next = new Date(ms);
      next.setHours(24, 0, 0, 0);
      dayEndMs = next.getTime();
    }
    return dayStr;
  };
  for (let i = 0; i < edges.length; i++) {
    open += (edges[i] as Edge).delta;
    if (open <= 0) continue;
    if (open > peak) peak = open;
    // `open` holds until the next edge; credit every local day that span
    // touches, so a session pair overlapping across midnight still marks the
    // morning side (a start-edge-only walk would skip days where the overlap
    // merely persists).
    const spanEnd = edges[i + 1]?.ms ?? (edges[i] as Edge).ms;
    for (let ms = (edges[i] as Edge).ms; ; ) {
      const day = dayAt(ms);
      if (open > (perDay.get(day) ?? 0)) perDay.set(day, open);
      if (dayEndMs >= spanEnd) break;
      ms = dayEndMs;
    }
  }
  const days = [...perDay.entries()]
    .map(([day, maxConcurrent]) => ({ day, maxConcurrent }))
    .sort((a, b) => (a.day < b.day ? -1 : 1));
  const parallel = days.filter((d) => d.maxConcurrent >= 2).length;
  return {
    peak,
    parallelDayShare: days.length > 0 ? parallel / days.length : 0,
    days,
  };
}

const IDLE_BUCKETS: { label: string; max: number }[] = [
  { label: "<25% idle", max: 0.25 },
  { label: "25–50% idle", max: 0.5 },
  { label: "50–75% idle", max: 0.75 },
  { label: "75%+ idle", max: Number.POSITIVE_INFINITY },
];

/** The idle-share bucket a session belongs to; undefined without a duration. */
export function idleBucketOf(durationMs: number | null, activeMs: number): string | undefined {
  if (durationMs === null || durationMs <= 0) return undefined;
  return IDLE_BUCKETS[idleBucketIndex(durationMs, activeMs)]?.label;
}

const idleBucketIndex = (durationMs: number, activeMs: number): number =>
  bucketIndex(Math.max(0, Math.min(1, 1 - activeMs / durationMs)), IDLE_BUCKETS);

/**
 * Cross-insight: does cache waste concentrate in sessions that sat idle
 * (cache TTL expiring between turns)? Sessions bucketed by idle share.
 */
export function idleVsCache(db: Database): IdleCacheBucket[] {
  const rows = db
    .query(
      `SELECT duration_ms AS d,
        COALESCE(active_ms, 0) AS a,
        (${CACHE_WRITE}) AS w,
        cache_read AS r,
        cost_cache_write AS wc,
        COALESCE(cache_waste, 0) AS waste
      FROM sessions
      WHERE duration_ms > 0 AND (${CACHE_WRITE}) > 0`,
    )
    .all() as { d: number; a: number; w: number; r: number; wc: number; waste: number }[];
  const acc = IDLE_BUCKETS.map(() => ({ sessions: 0, w: 0, r: 0, wc: 0, waste: 0 }));
  for (const row of rows) {
    const a = acc[idleBucketIndex(row.d, row.a)] as (typeof acc)[number];
    a.sessions += 1;
    a.w += row.w;
    a.r += row.r;
    a.wc += row.wc;
    a.waste += row.waste;
  }
  return acc.map((a, i) => ({
    bucket: IDLE_BUCKETS[i]?.label ?? "?",
    sessions: a.sessions,
    ratio: a.w > 0 ? a.r / a.w : 0,
    wasteShare: a.wc > 0 ? a.waste / a.wc : 0,
  }));
}

/** Tool-error rate per ISO week (attributed to each session's day). */
export function errorRateByWeek(db: Database): ErrorWeekRow[] {
  const rows = db
    .query("SELECT day, tools_json AS t, tool_errors_json AS e FROM sessions WHERE day IS NOT NULL")
    .all() as { day: string; t: string | null; e: string | null }[];
  const acc = new Map<string, { calls: number; errors: number }>();
  for (const r of rows) {
    const week = weekOf(r.day);
    const a = acc.get(week) ?? { calls: 0, errors: 0 };
    for (const n of Object.values(parseJson<Record<string, number>>(r.t, {}))) a.calls += n;
    for (const n of Object.values(parseJson<Record<string, number>>(r.e, {}))) a.errors += n;
    acc.set(week, a);
  }
  return [...acc.entries()]
    .map(([week, a]) => ({
      week,
      toolCalls: a.calls,
      errors: a.errors,
      errorRate: a.calls > 0 ? a.errors / a.calls : 0,
    }))
    .sort((a, b) => (a.week < b.week ? -1 : 1));
}

/* ————————————————————————————————————————————————————————————————————————
 * Parse coverage
 * ———————————————————————————————————————————————————————————————————————— */

/** Coverage counters + the derived share, guarded for a zero-line denominator
 * (an empty index, or sessions indexed before schema v11). */
function coverageRow(a: {
  sessions: number;
  lines: number;
  parseErrors: number;
  unknownEvents: number;
}): ParseCoverageSummary {
  return { ...a, unparsedShare: a.lines > 0 ? (a.parseErrors + a.unknownEvents) / a.lines : 0 };
}

/** The newest Claude Code version a session ran under: the one it is judged by. */
export function newestVersion(versionsJson: string | null): string | undefined {
  let newest: string | undefined;
  for (const v of parseJson<string[]>(versionsJson, [])) {
    if (!v) continue;
    if (newest === undefined || compareVersions(v, newest) > 0) newest = v;
  }
  return newest;
}

/**
 * How much of the indexed session files this build of the parser understood,
 * portfolio-wide and per Claude Code version (schema v11 columns).
 *
 * The format is undocumented and changes between releases, so a rising
 * unparsed share on the newest version is the signal that this parser has
 * fallen behind — see the `parse-coverage-drop` diagnostic.
 *
 * Version attribution is **best effort**: a session records every version it
 * ran under (it can span an upgrade), and the whole session is attributed to
 * the newest of them — the version most likely to have written the lines the
 * parser choked on. Sessions with no recorded version contribute to the
 * summary but to no version row (there is nothing to blame). Rows are sorted
 * newest version first, so the first row is the one to judge the parser by.
 */
export function parseCoverage(db: Database): ParseCoverageStats {
  const rows = db
    .query(
      `SELECT COALESCE(parse_lines, 0) AS lines,
          COALESCE(parse_errors, 0) AS parseErrors,
          COALESCE(unknown_events, 0) AS unknownEvents,
          versions_json AS versions
        FROM sessions`,
    )
    .all() as {
    lines: number;
    parseErrors: number;
    unknownEvents: number;
    versions: string | null;
  }[];

  const total = { sessions: 0, lines: 0, parseErrors: 0, unknownEvents: 0 };
  const byVersion = new Map<string, typeof total>();
  for (const r of rows) {
    total.sessions += 1;
    total.lines += r.lines;
    total.parseErrors += r.parseErrors;
    total.unknownEvents += r.unknownEvents;

    const newest = newestVersion(r.versions);
    if (newest === undefined) continue;
    const a = byVersion.get(newest) ?? { sessions: 0, lines: 0, parseErrors: 0, unknownEvents: 0 };
    a.sessions += 1;
    a.lines += r.lines;
    a.parseErrors += r.parseErrors;
    a.unknownEvents += r.unknownEvents;
    byVersion.set(newest, a);
  }

  return {
    summary: coverageRow(total),
    byVersion: [...byVersion.entries()]
      .map(([version, a]) => ({ version, ...coverageRow(a) }))
      .sort(
        (a, b) =>
          compareVersions(b.version, a.version) ||
          // Distinct strings can compare equal ("v2.1" vs "2.1.0"): break the
          // tie on the raw text so the order is total and stable.
          (a.version < b.version ? -1 : a.version > b.version ? 1 : 0),
      ),
  };
}

/* ————————————————————————————————————————————————————————————————————————
 * Context tax & what-if repricing
 * ———————————————————————————————————————————————————————————————————————— */

/**
 * The fixed context overhead each project's sessions pay before the user types
 * anything, from the `first_prompt_tokens` baseline (schema v9): per project,
 * the median / p90 / mean across its sessions, ranked by median.
 *
 * Percentiles, not a mean alone: one session opened with a giant paste (or a
 * continuation session resuming from an inherited compaction summary) inflates
 * the average, while the median still shows the recurring floor. Sessions with
 * no main-chain API call carry no baseline and are excluded entirely — a NULL
 * is "unknown", not zero.
 */
export function contextTax(db: Database, projectId?: string, limit = 30): ContextTax {
  const rows = scopedAll<{
    projectId: string;
    projectAlias: string | null;
    projectPath: string | null;
    claudeDir: string;
    tokens: number;
  }>(
    db,
    `SELECT project_id AS projectId, project_alias AS projectAlias,
        project_path AS projectPath, ${ROW_CLAUDE_DIR} AS claudeDir,
        first_prompt_tokens AS tokens
      FROM sessions
      WHERE first_prompt_tokens IS NOT NULL ${projectScope(projectId)}`,
    projectId,
  );

  const byProject = new Map<
    string,
    { alias: string | null; path: string | null; claudeDir: string; values: number[] }
  >();
  const all: number[] = [];
  for (const r of rows) {
    all.push(r.tokens);
    let p = byProject.get(r.projectId);
    if (!p) {
      p = { alias: r.projectAlias, path: r.projectPath, claudeDir: r.claudeDir, values: [] };
      byProject.set(r.projectId, p);
    }
    // A project's rows can disagree on project_path / alias (the encoded id is
    // the stable key); the greatest non-null value wins — the same MAX() rule
    // `knownProjectLabels` applies in SQL, so both name a project identically.
    if (r.projectPath !== null && (p.path === null || r.projectPath > p.path))
      p.path = r.projectPath;
    if (r.projectAlias !== null && (p.alias === null || r.projectAlias > p.alias))
      p.alias = r.projectAlias;
    // An alias group can span roots; '' = spans several (see GROUP_CLAUDE_DIR).
    if (p.claudeDir !== r.claudeDir) p.claudeDir = "";
    p.values.push(r.tokens);
  }
  all.sort((a, b) => a - b);

  const projects: ContextTaxRow[] = [...byProject.entries()].map(([id, p]) => {
    const values = p.values.sort((a, b) => a - b);
    const total = values.reduce((s, v) => s + v, 0);
    return {
      projectId: id,
      projectAlias: p.alias,
      projectPath: p.path,
      claudeDir: p.claudeDir,
      sessions: values.length,
      avgTokens: values.length ? total / values.length : 0,
      medianTokens: percentile(values, 0.5),
      p90Tokens: percentile(values, 0.9),
    };
  });
  const byMedian = (a: ContextTaxRow, b: ContextTaxRow) =>
    b.medianTokens - a.medianTokens || a.projectId.localeCompare(b.projectId);
  projects.sort(byMedian);
  // Half the budget goes to projects the `context-tax-heavy` rule can judge, or
  // enough one-off sessions with a big opening paste would crowd them all out.
  const judged = projects
    .filter((p) => p.sessions >= CONTEXT_TAX_MIN_SESSIONS)
    .slice(0, Math.floor(limit / 2));
  const keep = new Set(judged);
  for (const p of projects) {
    if (keep.size >= limit) break;
    keep.add(p);
  }

  return {
    summary: {
      sessions: all.length,
      medianTokens: percentile(all, 0.5),
      p90Tokens: percentile(all, 0.9),
    },
    byProject: [...keep].sort(byMedian),
  };
}

// The repricing fold itself lives bun-free in session-insights.ts, shared
// with the per-session what-if — re-exported here so existing callers keep
// their import site.
export { WHATIF_MODELS } from "./session-insights.ts";

/**
 * Replay each model's ACTUAL portfolio-wide token mix at the current models'
 * rates — the "should I have routed this work somewhere cheaper?" signal.
 * The fold (alternative selection, all four token categories, both cache-write
 * TTLs, the caveat contract) is `repriceModelMixes` in `session-insights.ts`,
 * shared with the per-session what-if so the two scopes cannot disagree.
 */
export function whatIfRepricing(
  db: Database,
  pricing: PricingTable,
  projectId?: string,
): WhatIfRepricing {
  const groups = new Map<string, CallGroup[]>();
  for (const { model, calls, maxPrompt, ...tokens } of scopedAll<
    { model: string; calls: number; maxPrompt: number } & TokenCounts
  >(
    db,
    `SELECT model, api_calls AS calls, max_prompt AS maxPrompt,
        input_tokens AS inputTokens,
        output_tokens AS outputTokens,
        cache_write_5m AS cacheWrite5mTokens,
        cache_write_1h AS cacheWrite1hTokens,
        cache_read AS cacheReadTokens
      FROM ${USAGE} WHERE model <> '' ${projectScope(projectId)}`,
    projectId,
  )) {
    const list = groups.get(model) ?? [];
    list.push({ calls, tokens, maxPrompt });
    groups.set(model, list);
  }
  return repriceModelMixes(
    [...modelTotals(db, projectId).entries()].map(([model, v]) => ({
      model,
      calls: v.calls,
      cost: v.cost,
      tokens: v.tokens,
      groups: groups.get(model),
    })),
    pricing,
  );
}

/**
 * Where one session's cost sits among every indexed session's (and among its
 * own project's). The percentile is the share of sessions costing STRICTLY
 * LESS than this one (NULL costs read as $0), so a tied-cheapest session
 * reads p0 rather than p100. Undefined when the session isn't in the index
 * (e.g. analyzed by bare path). Cohort sizes ride along so render sites can
 * hedge tiny cohorts (`MIN_RANK_COHORT` — "p50 of 2 sessions" is noise). Id
 * resolution is `sessionRowById`, the same rule the session route uses, and
 * both cohorts fold in one table scan.
 */
export function sessionCostRank(db: Database, sessionId: string): SessionCostRank | undefined {
  const row = sessionRowById(db, sessionId);
  if (!row) return undefined;
  const r = db
    .query(
      `SELECT COUNT(*) AS n,
        COALESCE(SUM(CASE WHEN COALESCE(cost_total, 0) < ? THEN 1 ELSE 0 END), 0) AS below,
        COALESCE(SUM(CASE WHEN project_id = ? THEN 1 ELSE 0 END), 0) AS pn,
        COALESCE(SUM(CASE WHEN project_id = ? AND COALESCE(cost_total, 0) < ? THEN 1 ELSE 0 END), 0) AS pbelow
       FROM sessions`,
    )
    .get(row.cost, row.projectId, row.projectId, row.cost) as {
    n: number;
    below: number;
    pn: number;
    pbelow: number;
  };
  const cohort = (sessions: number, below: number): CostRankCohort => ({
    sessions,
    pct: sessions > 0 ? Math.round((100 * below) / sessions) : 0,
  });
  return {
    cost: row.cost,
    portfolio: cohort(r.n, r.below),
    project: cohort(r.pn, r.pbelow),
  };
}

/* ————————————————————————————————————————————————————————————————————————
 * Single-pass analytics rollup
 * ———————————————————————————————————————————————————————————————————————— */

/**
 * Every per-session JSON rollup, folded in ONE table scan. The Tools surfaces
 * (web `/api/analytics`, the TUI tools view, CLI stats) need most of these at
 * once; scanning per metric multiplied full-table JSON parsing by the metric
 * count. Bash families and test runs are classified here — at query time —
 * from the raw command heads stored in the index (schema v6), so those
 * heuristics can change without a reindex.
 */
/**
 * Fold every per-session JSON blob into the portfolio rollup in one table scan.
 * Optionally scoped to a project and/or an inclusive day range: the range
 * filters on the `day` column (a session's START day), so a session counts
 * its activity toward the period it began in. Spend for the same period comes
 * from `USAGE` and is dated by call.
 */
export function analyticsRollup(
  db: Database,
  projectId?: string,
  period?: DayRange,
): AnalyticsRollup {
  interface Row {
    project_id: string;
    day: string | null;
    month: string | null;
    cost: number | null;
    retriesN: number;
    testRetriesN: number;
    turnsN: number;
    testFailStreakN: number;
    testStreakEditsN: number;
    redundantReadsN: number;
    correctionTurnsN: number;
    interruptionTurnsN: number;
    reread_files_json: string | null;
    tools_json: string | null;
    tool_errors_json: string | null;
    skills_json: string | null;
    skill_errors_json: string | null;
    skill_turn_costs_json: string | null;
    slash_commands_json: string | null;
    subagents_json: string | null;
    commands_json: string | null;
    command_errors_json: string | null;
    retries_json: string | null;
    permission_modes_json: string | null;
    stop_reasons_json: string | null;
    turn_depths_json: string | null;
    versions_json: string | null;
    branches_json: string | null;
  }
  const rows = scopedAll<Row>(
    db,
    `SELECT project_id, day, month, cost_total AS cost,
        COALESCE(retries, 0) AS retriesN,
        COALESCE(test_retries, 0) AS testRetriesN,
        COALESCE(turns, 0) AS turnsN,
        COALESCE(test_fail_streak, 0) AS testFailStreakN,
        COALESCE(test_streak_edits, 0) AS testStreakEditsN,
        COALESCE(redundant_reads, 0) AS redundantReadsN,
        COALESCE(correction_turns, 0) AS correctionTurnsN,
        COALESCE(interruption_turns, 0) AS interruptionTurnsN,
        reread_files_json,
        tools_json, tool_errors_json, skills_json, skill_errors_json,
        skill_turn_costs_json, slash_commands_json,
        subagents_json, commands_json, command_errors_json, retries_json,
        permission_modes_json, stop_reasons_json, turn_depths_json,
        versions_json, branches_json
      FROM sessions WHERE 1 = 1 ${projectScope(projectId)} ${periodScope(period)}`,
    projectId,
    ...periodBinds(period),
  );

  const toolFold = newToolFold();

  interface SkillAcc {
    invocations: number;
    sessions: number;
    errors: number;
    projects: Set<string>;
    firstUsed: string | null;
    lastUsed: string | null;
    attributedTurns: number;
    attributedCost: number;
    totalCost: number;
    daily: Map<string, number>;
  }
  const skillAcc = new Map<string, SkillAcc>();
  const skillOf = (name: string): SkillAcc => {
    let a = skillAcc.get(name);
    if (!a) {
      a = {
        invocations: 0,
        sessions: 0,
        errors: 0,
        projects: new Set(),
        firstUsed: null,
        lastUsed: null,
        attributedTurns: 0,
        attributedCost: 0,
        totalCost: 0,
        daily: new Map(),
      };
      skillAcc.set(name, a);
    }
    return a;
  };

  const slashAcc = new Map<string, { sessions: number; lastUsed: string | null }>();
  const subagentFreq = new Map<string, number>();
  const bashAcc = new Map<string, { uses: number; errors: number; sessions: number }>();
  // Distinct heads repeat across sessions — classify each once.
  const isTestHead = new Map<string, boolean>();
  const testOf = (head: string): boolean => {
    let t = isTestHead.get(head);
    if (t === undefined) {
      t = isTestCommand(head);
      isTestHead.set(head, t);
    }
    return t;
  };
  let testRuns = 0;
  let testFailures = 0;
  let testSessions = 0;

  let retryTotal = 0;
  let testReruns = 0;
  let retrySessions = 0;
  const retryAcc = new Map<string, { retries: number; sessions: number }>();

  // Thrash (schema v12 columns): cheap column folds plus one JSON fold for the
  // portfolio-wide top re-read files (per-session deduped, like hotFiles).
  let testThrashSessions = 0;
  let editTestSessions = 0;
  let worstTestFailStreak = 0;
  let redundantReadsTotal = 0;
  let rereadSessions = 0;
  const rereadFileAcc = new Map<string, number>();

  // Corrections (schema v13 columns): plain column sums plus a weekly trend
  // folded in this same scan (weeks keyed off each session's `day`; undated
  // sessions count toward the totals but not the trend).
  let correctionSessions = 0;
  let correctionTurnsTotal = 0;
  let interruptionTurnsTotal = 0;
  let realPromptTurns = 0;
  const correctionWeekAcc = new Map<string, { correctionTurns: number; turns: number }>();

  const modeAcc = new Map<string, { turns: number; sessions: number; totalCost: number }>();
  const reasonAcc = new Map<string, { count: number; sessions: number }>();

  const depthFold = newDepthFold();

  const versionAcc = new Map<
    string,
    { sessions: number; firstDay: string | null; lastDay: string | null }
  >();
  const branchAcc = new Map<string, { sessions: number; cost: number }>();

  for (const r of rows) {
    const cost = r.cost ?? 0;

    addToolRow(toolFold, r.tools_json, r.tool_errors_json);

    for (const [name, n] of Object.entries(parseJson<Record<string, number>>(r.skills_json, {}))) {
      const a = skillOf(name);
      a.invocations += n;
      a.sessions += 1;
      a.projects.add(r.project_id);
      a.totalCost += cost;
      if (r.day) {
        if (a.firstUsed === null || r.day < a.firstUsed) a.firstUsed = r.day;
        if (a.lastUsed === null || r.day > a.lastUsed) a.lastUsed = r.day;
        a.daily.set(r.day, (a.daily.get(r.day) ?? 0) + n);
      }
    }
    for (const [name, n] of Object.entries(
      parseJson<Record<string, number>>(r.skill_errors_json, {}),
    )) {
      skillOf(name).errors += n;
    }
    // Turn-scoped attribution (schema v10): the cost of the turns that invoked
    // the skill, summed across sessions — the primary skill-cost number.
    for (const [name, v] of Object.entries(
      parseJson<Record<string, { turns?: number; cost?: number }>>(r.skill_turn_costs_json, {}),
    )) {
      const a = skillOf(name);
      a.attributedTurns += v.turns ?? 0;
      a.attributedCost += v.cost ?? 0;
    }

    for (const name of Object.keys(parseJson<Record<string, number>>(r.slash_commands_json, {}))) {
      const a = slashAcc.get(name) ?? { sessions: 0, lastUsed: null };
      a.sessions += 1;
      if (r.day && (a.lastUsed === null || r.day > a.lastUsed)) a.lastUsed = r.day;
      slashAcc.set(name, a);
    }

    for (const name of new Set(parseJson<string[]>(r.subagents_json, []))) {
      subagentFreq.set(name, (subagentFreq.get(name) ?? 0) + 1);
    }

    // Bash families and test runs, classified from the raw heads.
    const heads = parseJson<Record<string, number>>(r.commands_json, {});
    const headErrors = parseJson<Record<string, number>>(r.command_errors_json, {});
    const familiesThisSession = new Set<string>();
    let ranTests = false;
    for (const [head, n] of Object.entries(heads)) {
      const family = head.split(" ", 1)[0] as string;
      const a = bashAcc.get(family) ?? { uses: 0, errors: 0, sessions: 0 };
      a.uses += n;
      if (!familiesThisSession.has(family)) {
        a.sessions += 1;
        familiesThisSession.add(family);
      }
      bashAcc.set(family, a);
      if (testOf(head)) {
        testRuns += n;
        ranTests = true;
      }
    }
    for (const [head, n] of Object.entries(headErrors)) {
      const family = head.split(" ", 1)[0] as string;
      const a = bashAcc.get(family);
      if (a) a.errors += n;
      if (testOf(head)) testFailures += n;
    }
    if (ranTests) testSessions += 1;

    retryTotal += r.retriesN;
    testReruns += r.testRetriesN;
    if (r.retriesN > 0) retrySessions += 1;

    if (r.testFailStreakN >= THRASH_STREAK_MIN) {
      testThrashSessions += 1;
      if (r.testStreakEditsN > 0) editTestSessions += 1;
    }
    if (r.testFailStreakN > worstTestFailStreak) worstTestFailStreak = r.testFailStreakN;
    redundantReadsTotal += r.redundantReadsN;
    if (r.redundantReadsN >= THRASH_REREAD_MIN) rereadSessions += 1;
    for (const file of new Set(parseJson<string[]>(r.reread_files_json, []))) {
      rereadFileAcc.set(file, (rereadFileAcc.get(file) ?? 0) + 1);
    }

    if (r.correctionTurnsN > 0) correctionSessions += 1;
    correctionTurnsTotal += r.correctionTurnsN;
    interruptionTurnsTotal += r.interruptionTurnsN;
    realPromptTurns += r.turnsN;
    if (r.day) {
      const week = weekOf(r.day);
      const w = correctionWeekAcc.get(week) ?? { correctionTurns: 0, turns: 0 };
      w.correctionTurns += r.correctionTurnsN;
      w.turns += r.turnsN;
      correctionWeekAcc.set(week, w);
    }
    for (const [tool, n] of Object.entries(parseJson<Record<string, number>>(r.retries_json, {}))) {
      const a = retryAcc.get(tool) ?? { retries: 0, sessions: 0 };
      a.retries += n;
      a.sessions += 1;
      retryAcc.set(tool, a);
    }

    for (const [mode, turns] of Object.entries(
      parseJson<Record<string, number>>(r.permission_modes_json, {}),
    )) {
      const a = modeAcc.get(mode) ?? { turns: 0, sessions: 0, totalCost: 0 };
      a.turns += turns;
      a.sessions += 1;
      a.totalCost += cost;
      modeAcc.set(mode, a);
    }

    for (const [reason, n] of Object.entries(
      parseJson<Record<string, number>>(r.stop_reasons_json, {}),
    )) {
      const a = reasonAcc.get(reason) ?? { count: 0, sessions: 0 };
      a.count += n;
      a.sessions += 1;
      reasonAcc.set(reason, a);
    }

    addDepthRow(depthFold, r.turn_depths_json, r.month);

    for (const v of new Set(parseJson<string[]>(r.versions_json, []))) {
      const a = versionAcc.get(v) ?? { sessions: 0, firstDay: null, lastDay: null };
      a.sessions += 1;
      if (r.day) {
        if (a.firstDay === null || r.day < a.firstDay) a.firstDay = r.day;
        if (a.lastDay === null || r.day > a.lastDay) a.lastDay = r.day;
      }
      versionAcc.set(v, a);
    }

    for (const b of new Set(parseJson<string[]>(r.branches_json, []))) {
      if (!b) continue;
      const a = branchAcc.get(b) ?? { sessions: 0, cost: 0 };
      a.sessions += 1;
      a.cost += cost;
      branchAcc.set(b, a);
    }
  }

  return {
    tools: toolRows(toolFold),
    skills: [...skillAcc.entries()]
      .map(([name, a]) => ({
        name,
        invocations: a.invocations,
        sessions: a.sessions,
        projects: a.projects.size,
        errors: a.errors,
        errorRate: a.invocations > 0 ? a.errors / a.invocations : 0,
        firstUsed: a.firstUsed,
        lastUsed: a.lastUsed,
        attributedTurns: a.attributedTurns,
        attributedCost: a.attributedCost,
        totalCost: a.totalCost,
        avgCostPerSession: a.sessions > 0 ? a.totalCost / a.sessions : 0,
        daily: [...a.daily.entries()]
          .map(([day, count]) => ({ day, count }))
          .sort((x, y) => (x.day < y.day ? -1 : 1)),
      }))
      .sort((a, b) => b.invocations - a.invocations),
    slashCommands: [...slashAcc.entries()]
      .map(([name, a]) => ({ name, ...a }))
      .sort((a, b) => b.sessions - a.sessions),
    subagents: [...subagentFreq.entries()]
      .map(([name, sessions]) => ({ name, sessions }))
      .sort((a, b) => b.sessions - a.sessions),
    bash: [...bashAcc.entries()]
      .map(([command, a]) => ({
        command,
        uses: a.uses,
        errors: a.errors,
        errorRate: a.uses > 0 ? a.errors / a.uses : 0,
        sessions: a.sessions,
      }))
      .sort((a, b) => b.uses - a.uses)
      .slice(0, 30),
    tests: {
      runs: testRuns,
      failures: testFailures,
      sessions: testSessions,
      failureRate: testRuns > 0 ? testFailures / testRuns : 0,
    },
    retries: {
      total: retryTotal,
      testReruns,
      sessions: retrySessions,
      byTool: [...retryAcc.entries()]
        .map(([tool, a]) => ({ tool, ...a }))
        .sort((a, b) => b.retries - a.retries),
    },
    thrash: {
      testThrashSessions,
      editTestSessions,
      worstTestFailStreak,
      redundantReads: redundantReadsTotal,
      rereadSessions,
      topRereadFiles: [...rereadFileAcc.entries()]
        .map(([file, sessions]) => ({ file, sessions }))
        .sort((a, b) => b.sessions - a.sessions || (a.file < b.file ? -1 : 1))
        .slice(0, 10),
    },
    corrections: {
      sessions: correctionSessions,
      correctionTurns: correctionTurnsTotal,
      interruptionTurns: interruptionTurnsTotal,
      turns: realPromptTurns,
      correctionShare: realPromptTurns > 0 ? correctionTurnsTotal / realPromptTurns : 0,
      interruptionShare: realPromptTurns > 0 ? interruptionTurnsTotal / realPromptTurns : 0,
      weekly: [...correctionWeekAcc.entries()]
        .map(([week, w]) => ({ week, ...w }))
        .sort((a, b) => (a.week < b.week ? -1 : 1)),
    },
    permissionModes: [...modeAcc.entries()]
      .map(([mode, a]) => ({
        mode,
        turns: a.turns,
        sessions: a.sessions,
        totalCost: a.totalCost,
        avgCostPerSession: a.sessions > 0 ? a.totalCost / a.sessions : 0,
      }))
      .sort((a, b) => b.turns - a.turns),
    stopReasons: [...reasonAcc.entries()]
      .map(([reason, a]) => ({ reason, count: a.count, sessions: a.sessions }))
      .sort((a, b) => b.count - a.count),
    turnDepth: depthStats(depthFold),
    versions: [...versionAcc.entries()]
      .map(([version, a]) => ({ version, ...a }))
      .sort(
        (a, b) =>
          (b.lastDay ?? "").localeCompare(a.lastDay ?? "") ||
          compareVersions(b.version, a.version) ||
          a.version.localeCompare(b.version),
      ),
    branches: [...branchAcc.entries()]
      .map(([branch, a]) => ({ branch, ...a }))
      .sort((a, b) => b.sessions - a.sessions || b.cost - a.cost)
      .slice(0, 30),
  };
}

/**
 * The shared stats view behind both `cc-analyzer stats` and the web
 * `/api/stats` route. The CLI may scope it to one project; frontends may append
 * extras, but the common shape is assembled in exactly one place.
 */
export function buildPortfolioStats(
  db: Database,
  today: string,
  opts: { projectId?: string; projectLimit?: number; topLimit?: number } = {},
): PortfolioStats {
  const projectId = opts.projectId;
  return {
    summary: portfolioSummary(db, projectId),
    byMonth: spendByMonth(db, projectId),
    byProject: projectId ? [] : spendByProject(db, opts.projectLimit ?? 20),
    byModel: spendByModel(db, projectId),
    top: topSessions(db, opts.topLimit ?? 10, projectId),
    duration: durationSummary(db, projectId),
    distribution: costDistribution(db, projectId),
    streaks: streaks(db, today, projectId),
    runRate: runRate(db, today, projectId),
    sidechain: sidechainSummary(db, projectId),
    estimatedByProject: projectId ? [] : estimatedShareByProject(db),
  };
}
