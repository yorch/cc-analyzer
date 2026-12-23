/**
 * The query behind every "sessions ranked by X" list: one function for the web
 * route, the CLI's next steps and the TUI's evidence list, so they cannot rank
 * or total a signal differently. Vocabulary and wording are in the bun-free
 * `session-signals.ts`; the numbers come from the same columns and expressions
 * the rollups in `stats.ts` sum, which is what makes a list agree with the
 * finding that pointed at it.
 */

import type { Database } from "bun:sqlite";
import { isTestCommand } from "./analyze.ts";
import { ownCompactions } from "./compactions.ts";
import type { PortfolioDiagnostic } from "./portfolio-diagnostics.ts";
import type { PricingGap } from "./pricing.ts";
import { knownProjectLabels, LAST_ACTIVITY_MS, ROW_CLAUDE_DIR, sessionRefs } from "./queries.ts";
import {
  type EvidenceSession,
  isDatedList,
  type SessionSignal,
  type SessionsEvidence,
  SIGNAL_INFO,
  type SignalReport,
  type SignalScope,
  type SignalSession,
} from "./session-signals.ts";
import {
  CACHE_TOKENS,
  CACHE_WRITE,
  costDistribution,
  IO_TOKENS,
  idleBucketOf,
  newestVersion,
  parseJson,
  percentile,
} from "./stats.ts";

/** Rows a list holds at most; the totals always cover every session. */
export const MAX_SIGNAL_ROWS = 1000;
/** Sessions shown with a finding itself. */
export const TOP_EVIDENCE_SESSIONS = 3;
/** Tools, files or models named beside a value. */
const MAX_NAMES = 3;

type Counts = Record<string, number>;

interface Row {
  sessionId: string | null;
  path: string;
  title: string | null;
  projectId: string;
  projectAlias: string | null;
  projectPath: string | null;
  claudeDir: string;
  cost: number;
  costEstimated: number;
  ioTokens: number;
  cacheTokens: number;
  startTime: string | null;
  turns: number;
  apiCalls: number;
  toolCalls: number;
  mtimeMs: number;
  durationMs: number | null;
  activeMs: number;
  versions: string | null;
  written: number;
  read: number;
  v: number | null;
  o: number | null;
  a: string | null;
  b: string | null;
}

/** Per signal: the value, what it is part of, and up to two JSON columns. */
const COLUMNS: Record<SessionSignal, { v?: string; o?: string; a?: string; b?: string }> = {
  cost: { v: "cost_total" },
  retries: { v: "retries", a: "retries_json" },
  "test-streak": { v: "test_fail_streak", a: "commands_json" },
  "re-reads": { v: "redundant_reads", a: "reread_files_json" },
  corrections: { v: "correction_turns", o: "turns" },
  interruptions: { v: "interruption_turns", o: "turns" },
  // Counted by `ownCompactions`: a copied file repeats its original's.
  compactions: {},
  "cache-waste": { v: "cache_waste", o: "cost_cache_write" },
  "context-tax": { v: "first_prompt_tokens" },
  subagents: { v: "sidechain_cost", o: "cost_total" },
  "tool-errors": { a: "tools_json", b: "tool_errors_json" },
  estimated: { v: "estimated_cost", o: "cost_total" },
  unpriced: { a: "pricing_gaps_json" },
  unparsed: { v: "COALESCE(parse_errors, 0) + COALESCE(unknown_events, 0)", o: "parse_lines" },
};

/** The same for a signal measured within a range of call days (`DATED_JOIN`). */
const DATED_COLUMNS: Partial<Record<SessionSignal, { v: string; o: string }>> = {
  cost: { v: "u_cost", o: "cost_total" },
  "cache-waste": { v: "u_waste", o: "u_write_cost" },
  subagents: { v: "u_subagents", o: "u_cost" },
};

/** Each session's usage on the days in range, from the rows every dated figure
 *  in `stats.ts` sums, so a list adds up to the bar or week it was opened from. */
const datedJoin = (days: string): string =>
  `JOIN (SELECT path AS u_path, SUM(cost_total) AS u_cost, SUM(cache_waste) AS u_waste,
      SUM(cost_cache_write) AS u_write_cost, SUM(sidechain_cost) AS u_subagents,
      SUM(${CACHE_WRITE}) AS u_written, SUM(cache_read) AS u_read
    FROM session_usage WHERE ${days} GROUP BY path) ON u_path = path`;

const sum = (counts: Counts): number => Object.values(counts).reduce((s, c) => s + c, 0);
/** One tool's count. `Object.hasOwn`: a tool may be called "constructor". */
const countOf = (counts: Counts, name: string): number =>
  Object.hasOwn(counts, name) ? (counts[name] ?? 0) : 0;
