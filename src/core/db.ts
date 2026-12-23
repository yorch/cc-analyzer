import { Database } from "bun:sqlite";
import { existsSync, renameSync } from "node:fs";
import { indexDbPath } from "./paths.ts";
import { ensurePrivateFile, ensureStateDir, tryLock } from "./state-files.ts";

// The meta table holds the schema version; it must exist before the version
// check, so it's created ahead of the rest of the schema (see openDb).
const META_SCHEMA = `CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  path TEXT PRIMARY KEY,
  claude_dir TEXT NOT NULL,
  project_root TEXT,
  root_name TEXT,
  project_id TEXT NOT NULL,
  project_alias TEXT,
  project_path TEXT,
  session_id TEXT,
  title TEXT,
  start_time TEXT,
  end_time TEXT,
  day TEXT,
  month TEXT,
  duration_ms INTEGER,
  turns INTEGER,
  api_calls INTEGER,
  tool_calls INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_write_5m INTEGER,
  cache_write_1h INTEGER,
  cache_read INTEGER,
  cost_input REAL,
  cost_output REAL,
  cost_cache_write REAL,
  cost_cache_read REAL,
  cost_total REAL,
  cost_estimated INTEGER,
  estimated_cost REAL,
  web_searches INTEGER,
  web_fetches INTEGER,
  active_ms INTEGER,
  sidechain_calls INTEGER,
  sidechain_cost REAL,
  prompt_chars INTEGER,
  retries INTEGER,
  test_retries INTEGER,
  compactions INTEGER,
  cache_rewrites INTEGER,
  cache_rewrite_cost REAL,
  cache_waste REAL,
  first_prompt_tokens INTEGER,
  parse_lines INTEGER,
  parse_errors INTEGER,
  unknown_events INTEGER,
  test_fail_streak INTEGER,
  test_streak_edits INTEGER,
  redundant_reads INTEGER,
  correction_turns INTEGER,
  interruption_turns INTEGER,
  reread_files_json TEXT,
  models_json TEXT,
  pricing_gaps_json TEXT,
  tools_json TEXT,
  tool_errors_json TEXT,
  skills_json TEXT,
  skill_errors_json TEXT,
  skill_turn_costs_json TEXT,
  slash_commands_json TEXT,
  subagents_json TEXT,
  turn_depths_json TEXT,
  permission_modes_json TEXT,
  stop_reasons_json TEXT,
  files_json TEXT,
  branches_json TEXT,
  versions_json TEXT,
  commands_json TEXT,
  command_errors_json TEXT,
  retries_json TEXT,
  compactions_json TEXT,
  size_bytes INTEGER,
  mtime_ms REAL,
  indexed_at REAL
);

CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_claude_dir ON sessions(claude_dir);
CREATE INDEX IF NOT EXISTS idx_sessions_month ON sessions(month);
CREATE INDEX IF NOT EXISTS idx_sessions_day ON sessions(day);
CREATE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(session_id);

CREATE TABLE IF NOT EXISTS session_usage (
  path TEXT NOT NULL,
  day TEXT NOT NULL,
  hour INTEGER NOT NULL,
  model TEXT NOT NULL,
  api_calls INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_write_5m INTEGER NOT NULL,
  cache_write_1h INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cost_input REAL NOT NULL,
  cost_output REAL NOT NULL,
  cost_cache_write REAL NOT NULL,
  cost_cache_read REAL NOT NULL,
  cost_total REAL NOT NULL,
  sidechain_calls INTEGER NOT NULL,
  sidechain_cost REAL NOT NULL,
  cache_waste REAL NOT NULL,
  max_prompt INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (path, day, hour, model)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_session_usage_day ON session_usage(day);

CREATE TABLE IF NOT EXISTS usage_keys (
  key TEXT PRIMARY KEY,
  path TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_keys_path ON usage_keys(path);

CREATE TABLE IF NOT EXISTS reanalyze_keys (
  key TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS reanalyze_done (
  path TEXT PRIMARY KEY
);
`;

