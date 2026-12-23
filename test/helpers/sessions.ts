import type { Database } from "bun:sqlite";
import { spendByProject } from "../../src/core/stats.ts";
import { localDayOfMs } from "../../src/core/stats-types.ts";

const USAGE_COLUMNS = [
  "api_calls",
  "input_tokens",
  "output_tokens",
  "cache_write_5m",
  "cache_write_1h",
  "cache_read",
  "cost_input",
  "cost_output",
  "cost_cache_write",
  "cost_cache_read",
  "cost_total",
  "sidechain_calls",
  "sidechain_cost",
  "cache_waste",
] as const;

type Usage = Record<(typeof USAGE_COLUMNS)[number], number>;

/**
 * The `session_usage` rows the indexer would write for a session whose calls all
 * fell on its start day: one per model in `models_json`, plus a nameless rest so
 * their sum is the row's own totals.
 */
function insertUsage(db: Database, row: Record<string, string | number | null>): void {
  const start = row.start_time ? new Date(String(row.start_time)) : undefined;
  const day = row.day ?? (start ? localDayOfMs(start.getTime()) : "2000-01-01");
  const rest = Object.fromEntries(USAGE_COLUMNS.map((c) => [c, Number(row[c] ?? 0)])) as Usage;
  const rows: [string, Usage][] = [];
  for (const [model, m] of Object.entries(JSON.parse(String(row.models_json ?? "{}")))) {
    // biome-ignore lint/suspicious/noExplicitAny: fixture JSON
    const { apiCalls = 0, tokens = {}, cost = {} } = m as any;
    const usage: Usage = {
      api_calls: apiCalls,
      input_tokens: tokens.inputTokens ?? 0,
      output_tokens: tokens.outputTokens ?? 0,
      cache_write_5m: tokens.cacheWrite5mTokens ?? 0,
      cache_write_1h: tokens.cacheWrite1hTokens ?? 0,
      cache_read: tokens.cacheReadTokens ?? 0,
      cost_input: cost.input ?? 0,
      cost_output: cost.output ?? 0,
      cost_cache_write: cost.cacheWrite ?? 0,
      cost_cache_read: cost.cacheRead ?? 0,
      cost_total: cost.total ?? 0,
      sidechain_calls: 0,
      sidechain_cost: 0,
      cache_waste: 0,
    };
    for (const c of USAGE_COLUMNS) rest[c] -= usage[c];
    rows.push([model, usage]);
  }
  rows.push(["", rest]);
  const insert = db.query(
    `INSERT INTO session_usage (path, day, hour, model, ${USAGE_COLUMNS.join(", ")})
      VALUES (?, ?, ?, ?, ${USAGE_COLUMNS.map(() => "?").join(", ")})`,
  );
  for (const [model, usage] of rows) {
    insert.run(
      row.path as string,
      day,
      start?.getHours() ?? 0,
      model,
      ...USAGE_COLUMNS.map((c) => usage[c]),
    );
  }
}

/**
 * Insert a session row with sane defaults for every commonly-asserted column;
 * a test overrides only what it cares about. JSON columns take pre-stringified
 * values (`'{"git status":1}'`), matching what the indexer stores.
 */
export function insertSession(
  db: Database,
  row: Record<string, string | number | null> & { path: string },
): void {
  const defaults: Record<string, string | number | null> = {
    claude_dir: "/tmp/claude",
    project_id: "p1",
    project_path: "/p/one",
    session_id: row.path,
    title: row.path,
    cost_total: 0,
    cost_estimated: 0,
    estimated_cost: 0,
    cost_input: 0,
    cost_output: 0,
    cost_cache_write: 0,
    cost_cache_read: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_write_5m: 0,
    cache_write_1h: 0,
    cache_read: 0,
    turns: 0,
    api_calls: 0,
    tool_calls: 0,
    web_searches: 0,
    web_fetches: 0,
    active_ms: 0,
    sidechain_calls: 0,
    sidechain_cost: 0,
    prompt_chars: 0,
    retries: 0,
    test_retries: 0,
    test_streak_edits: 0,
    compactions: 0,
  };
  const full = { ...defaults, ...row };
  // The indexer writes the count and the records together.
  if (Number(full.compactions) > 0 && full.compactions_json === undefined) {
    full.compactions_json = JSON.stringify(
      Array.from({ length: Number(full.compactions) }, () => ({})),
    );
  }
  // What the indexer stores for a session that never re-wrote its cache.
  const n = (col: string) => Number(full[col] ?? 0);
  const written = n("cache_write_5m") + n("cache_write_1h");
  full.cache_waste ??=
    written > 0 ? n("cost_cache_write") * Math.max(0, 1 - n("cache_read") / written) : 0;
  const cols = Object.keys(full);
  db.query(
    `INSERT INTO sessions (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
  ).run(...(Object.values(full) as (string | number | null)[]));
  insertUsage(db, full);
}

/**
 * What must hold after ANY index run, failed files and retained rows included:
 * `session_usage` splits exactly the rows of `sessions`, column by column, and
 * grouping either table by project gives the same money.
 */
export function usageMismatches(db: Database): string[] {
  const out: string[] = [];
  const orphans = db
    .query("SELECT DISTINCT path FROM session_usage WHERE path NOT IN (SELECT path FROM sessions)")
    .all() as { path: string }[];
  for (const o of orphans) out.push(`usage without a session: ${o.path}`);
  for (const column of USAGE_COLUMNS) {
    const rows = db
      .query(
        `SELECT s.path, COALESCE(s.${column}, 0) AS want, COALESCE(u.got, 0) AS got
        FROM sessions s LEFT JOIN
          (SELECT path, SUM(${column}) AS got FROM session_usage GROUP BY path) u ON u.path = s.path
        WHERE ABS(COALESCE(s.${column}, 0) - COALESCE(u.got, 0)) > 1e-9`,
      )
      .all() as { path: string; want: number; got: number }[];
    for (const r of rows)
      out.push(`${column} of ${r.path}: ${r.want}, but its days sum to ${r.got}`);
  }
  const byDay = new Map(
    spendByProject(db, -1, { start: "0000", end: "9999" }).map((p) => [p.projectId, p]),
  );
  for (const p of spendByProject(db, -1)) {
    const d = byDay.get(p.projectId);
    // A session without a call or a date has no day.
    if (!d && p.cost === 0) continue;
    if (!d || Math.abs(d.cost - p.cost) > 1e-9 || d.claudeDir !== p.claudeDir)
      out.push(`project ${p.projectId}: ${JSON.stringify(p)} by day: ${JSON.stringify(d)}`);
  }
  return out;
}
