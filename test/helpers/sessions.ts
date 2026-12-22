import type { Database } from "bun:sqlite";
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
    compactions: 0,
  };
  const full = { ...defaults, ...row };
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