// v6: replaces the classified bash/test columns (bash_json, bash_errors_json,
// test_runs, test_failures) with raw normalized command heads
// (commands_json/command_errors_json), so command-family and test-runner
// heuristics classify at query time and can evolve without reindexing. Stale
// indexes must be dropped and rebuilt.
// v7: adds compaction columns — `compactions` (count of the session's OWN
// main-chain compactions: subagent compactions and inherited continuation-file
// boundaries excluded, so one compaction never counts in two rows) plus the
// full `compactions_json` detail for query-time splits.
// v8: compactions_json records now carry the boundary event's `uuid`, which
// `compactionUsage()` dedupes on portfolio-wide. The incremental indexer skips
// unchanged files, so rows written by v7 would keep uuid-less records forever
// and the dedupe would silently no-op — the bump forces the rebuild.
// v9: adds `first_prompt_tokens` — the prompt-side tokens of a session's first
// main-chain API call, the context-tax baseline `contextTax()` takes
// percentiles over. NULL when the session made no main-chain call. Same
// rationale as v8: the incremental indexer skips unchanged files, so rows
// written by v8 would keep the column NULL forever and every established
// project would report no baseline — the bump forces the rebuild.
// v10: adds `skill_turn_costs_json` — per-skill turn-scoped cost attribution
// (the cost of the turns that invoked a skill), the primary skill-cost number
// the surfaces now show. Same rationale as v8/v9: the incremental indexer skips
// unchanged files, so rows written by v9 would carry no attribution forever and
// every skill would report $0 — the bump forces the rebuild.
// v11: adds the parse-coverage columns — `parse_lines`, `parse_errors`,
// `unknown_events` — the per-session record of how much of each JSONL file this
// build of the parser actually understood, which `parseCoverage()` rolls up and
// the `parse-coverage-drop` diagnostic watches. Same rationale as v8/v9/v10:
// the incremental indexer skips unchanged files, so rows written by v10 would
// report zero lines forever and the coverage share would read as a clean 0%
// exactly when it matters most — the bump forces the rebuild.
// v12: adds the thrash columns — `test_fail_streak` (longest run of
// consecutive failing test runs on one chain, the edit→test→fail loop signal),
// `redundant_reads` (Read invocations beyond the second of the same file on
// one chain), and `reread_files_json` (the files read ≥ 3 times, most re-read
// first) — what the thrash session diagnostics and the `test-thrash-pattern` /
// `reread-heavy` insight rules read. Same rationale as v8–v11: the incremental
// indexer skips unchanged files, so rows written by v11 would report zero
// thrash forever — the bump forces the rebuild.
// v13: adds the correction columns — `correction_turns` (real prompts opening
// with a correction marker, per `isCorrectionPrompt`) and `interruption_turns`
// (turns carrying a "[Request interrupted by user…]" marker) — what the
// corrections rollup, the `correction-loop` session diagnostic, and the
// `correction-heavy` insight rule read. Same rationale as v8–v12: the
// incremental indexer skips unchanged files, so rows written by v12 would
// report zero corrections forever — the bump forces the rebuild. Note the
// `isTestCommand`-style trade-off, made the other way here: the correction
// marker list is baked in at index time, so evolving the phrase heuristics
// requires a reindex (unlike command heads, which classify at query time).
// v14: adds `claude_dir` — which Claude Code data directory a session was
// discovered under, now that `claudeRoots()` can resolve more than one. It is
// what scopes the indexer's prune (a row whose root is no longer configured is
// dropped, so removing a root removes its data) and what `index --check`
// counts against. Project ids are made globally unique at index time instead
// (`qualifyProjectId`), so no aggregate query needs a root clause. Same
// rationale as v8–v13: the incremental indexer skips unchanged files, so rows
// written by v13 would carry no root forever and the first multi-root prune
// would treat every one of them as de-configured — the bump forces the rebuild.
// v15: project ids are now root-qualified **uniformly** (`<rootSlug>~<name>`),
// including the primary root's — previously the first root's ids were bare, so
// a project's identity depended on which root sorted first and silently changed
// meaning when the configured list was reordered. Every id in a v14 index is
// therefore the wrong shape; the bump rebuilds them.
// v16: cost accounting changed three ways at once, all baked into indexed
// rows: (1) the `usage_keys` table — each counted API call's stable identity
// (message id), claimed by the file that first counted it, so a
// continuation/copied session file no longer double-counts the parent's spend
// in portfolio rollups; (2) long-context (>200K prompt) calls price at the
// tiered rates; (3) a zero-token call (e.g. a "<synthetic>" error stub) no
// longer flips `cost_estimated` for the whole session. Rows written by v15
// carry the old numbers and no claims — the bump forces the rebuild.
// v18: `claude-sonnet-5` is now priced at the rate Claude Code bills rather
// than the introductory rate LiteLLM publishes (see `PRICE_CORRECTIONS`), a
// 1.5x change in every token category. Cost is computed at index time and
// stored, so v17 rows keep the understated numbers — and the incremental
// indexer skips unchanged files, so they would keep them forever. This is a
// pricing change rather than a shape change, but the bump is the only
// mechanism that forces the rebuild, and "rows computed under the old rule
// stay wrong" is exactly what it exists for.
// v19: orphaned sessions are discovered — a `<id>/subagents/` directory whose
// `<id>.jsonl` was deleted. That subagent work is real spend with no row at
// all under v18, and the incremental indexer only revisits files it already
// knows about, so nothing short of a rebuild would ever find them.
// v20: the `claude-sonnet-5` price correction was removed (see
// `PRICE_CORRECTIONS`). Claude Code 2.1.288 — its embedded catalog and a
// controlled `claude -p` probe agreeing — now bills the $2/$10 rate LiteLLM
// publishes, so v19 rows computed under the forced $3/$15 correction read 1.5x
// high. Cost is computed at index time and stored, and the incremental indexer
// skips unchanged files, so nothing short of a rebuild would fix them — the v18
// rationale in reverse: that bump applied the forced rate, this one retires it.
// v21: `project_alias` stores the shared human label used to group sessions
// whose working directories differ across machines; `project_id` is the
// deterministic alias-group identity, and a rebuild applies the shared alias
// map to every existing row.
// v22: archive copies are now deduped per session by redundancy (a copy is
// dropped only when another holds all of its content; see `dedupeSessions`),
// and the cross-file `usage_keys` ledger is healed by re-analysis instead of
// being left wrong. The new `reanalyze_keys` table holds SESSION KEYS (encoded
// project directory + session id, see `sessionRowKey`) whose surviving rows owe
// a re-analysis even though their file (size, mtime) did not change: a row was
// pruned, or a file shed content, so calls its same-session copies carry were
// freed from the ledger and nobody counts them yet. `planSessions` turns each
// such key into work for the next scan and `index --check` reports it; a key
// leaves the table only once every surviving row with that key was re-analyzed.
// Rows indexed while an unreleased build's duplicate/pruning rules were in
// effect can sit at $0 (or short of calls) with `--check` reporting the index
// fresh: their file size/mtime never change, so no scan revisits them. Only a
// rebuild re-derives them.
// v23: correctness fixes that change stored numbers (analyzer fixes, a failed
// analysis releasing its in-run claims, local-day bucketing through the shared
// helper, bundled prices backing ids the remote table dropped); rows indexed
// under v22 are stale and unchanged files would never revisit them.
// v24: adds `slash_commands_json` (prompt-type slash commands the user typed,
// which the setup audit reads as proof a skill is in use) and re-derives rows
// whose stored numbers changed: only human prompts open a turn, command heads
// no longer hold heredoc bodies / comments / assignments, `first_prompt_tokens`
// skips error stubs and is read before the cross-file claim check, notebook
// edits count as files touched, test detection sees through wrappers, a
// `/rename` title wins, `unknown_events` no longer counts bookkeeping records,
// and an implausible timestamp no longer yields a `day`.
// Also in v24, cost: long-prompt tiers at any published threshold (Haiku 5.5's
// 100K), fast mode, and the nearest known version for a borrowed price. New
// columns `estimated_cost` (the dollars that were estimated, not the whole
// session's) and `pricing_gaps_json` (`PricingGap[]`: which models had no exact
// price), which `pricedBetterNow` reads to re-price a row once they do.
// `reanalyze_done` holds the rows that already did their part for a key still in
// `reanalyze_keys`, while another row of the session cannot be read.
// v25: adds `session_usage` — each session's calls, tokens and cost per local day,
// hour and model — so a dollar counts on the day its API call was made instead of
// the day the session started, and the `cache_rewrites` / `cache_rewrite_cost` /
// `cache_waste` columns: rewrites of an already cached prefix, which the old
// session-wide read:write ratio could not see. Both come out of the per-call
// analysis, so rows written by v24 have neither.
// v25 also adds `project_root` and `root_name`. `claude_dir` stays the directory a
// session was physically read from (prune and retention need that);
// `project_root` is the live root its project belongs to when that differs (this
// computer's own archived copy of a configured root), else NULL, and `root_name`
// is the readable name of an archived root. Rows of this computer's archive are
// re-keyed to the live root's project id, so a project no longer splits in two
// once Claude Code cleans up old live sessions.
// v26: adds `test_streak_edits` (file edits between the runs of the longest failing
// test streak, which tells an edit-test loop from the same tests run again) and
// `test_retries` (the part of `retries` that did so, counted twice until now by the
// retry and test findings). And counters keyed by a name every object inherits, such
// as a tool called "constructor", were stored as text; rows hold real counts now.
// A session Claude Code never titled is named after its first prompt
// (`promptTitle`) in `title`, and a session that records no directory of its own
// (an empty transcript) takes the path and alias of the project it lies in.
// `session_usage.max_prompt` is the prompt side of the row's largest single call,
// which the what-if compares with a model's context window.
export const SCHEMA_VERSION = "26";