const topNames = (counts: Counts): string[] =>
  Object.entries(counts)
    .filter(([, c]) => c > 0)
    .sort((x, y) => y[1] - x[1])
    .slice(0, MAX_NAMES)
    .map(([name, c]) => `${name} ${c}`);

/** Every session in the scope with its value, unfiltered. */
function measure(
  signal: SessionSignal,
  row: Row,
  tool: string | undefined,
): { value: number; of?: number; names?: string[]; gaps?: PricingGap[] } {
  const base = { value: row.v ?? 0, ...(row.o === null ? {} : { of: row.o }) };
  switch (signal) {
    case "retries": {
      const byTool = parseJson<Counts>(row.a, {});
      return tool ? { value: countOf(byTool, tool) } : { ...base, names: topNames(byTool) };
    }
    case "tool-errors": {
      const calls = parseJson<Counts>(row.a, {});
      const errors = parseJson<Counts>(row.b, {});
      return tool
        ? { value: countOf(errors, tool), of: countOf(calls, tool) }
        : { value: sum(errors), of: sum(calls), names: topNames(errors) };
    }
    case "re-reads":
      return { ...base, names: parseJson<string[]>(row.a, []).slice(0, 1) };
    case "unpriced": {
      const gaps = parseJson<PricingGap[]>(row.a, []).filter((g) => g.quality === "unpriced");
      return {
        value: gaps.reduce((s, g) => s + g.tokens, 0),
        names: [...new Set(gaps.map((g) => g.model))].slice(0, MAX_NAMES),
        gaps,
      };
    }
    default:
      return base;
  }
}