/** Set when an index written by another version was emptied; see `needsRebuild`. */
const REPLACED_VERSION_KEY = "replaced_schema_version";

/** Whether the index is empty only because an update emptied it: another
 *  version's rows were dropped and nothing has been indexed since. */
export function needsRebuild(db: Database): boolean {
  return (
    db.query("SELECT 1 FROM meta WHERE key = ?").get(REPLACED_VERSION_KEY) !== null &&
    db.query("SELECT 1 FROM meta WHERE key = 'last_scan_at'").get() === null
  );
}

/** How long a statement waits for another process's write before "database is locked". */
const BUSY_TIMEOUT_MS = 5000;

/** Bumped by every index write; `reindex()` compares it to detect a concurrent one. */
export const GENERATION_KEY = "generation";

export function readGeneration(db: Database): number {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(GENERATION_KEY) as
    | { value: string }
    | undefined;
  return Number(row?.value ?? 0);
}

export function bumpGeneration(db: Database): void {
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    GENERATION_KEY,
    String(readGeneration(db) + 1),
  );
}

export function readSchemaVersion(db: Database): string | undefined {
  const row = db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined;
  return row?.value;
}

const hasCode = (error: unknown, ...codes: string[]): boolean => {
  const code = String((error as { code?: unknown })?.code);
  return codes.some((c) => code === c || code.startsWith(`${c}_`));
};

/**
 * Switch to WAL. Converting a brand-new database needs an exclusive lock, and
 * SQLite does not consult the busy handler for all of that switch, so processes
 * creating the index at the same moment retry here.
 */
function enableWal(db: Database): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (error) {
      if (!hasCode(error, "SQLITE_BUSY") || Date.now() >= deadline) throw error;
      Bun.sleepSync(25);
    }
  }
}

function openAndMigrate(path: string): Database {
  const db = new Database(path, { create: true });
  try {
    // First, before anything that can contend: the default is to fail at once.
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    enableWal(db);
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec(META_SCHEMA);
    if (readSchemaVersion(db) !== SCHEMA_VERSION) {
      // One write transaction, re-reading the version inside it: another
      // process may be migrating at the same time, and must not find (or drop)
      // a half-created schema.
      db.transaction(() => {
        // Check the version before applying SCHEMA: creating a new index against
        // a stale sessions table (missing the indexed column) would fail.
        if (readSchemaVersion(db) !== SCHEMA_VERSION) {
          // The index is a disposable cache: on a schema change, drop and recreate
          // the sessions table (with the current columns) so a rebuild fills it
          // accurately.
          db.exec("DROP TABLE IF EXISTS sessions;");
          db.exec("DROP TABLE IF EXISTS session_usage;");
          db.exec("DROP TABLE IF EXISTS usage_keys;");
          db.exec("DROP TABLE IF EXISTS reanalyze_keys;");
          db.exec("DROP TABLE IF EXISTS reanalyze_done;");
          const replaced = readSchemaVersion(db);
          if (replaced !== undefined) {
            db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
              REPLACED_VERSION_KEY,
              replaced,
            );
          }
          db.query("DELETE FROM meta WHERE key = 'last_scan_at'").run();
          db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(
            SCHEMA_VERSION,
          );
          bumpGeneration(db);
        }
        db.exec(SCHEMA);
      }).immediate();
    } else {
      db.exec(SCHEMA);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** SQLite says the file itself is broken; never true for a lock, disk, or permission error. */
export const isDamaged = (error: unknown): boolean =>
  hasCode(error, "SQLITE_NOTADB", "SQLITE_CORRUPT");

/**
 * Whether SQLite (or its binding) refused the values of one row, as opposed to
 * a lock, a full disk or a damaged file, which concern the whole index.
 */
export const isRowRejection = (error: unknown): boolean =>
  !String((error as { code?: unknown })?.code).startsWith("SQLITE_") ||
  hasCode(error, "SQLITE_CONSTRAINT", "SQLITE_MISMATCH", "SQLITE_TOOBIG", "SQLITE_RANGE");

/** What to print for an error: a damaged index is named, with the way out. */
export function indexErrorMessage(error: unknown, path: string = indexDbPath()): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!isDamaged(error)) return message;
  return (
    `the session index is damaged (${message}): ${path}. Run \`cc-analyzer index --rebuild\` to ` +
    "replace it, or delete the file and run `cc-analyzer index`; no session data is lost."
  );
}