/** Sessions ranked by one signal, worst first, with totals over the whole scope. */
export function sessionsBySignal(
  db: Database,
  signal: SessionSignal,
  requested: SignalScope = {},
  limit = MAX_SIGNAL_ROWS,
): SignalReport {
  // Only these two count per tool; elsewhere the filter would be shown as applied
  // and do nothing.
  const perTool = signal === "retries" || signal === "tool-errors";
  const scope: SignalScope = perTool ? requested : { ...requested, tool: undefined };
  const { projectId, tool, version, idle, from, to, activeFrom, activeTo } = scope;
  const dated = isDatedList(signal, scope);
  const col = { ...COLUMNS[signal], ...(dated ? DATED_COLUMNS[signal] : {}) };
  const where: string[] = [];
  const binds: string[] = [];
  // The join comes before the WHERE clause, so its days are bound first.
  const days = [...(activeFrom ? ["day >= ?"] : []), ...(activeTo ? ["day <= ?"] : [])];
  for (const day of [activeFrom, activeTo]) if (day) binds.push(day);
  const add = (clause: string, value: string | undefined) => {
    if (!value) return;
    where.push(clause);
    binds.push(value);
  };
  add("project_id = ?", projectId);
  add("day >= ?", from);
  add("day <= ?", to);
  // Sessions with no main-chain call have no baseline: unknown, not zero.
  if (signal === "context-tax") where.push("first_prompt_tokens IS NOT NULL");
  // The idle rollup only looks at sessions that wrote cache.
  if (idle) where.push(`(${CACHE_WRITE}) > 0`);
  const all = db
    .query(
      `SELECT session_id AS sessionId, path, title,
        project_id AS projectId, project_alias AS projectAlias,
        project_path AS projectPath, ${ROW_CLAUDE_DIR} AS claudeDir,
        COALESCE(cost_total, 0) AS cost, cost_estimated AS costEstimated,
        (${IO_TOKENS}) AS ioTokens, (${CACHE_TOKENS}) AS cacheTokens,
        start_time AS startTime,
        turns, api_calls AS apiCalls, tool_calls AS toolCalls,
        ${LAST_ACTIVITY_MS} AS mtimeMs,
        duration_ms AS durationMs, COALESCE(active_ms, 0) AS activeMs,
        versions_json AS versions, ${dated ? "u_written" : `(${CACHE_WRITE})`} AS written,
        ${dated ? "u_read" : "cache_read"} AS read,
        ${col.v ?? "NULL"} AS v, ${col.o ?? "NULL"} AS o,
        ${col.a ?? "NULL"} AS a, ${col.b ?? "NULL"} AS b
      FROM sessions ${days.length > 0 ? datedJoin(days.join(" AND ")) : ""}
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}`,
    )
    .all(...binds) as Row[];

  const compacted =
    signal === "compactions"
      ? new Map(ownCompactions(db).map((c) => [c.path, c.own.length]))
      : undefined;
  const min = SIGNAL_INFO[signal].min ?? 0;
  const listed: SignalSession[] = [];
  const values: number[] = [];
  const unpriced = new Map<string, number>();
  let scanned = 0;
  let total = 0;
  let of = 0;
  let written = 0;
  let read = 0;
  for (const row of all) {
    if (version && newestVersion(row.versions) !== version) continue;
    if (idle && idleBucketOf(row.durationMs, row.activeMs) !== idle) continue;
    scanned += 1;
    written += row.written ?? 0;
    read += row.read ?? 0;
    const m = compacted ? { value: compacted.get(row.path) ?? 0 } : measure(signal, row, tool);
    // A session's whole cost is worth a mention only when these days are part of it.
    if (dated && signal === "cost" && (m.of ?? 0) - m.value < 0.005) m.of = undefined;
    total += m.value;
    if (signal === "test-streak") {
      // Out of the sessions that ran tests at all, as the rule judges it.
      if (Object.keys(parseJson<Counts>(row.a, {})).some(isTestCommand)) of += 1;
    } else of += m.of ?? 0;
    for (const g of m.gaps ?? []) unpriced.set(g.model, (unpriced.get(g.model) ?? 0) + g.tokens);
    // A dated cost list is also the list of who was active, free calls included.
    if ((m.value <= 0 && !(dated && signal === "cost")) || m.value < min) continue;
    values.push(m.value);
    listed.push({
      sessionId: row.sessionId,
      path: row.path,
      title: row.title,
      projectId: row.projectId,
      projectAlias: row.projectAlias,
      projectPath: row.projectPath,
      claudeDir: row.claudeDir,
      cost: row.cost,
      costEstimated: row.costEstimated === 1,
      ioTokens: row.ioTokens,
      cacheTokens: row.cacheTokens,
      startTime: row.startTime,
      turns: row.turns,
      apiCalls: row.apiCalls,
      toolCalls: row.toolCalls,
      mtimeMs: row.mtimeMs,
      value: m.value,
      ...(m.of === undefined ? {} : { of: m.of }),
      ...(m.names && m.names.length > 0 ? { names: m.names } : {}),
    });
  }
  // The path settles ties, so a list and the few sessions shown with a finding
  // agree on the order.
  listed.sort((x, y) => y.value - x.value || y.cost - x.cost || (x.path < y.path ? -1 : 1));
  values.sort((x, y) => x - y);

  return {
    signal,
    scope,
    project: projectId
      ? (knownProjectLabels(db).find((p) => p.projectId === projectId) ?? null)
      : null,
    scanned,
    sessions: listed.length,
    total,
    of,
    worst: listed[0]?.value ?? 0,
    ...(signal === "context-tax"
      ? { median: percentile(values, 0.5), p90: percentile(values, 0.9) }
      : {}),
    ...(signal === "cost" && !from && !to && days.length === 0 && !version && !idle
      ? { topDecileShare: costDistribution(db, projectId).topDecileShare }
      : {}),
    ...(signal === "cache-waste" ? { ratio: written > 0 ? read / written : 0 } : {}),
    ...(signal === "unpriced"
      ? {
          unpriced: [...unpriced.entries()]
            .map(([model, tokens]) => ({ model, tokens }))
            .sort((x, y) => y.tokens - x.tokens || (x.model < y.model ? -1 : 1)),
        }
      : {}),
    rows: listed.slice(0, limit),
  };
}

/**
 * Fill each finding's session evidence with its first few sessions. A step of
 * its own because the rules are pure: they say what to look at, this looks.
 */
export function withTopSessions(
  db: Database,
  diagnostics: readonly PortfolioDiagnostic[],
  limit = TOP_EVIDENCE_SESSIONS,
): PortfolioDiagnostic[] {
  let refOf: ((path: string) => string) | undefined;
  const fill = (target: SessionsEvidence): SessionsEvidence => {
    const { kind: _kind, signal, top: _top, sessions: _sessions, ...scope } = target;
    const report = sessionsBySignal(db, signal, scope, limit);
    refOf ??= sessionRefs(db);
    const ref = refOf;
    return {
      ...target,
      sessions: report.sessions,
      top: report.rows.map(
        ({ path, sessionId, title, value, of, names }): EvidenceSession => ({
          ref: ref(path),
          path,
          sessionId,
          title,
          value,
          ...(of === undefined ? {} : { of }),
          ...(names === undefined ? {} : { names }),
        }),
      ),
    };
  };
  return diagnostics.map((d) =>
    d.evidenceTargets
      ? {
          ...d,
          evidenceTargets: d.evidenceTargets.map((t) => (t.kind === "sessions" ? fill(t) : t)),
        }
      : d,
  );
}