/** SQLITE_CORRUPT and SQLITE_NOTADB, as integrity_check prints them inside a finding. */
const DAMAGE_CODES = [11, 26];

/**
 * Whether SQLite itself confirms the damage. Anything that kept the check from
 * reading the file (a lock, a disk error) throws instead of counting as damage.
 */
function failsIntegrityCheck(db: Database): boolean {
  let findings: string[];
  try {
    findings = db
      .query("PRAGMA integrity_check")
      .values()
      .map((row) => String(row[0]));
  } catch (error) {
    if (isDamaged(error)) return true;
    throw error;
  }
  for (const finding of findings) {
    const code = /error code=(\d+)/.exec(finding)?.[1];
    if (code !== undefined && !DAMAGE_CODES.includes(Number(code) & 0xff)) {
      throw new Error(`The session index could not be checked: ${finding}`);
    }
  }
  return findings.join() !== "ok";
}

/**
 * Set a damaged index aside as `<path>.corrupt` and start an empty one. Runs
 * under a lock and checks again first, so two processes that both hit the
 * damage cannot move each other's fresh index away.
 */
function replaceDamagedIndex(
  path: string,
  warn: (line: string) => void,
  next = "Run `cc-analyzer index` to rebuild it",
): Database {
  const release = tryLock(`${path}.lock`, BUSY_TIMEOUT_MS);
  try {
    let damage: unknown;
    try {
      const db = openAndMigrate(path);
      let damaged = true;
      try {
        damaged = failsIntegrityCheck(db);
      } finally {
        if (damaged) db.close();
      }
      if (!damaged) return db;
      damage = Object.assign(new Error("integrity check failed"), { code: "SQLITE_CORRUPT" });
    } catch (error) {
      if (!isDamaged(error)) throw error;
      damage = error;
    }
    // Someone else is indexing, and may be writing to this very file.
    if (!release) throw damage;
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(path + suffix)) renameSync(path + suffix, `${path}.corrupt${suffix}`);
    }
    warn(
      `warning: the session index was damaged and has been moved to ${path}.corrupt. ` +
        `${next}; no session data is lost.`,
    );
    ensurePrivateFile(path);
    return openAndMigrate(path);
  } finally {
    release?.();
  }
}

/**
 * Replace the open index if it is damaged: most damage sits past the first
 * pages, where opening the file does not meet it. Returns the new, empty index
 * and closes `db`; undefined (and `db` still open) when SQLite finds no damage.
 * For a caller about to index: the note says a new index is being built.
 */
export function replaceIfDamaged(
  db: Database,
  warn: (line: string) => void = (line) => console.error(line),
): Database | undefined {
  const path = db.filename;
  if (path === "" || path === ":memory:" || !failsIntegrityCheck(db)) return undefined;
  db.close();
  return replaceDamagedIndex(path, warn, "Building a new one");
}

/**
 * Open (and migrate) the index database. The index is a disposable cache — it
 * can be deleted and rebuilt from the JSONL files at any time, so a damaged one
 * is replaced. A merely locked one (`SQLITE_BUSY`) never is.
 */
export function openDb(
  path: string = indexDbPath(),
  warn: (line: string) => void = (line) => console.error(line),
): Database {
  ensureStateDir();
  const onDisk = path !== ":memory:" && path !== "";
  // SQLite gives -wal/-shm the mode of the main file, so creating that one
  // private covers all three; the siblings are tightened for older installs.
  if (onDisk) {
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(path + suffix)) ensurePrivateFile(path + suffix);
    }
    ensurePrivateFile(path);
  }
  try {
    return openAndMigrate(path);
  } catch (error) {
    if (!onDisk || !isDamaged(error)) throw error;
    return replaceDamagedIndex(path, warn);
  }
}

/** A JSON column, or `fallback` when it is empty or damaged. */
export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
