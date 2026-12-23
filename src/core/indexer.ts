import type { Database } from "bun:sqlite";
import { basename, dirname } from "node:path";
import type { SessionAnalysis } from "./analyze.ts";
import { analyzeSessionStream } from "./analyze.ts";
import {
  archiveIncompleteLines,
  archiveSessions,
  isArchivedRootDir,
  unavailableArchiveWarning,
  usedArchiveIsMissing,
} from "./archive.ts";
import { type ClaudeRoot, claudeRoots } from "./claude-roots.ts";
import {
  bumpGeneration,
  isRowRejection,
  readGeneration,
  readSchemaVersion,
  SCHEMA_VERSION,
} from "./db.ts";
import { type SessionInfo, sessionRowKey, sessionTree } from "./discover.ts";
import {
  holdsArchiveRows,
  LAST_SCAN_KEY,
  planScan,
  readReanalyzeDone,
  readReanalyzeKeys,
} from "./index-status.ts";
import { streamSessionTree } from "./parser.ts";
import {
  getArchiveDuringIndex,
  getArchivePath,
  prefsProblem,
  recordArchivePathUsed,
} from "./prefs.ts";
import type { PricingTable } from "./pricing.ts";
import { aliasesForProjectPath, projectAliasId } from "./project-aliases.ts";
import { ROW_CLAUDE_DIR } from "./queries.ts";
import { loadIndexPricing } from "./repricing.ts";
import { acquireLock } from "./state-files.ts";
import { isPlausibleMs, localDayOfMs } from "./stats-types.ts";

export interface SessionRow {
  path: string;
  /** The directory the session was read from; what prune and retention go by. */
  claude_dir: string;
  /** The live root its project belongs to, when that is not `claude_dir`. */
  project_root: string | null;
  /** Readable name of `claude_dir` when it is an archived root. */
  root_name: string | null;
  project_id: string;
  project_alias: string | null;
  project_path: string | null;
  session_id: string | null;
  title: string | null;
  start_time: string | null;
  end_time: string | null;
  day: string | null;
  month: string | null;
  duration_ms: number | null;
  turns: number;
  api_calls: number;
  tool_calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_write_5m: number;
  cache_write_1h: number;
  cache_read: number;
  cost_input: number;
  cost_output: number;
  cost_cache_write: number;
  cost_cache_read: number;
  cost_total: number;
  cost_estimated: number;
  /** Dollars priced from a borrowed or incomplete rate. */
  estimated_cost: number;
  web_searches: number;
  web_fetches: number;
  active_ms: number;
  sidechain_calls: number;
  sidechain_cost: number;
  prompt_chars: number;
  retries: number;
  test_retries: number;
  compactions: number;
  /** Calls that paid again for an already cached prefix, and what that cost. */
  cache_rewrites: number;
  cache_rewrite_cost: number;
  /** `cache_rewrite_cost` plus the writes nothing read back. */
  cache_waste: number;
  first_prompt_tokens: number | null;
  parse_lines: number;
  parse_errors: number;
  unknown_events: number;
  test_fail_streak: number;
  test_streak_edits: number;
  redundant_reads: number;
  correction_turns: number;
  interruption_turns: number;
  reread_files_json: string;
  models_json: string;
  pricing_gaps_json: string;
  tools_json: string;
  tool_errors_json: string;
  skills_json: string;
  skill_errors_json: string;
  skill_turn_costs_json: string;
  slash_commands_json: string;
  subagents_json: string;
  turn_depths_json: string;
  permission_modes_json: string;
  stop_reasons_json: string;
  files_json: string;
  branches_json: string;
  versions_json: string;
  commands_json: string;
  command_errors_json: string;
  retries_json: string;
  compactions_json: string;
  size_bytes: number;
  mtime_ms: number;
  indexed_at: number;
}

/** One `session_usage` row: a session's usage in one local hour, by model. */
export interface SessionUsageRow {
  day: string;
  hour: number;
  model: string;
  api_calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_write_5m: number;
  cache_write_1h: number;
  cache_read: number;
  cost_input: number;
  cost_output: number;
  cost_cache_write: number;
  cost_cache_read: number;
  cost_total: number;
  sidechain_calls: number;
  sidechain_cost: number;
  cache_waste: number;
  /** Of the largest single call: a maximum, so it does not add up to anything. */
  max_prompt: number;
}

/**
 * Local-time YYYY-MM-DD for an ISO timestamp. `day`/`month` must agree with
 * the activity heatmap, which buckets by `strftime(..., 'localtime')`.
 */
function localDay(iso: string): string | null {
  const ms = new Date(iso).getTime();
  if (!isPlausibleMs(ms)) return null;
  return localDayOfMs(ms);
}

/** Flatten a session analysis + file metadata into a database row. */
export function toSessionRow(
  analysis: SessionAnalysis,
  info: SessionInfo,
  now: number,
  aliases: ReadonlyMap<string, string> = new Map(),
  /** The root `info` was found under; only an archive root says more than its path. */
  root?: ClaudeRoot,
): SessionRow {
  const t = analysis.totals.tokens;
  const c = analysis.totals.cost;
  const alias = aliasesForProjectPath(analysis.projectPath, aliases) ?? null;
  const day = analysis.startTime ? localDay(analysis.startTime) : null;
  return {
    path: info.path,
    claude_dir: info.root,
    project_root: root?.projectRoot ?? null,
    root_name: root?.name ?? null,
    project_id: alias ? projectAliasId(alias) : info.projectId,
    project_alias: alias,
    project_path: analysis.projectPath ?? null,
    session_id: analysis.sessionId ?? info.id,
    title: analysis.title ?? null,
    start_time: analysis.startTime ?? null,
    end_time: analysis.endTime ?? null,
    day,
    month: day ? day.slice(0, 7) : null,
    duration_ms: analysis.durationMs ?? null,
    turns: analysis.totals.turns,
    api_calls: analysis.totals.apiCalls,
    tool_calls: analysis.totals.toolCalls,
    input_tokens: t.inputTokens,
    output_tokens: t.outputTokens,
    cache_write_5m: t.cacheWrite5mTokens,
    cache_write_1h: t.cacheWrite1hTokens,
    cache_read: t.cacheReadTokens,
    cost_input: c.input,
    cost_output: c.output,
    cost_cache_write: c.cacheWrite,
    cost_cache_read: c.cacheRead,
    cost_total: c.total,
    cost_estimated: c.estimated ? 1 : 0,
    estimated_cost: analysis.pricingGaps.reduce((sum, g) => sum + g.cost, 0),
    web_searches: analysis.totals.webSearches,
    web_fetches: analysis.totals.webFetches,
    active_ms: analysis.totals.activeMs,
    sidechain_calls: analysis.totals.sidechainApiCalls,
    sidechain_cost: analysis.totals.sidechainCost,
    prompt_chars: analysis.promptChars,
    retries: analysis.retries,
    test_retries: analysis.testRetries,
    // Own main-chain compactions only — the countable rollup signal.
    compactions: analysis.compactions.filter((c) => !c.isSidechain && !c.inherited).length,
    cache_rewrites: analysis.cacheWaste.rewrites,
    cache_rewrite_cost: analysis.cacheWaste.rewriteCost,
    cache_waste: analysis.cacheWaste.rewriteCost + analysis.cacheWaste.unreadCost,
    // Null (not 0) when the session made no main-chain API call — there is no
    // baseline to report, and 0 would drag every percentile down.
    first_prompt_tokens: analysis.firstPromptTokens ?? null,
    // Coverage is always known on this path (the streaming parser returns it),
    // and a session with no lines genuinely has zero — 0, not NULL.
    parse_lines: analysis.parseCoverage?.lines ?? 0,
    parse_errors: analysis.parseCoverage?.parseErrors ?? 0,
    unknown_events: analysis.parseCoverage?.unknownEvents ?? 0,
    test_fail_streak: analysis.testFailStreak,
    test_streak_edits: analysis.testStreakEdits,
    redundant_reads: analysis.redundantReads,
    correction_turns: analysis.correctionTurns,
    interruption_turns: analysis.interruptionTurns,
    reread_files_json: JSON.stringify(analysis.rereadFiles),
    models_json: JSON.stringify(analysis.models),
    pricing_gaps_json: JSON.stringify(analysis.pricingGaps),
    tools_json: JSON.stringify(analysis.tools),
    tool_errors_json: JSON.stringify(analysis.toolErrors),
    skills_json: JSON.stringify(analysis.skills),
    skill_errors_json: JSON.stringify(analysis.skillErrors),
    skill_turn_costs_json: JSON.stringify(analysis.skillTurnCosts),
    slash_commands_json: JSON.stringify(analysis.slashCommands),
    subagents_json: JSON.stringify(analysis.subagents),
    turn_depths_json: JSON.stringify(analysis.turnDepths),
    permission_modes_json: JSON.stringify(analysis.permissionModes),
    stop_reasons_json: JSON.stringify(analysis.stopReasons),
    files_json: JSON.stringify(analysis.filesTouched),
    branches_json: JSON.stringify(analysis.gitBranches),
    versions_json: JSON.stringify(analysis.versions),
    commands_json: JSON.stringify(analysis.commandHeads),
    command_errors_json: JSON.stringify(analysis.commandHeadErrors),
    retries_json: JSON.stringify(analysis.retriesByTool),
    compactions_json: JSON.stringify(analysis.compactions),
    size_bytes: info.sizeBytes,
    mtime_ms: info.mtimeMs,
    indexed_at: now,
  };
}

/**
 * A session's usage split by the local day and hour of each call: what every
 * spend series and the digest read, so their days sum to the row's own totals.
 *
 * A session with no usable timestamp at all is dated by its file, the same
 * fallback "last activity" uses, so its money still lands on some day. And the
 * day a session started is always present, with zeros if its first call came
 * after midnight: the session was active then.
 */
export function toUsageRows(
  analysis: SessionAnalysis,
  info: SessionInfo,
  now: number,
): SessionUsageRow[] {
  const fallbackMs = isPlausibleMs(info.mtimeMs) ? info.mtimeMs : now;
  const rows = analysis.usageByHour.map(
    (u): SessionUsageRow => ({
      day: u.day ?? localDayOfMs(fallbackMs),
      hour: u.day === null ? new Date(fallbackMs).getHours() : u.hour,
      model: u.model,
      api_calls: u.apiCalls,
      input_tokens: u.tokens.inputTokens,
      output_tokens: u.tokens.outputTokens,
      cache_write_5m: u.tokens.cacheWrite5mTokens,
      cache_write_1h: u.tokens.cacheWrite1hTokens,
      cache_read: u.tokens.cacheReadTokens,
      cost_input: u.cost.input,
      cost_output: u.cost.output,
      cost_cache_write: u.cost.cacheWrite,
      cost_cache_read: u.cost.cacheRead,
      cost_total: u.cost.total,
      sidechain_calls: u.sidechainApiCalls,
      sidechain_cost: u.sidechainCost,
      cache_waste: u.cacheWaste,
      max_prompt: u.maxPrompt,
    }),
  );
  const start = analysis.startTime ? new Date(analysis.startTime) : undefined;
  const startDay = start && localDayOfMs(start.getTime());
  if (start && startDay && !rows.some((r) => r.day === startDay)) {
    rows.push({
      day: startDay,
      hour: start.getHours(),
      model: "",
      api_calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_write_5m: 0,
      cache_write_1h: 0,
      cache_read: 0,
      cost_input: 0,
      cost_output: 0,
      cost_cache_write: 0,
      cost_cache_read: 0,
      cost_total: 0,
      sidechain_calls: 0,
      sidechain_cost: 0,
      cache_waste: 0,
      max_prompt: 0,
    });
  }
  return rows;
}

const COLUMNS: (keyof SessionRow)[] = [
  "path",
  "claude_dir",
  "project_root",
  "root_name",
  "project_id",
  "project_alias",
  "project_path",
  "session_id",
  "title",
  "start_time",
  "end_time",
  "day",
  "month",
  "duration_ms",
  "turns",
  "api_calls",
  "tool_calls",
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
  "cost_estimated",
  "estimated_cost",
  "web_searches",
  "web_fetches",
  "active_ms",
  "sidechain_calls",
  "sidechain_cost",
  "prompt_chars",
  "retries",
  "test_retries",
  "compactions",
  "cache_rewrites",
  "cache_rewrite_cost",
  "cache_waste",
  "first_prompt_tokens",
  "parse_lines",
  "parse_errors",
  "unknown_events",
  "test_fail_streak",
  "test_streak_edits",
  "redundant_reads",
  "correction_turns",
  "interruption_turns",
  "reread_files_json",
  "models_json",
  "pricing_gaps_json",
  "tools_json",
  "tool_errors_json",
  "skills_json",
  "skill_errors_json",
  "skill_turn_costs_json",
  "slash_commands_json",
  "subagents_json",
  "turn_depths_json",
  "permission_modes_json",
  "stop_reasons_json",
  "files_json",
  "branches_json",
  "versions_json",
  "commands_json",
  "command_errors_json",
  "retries_json",
  "compactions_json",
  "size_bytes",
  "mtime_ms",
  "indexed_at",
];

function upsertStatement(db: Database) {
  const cols = COLUMNS.join(", ");
  const placeholders = COLUMNS.map(() => "?").join(", ");
  return db.query(`INSERT OR REPLACE INTO sessions (${cols}) VALUES (${placeholders})`);
}

const USAGE_COLUMNS: (keyof SessionUsageRow)[] = [
  "day",
  "hour",
  "model",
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
  "max_prompt",
];

function insertUsageStatement(db: Database) {
  const placeholders = USAGE_COLUMNS.map(() => "?").join(", ");
  return db.query(
    `INSERT INTO session_usage (path, ${USAGE_COLUMNS.join(", ")}) VALUES (?, ${placeholders})`,
  );
}

function rowValues(row: SessionRow): (string | number | null)[] {
  return COLUMNS.map((c) => row[c]);
}

/** Run an async mapper over items with a bounded concurrency. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) break;
      results[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface ReindexResult {
  total: number;
  indexed: number;
  skipped: number;
  deleted: number;
  /** Rows that stay in the index although this run could not look at their files
   * (an unavailable archive, an unreadable directory). Absent when there are none. */
  kept?: number;
  /** Sessions archive-during-index copied and committed. Absent when nothing changed. */
  archived?: number;
  /**
   * Rows whose project or root name changed though their file did not (this
   * computer's archive identity or the configured roots did): re-stamped, not
   * re-read, and not counted in `skipped`.
   */
  regrouped: number;
  /**
   * Why archive-during-index did not copy sessions this run (an unresolved
   * archive identity, a failed commit); absent when it ran or was not
   * requested. Indexing is unaffected: it only reads the archive.
   */
  archiveSkipped?: string;
  /** What an archive step that did run left out (see `archiveIncompleteLines`). */
  archiveIncomplete?: string[];
  /** The archive repository, when it could not be read and its rows were kept as they were. */
  archiveUnavailable?: string;
  /** With `archiveUnavailable`: whether there were any such rows to keep. */
  archiveRowsKept?: boolean;
  /** Sessions removed although an archive held the only copy: it is no longer
   * configured, or no longer holds them. Absent when there were none. */
  archivedSessionsDropped?: number;
  /** Sessions that could not be analyzed or stored; each keeps its previous row, if it had one. */
  failed: { path: string; message: string }[];
  /** Session files and directories that could not be looked at; their rows were kept. */
  unreadable: string[];
}

export interface ReindexOptions {
  /** Ignore existing state and re-parse everything. */
  rebuild?: boolean;
  concurrency?: number;
  pricing?: PricingTable;
  /** Progress callback: (done, toDo). */
  onProgress?: (done: number, total: number) => void;
  /** Claude roots to scan. Defaults to the configured ones; injectable for tests. */
  roots?: ClaudeRoot[];
  /** Archive current source sessions before indexing when enabled. */
  archive?: boolean;
  /** Called once when another process is indexing or archiving and this one has to wait. */
  onWait?: () => void;
  /** How long to wait for another indexing process before proceeding anyway. */
  lockWaitMs?: number;
}

const INDEX_LOCK_WAIT_MS = 10 * 60 * 1000;

/** How often a scan is redone because another process changed the index under it. */
const MAX_ATTEMPTS = 5;

/** Raised inside the write transaction when the index changed since the scan was planned. */
class IndexChangedError extends Error {}

/** Files whose row the index refused, with the reason. */
type RejectedFiles = Map<string, string>;

/**
 * Raised inside the write transaction when a file whose row was refused had
 * claimed calls that other files were then denied: they must be analyzed again
 * without it, or nobody would count those calls.
 */
class RowsRejectedError extends Error {
  constructor(readonly rejected: RejectedFiles) {
    super("Some sessions could not be stored in the index.");
  }
}

/**
 * Incrementally (re)build the session index. Files whose size and mtime are
 * unchanged since the last index are skipped; deleted files are pruned.
 *
 * Two processes must never both write from a plan made before the other's
 * write: the second would replace usage claims it never saw, and calls would
 * be counted twice for good. The guarantee is the generation check inside the
 * write transaction (`scanOnce`); the lock only spares the loser a wasted
 * analysis, so a holder that is suspended or stuck delays another run by
 * `lockWaitMs`, never blocks it. Read commands take no lock.
 */
export async function reindex(db: Database, opts: ReindexOptions = {}): Promise<ReindexResult> {
  const problem = opts.roots ? undefined : prefsProblem();
  if (problem !== undefined) {
    throw new Error(
      `Refusing to index: the settings in prefs.json cannot be used (${problem}), so the ` +
        "configured Claude directories and archive are unknown and their sessions would be " +
        "dropped from the index. Fix the file, or start over with `cc-analyzer claude-dir reset`.",
    );
  }
  const pricing = opts.pricing ?? (await loadIndexPricing(db)).table;
  // Resolve the configured roots once and pass them down: resolution reads the
  // filesystem, and the discovery helpers would otherwise repeat it per project.
  const sourceRoots = opts.roots ?? claudeRoots();
  const onDisk = db.filename !== "" && db.filename !== ":memory:";
  const release = onDisk
    ? await acquireLock(`${db.filename}.lock`, opts.lockWaitMs ?? INDEX_LOCK_WAIT_MS, opts.onWait)
    : undefined;
  try {
    const archived =
      (opts.archive ?? getArchiveDuringIndex())
        ? await archiveBeforeScan(db, sourceRoots, opts)
        : {};
    let attempt = 1;
    const rejected: RejectedFiles = new Map();
    for (;;) {
      try {
        return { ...(await scanOnce(db, sourceRoots, pricing, opts, rejected)), ...archived };
      } catch (error) {
        // Ends: every such pass adds a file, and a rejected one is not tried again.
        if (error instanceof RowsRejectedError) {
          for (const [path, why] of error.rejected) rejected.set(path, why);
        } else if (!(error instanceof IndexChangedError) || attempt++ === MAX_ATTEMPTS) throw error;
      }
    }
  } finally {
    release?.();
  }
}

/** Archive-during-index. Indexing only reads the archive, so no failure here stops it. */
async function archiveBeforeScan(
  db: Database,
  sourceRoots: ClaudeRoot[],
  opts: ReindexOptions,
): Promise<Pick<ReindexResult, "archiveSkipped" | "archiveIncomplete" | "archived">> {
  try {
    // `archiveSessions` refuses this too; here it is worded as one skipped step,
    // with what happens to the rows.
    const repo = getArchivePath();
    if (repo && (await usedArchiveIsMissing(repo))) {
      const why = unavailableArchiveWarning(repo, holdsArchiveRows(db, repo));
      return { archiveSkipped: `sessions were not archived: ${why}` };
    }
    const result = await archiveSessions(sourceRoots, { onWait: opts.onWait });
    const lines = archiveIncompleteLines(result);
    return {
      ...(lines.length > 0 ? { archiveIncomplete: lines } : {}),
      ...(result.committed && result.copied > 0 ? { archived: result.copied } : {}),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { archiveSkipped: `sessions were not archived. ${reason}` };
  }
}

/**
 * Remember that the archive was read from here, so it is not replaced by a new
 * one while it is missing, on a computer that never wrote to it as well.
 */
function recordArchiveRead(roots: ClaudeRoot[]): void {
  const repo = getArchivePath();
  if (!repo || !roots.some((root) => root.source === "archive")) return;
  try {
    recordArchivePathUsed(repo);
  } catch {
    // Unwritable settings must not stop an index run.
  }
}

/**
 * A session that records no working directory (an empty transcript) belongs to
 * the project whose directory it lies in, so it takes that project's path and,
 * with it, the alias: otherwise it stays behind as a second project when the
 * path is given one. From then on the stored path makes it follow alias changes
 * like any other row (`aliasNeedsReindex`).
 */
function settlePathlessRows(db: Database, now: number): void {
  type Row = {
    path: string;
    dir: string;
    project_path: string | null;
    project_alias: string | null;
    project_id: string;
  };
  const pathless = "SELECT 1 FROM sessions WHERE project_path IS NULL LIMIT 1";
  if (db.query(pathless).get() === null) return;
  const rows = db
    .query(
      `SELECT path, ${ROW_CLAUDE_DIR} AS dir, project_path, project_alias, project_id
      FROM sessions ORDER BY path`,
    )
    .all() as Row[];
  // One project directory is one project whichever root's copy it was read from.
  const directoryOf = (row: Row) => `${row.dir}\0${basename(dirname(row.path))}`;
  const owners = new Map<string, Map<string, { row: Row; count: number }>>();
  for (const row of rows) {
    if (row.project_path === null) continue;
    const key = directoryOf(row);
    const paths = owners.get(key) ?? new Map();
    owners.set(key, paths);
    const seen = paths.get(row.project_path);
    if (seen) seen.count++;
    else paths.set(row.project_path, { row, count: 1 });
  }
  const adopt = db.query(
    `UPDATE sessions SET project_path = ?, project_alias = ?, project_id = ?, indexed_at = ?
    WHERE path = ?`,
  );
  for (const row of rows) {
    if (row.project_path !== null) continue;
    // The directory's usual path, should its sessions disagree.
    const [owner] = [...(owners.get(directoryOf(row))?.values() ?? [])].sort(
      (a, b) => b.count - a.count,
    );
    if (!owner) continue;
    const { project_path, project_alias, project_id } = owner.row;
    adopt.run(
      project_path,
      project_alias,
      project_alias ? project_id : row.project_id,
      now,
      row.path,
    );
  }
}

/**
 * One plan → analyze → write pass. Throws `IndexChangedError` or
 * `RowsRejectedError` when it must be redone.
 */
async function scanOnce(
  db: Database,
  sourceRoots: ClaudeRoot[],
  pricing: PricingTable,
  opts: ReindexOptions,
  /** Files an earlier pass of this run could not store: failed from the start. */
  rejectedBefore: ReadonlyMap<string, string>,
): Promise<ReindexResult> {
  const concurrency = opts.concurrency ?? 16;
  const now = Date.now();
  // Read before anything the plan depends on; compared again when writing.
  const generation = readGeneration(db);

  // One plan shared with `inspectIndexStatus`: the deduped files, the rows this
  // run deletes (`pruned` — their usage claims must not block this run's
  // analyses, or a session taking over from a pruned copy indexes at $0), and
  // the survivors that must be re-analyzed because a pruned row shares their key.
  const { archiveUnavailable, existing, aliases, plan, isStale, regroup, roots } = await planScan(
    db,
    sourceRoots,
    pricing,
  );
  const rootOf = new Map(roots.map((r) => [r.path, r]));
  recordArchiveRead(roots);
  const { sessions: files, pruned, unreadable } = plan;
  const currentPaths = new Set(files.map((f) => f.path));

  // On rebuild, ignore existing state for skipping — but still prune below.
  const toIngest = opts.rebuild ? [...files] : files.filter(isStale);
  // Oldest first: when a continuation file and its parent land in the same
  // scan, the parent (older mtime) claims the shared calls, so the copied
  // spend attributes to the session that actually ran it. Attribution — not
  // correctness — depends on this order; totals count each call once either way.
  toIngest.sort((a, b) => a.mtimeMs - b.mtimeMs);

  // Cross-file usage de-dup: a continuation/copied session file repeats its
  // parent's assistant entries (same message ids), which used to double-count
  // their cost in every portfolio rollup. Each de-duplicated call's identity is
  // claimed by the first file to count it — prior runs' claims live in
  // `usage_keys`, this run's in `runClaims` (checked synchronously, so files
  // analyzed concurrently can't both count one call). A file re-analyzed after
  // changing may re-claim its own keys. `runClaims` holds only this run's keys:
  // small on incremental scans, the whole portfolio once on a full rebuild.
  const runClaims = new Map<string, string>();
  /** Files that denied another file a call by claiming it earlier in this run. */
  const blockers = new Set<string>();
  const priorClaim = db.query("SELECT path FROM usage_keys WHERE key = ?");
  // On a rebuild the ledger is NOT wiped up front (an interrupted run would
  // leave rows with an empty ledger and double count later). Instead the claims
  // of rows this run will not re-analyze are held in memory and consulted in
  // place of the ledger; the DELETE + re-insert happens inside `writeAll`'s
  // transaction. Rows a rebuild does re-analyze re-derive from scratch.
  // Retained rows (a root unreadable right now) keep counting their calls, so
  // their claims keep blocking the other copies, as on an incremental run. The
  // re-analysis debt is not wiped either: the settling step below clears a key
  // once every row with it was re-analyzed, so only keys a row could not pay
  // stay owed.
  let keptClaims: Map<string, string> | undefined;
  const retainedRows = new Set<string>();
  if (opts.rebuild) {
    for (const path of existing.keys()) {
      if (!pruned.has(path) && !currentPaths.has(path)) retainedRows.add(path);
    }
    keptClaims = new Map();
    for (const c of db.query("SELECT key, path FROM usage_keys").all() as {
      key: string;
      path: string;
    }[]) {
      if (retainedRows.has(c.path)) keptClaims.set(c.key, c.path);
    }
  }
  const claimFor =
    (path: string) =>
    (key: string): boolean => {
      const mine = runClaims.get(key);
      if (mine !== undefined) {
        if (mine !== path) blockers.add(mine);
        return mine === path;
      }
      const prior = keptClaims
        ? ((p) => (p === undefined ? undefined : { path: p }))(keptClaims.get(key))
        : (priorClaim.get(key) as { path: string } | undefined);
      // A prior claim held by a different file blocks, unless that file's row
      // is being deleted this run. The holder keeps the claim even when it is
      // itself being re-analyzed: its re-analysis may FAIL (unreadable file),
      // in which case its old row keeps counting the call, and handing the call
      // to a second row would count it twice. A call the holder later sheds is
      // healed by re-analysis on the next run instead (`reanalyze_keys`).
      if (prior && prior.path !== path && !pruned.has(prior.path)) return false;
      runClaims.set(key, path);
      return true;
    };

  let done = 0;
  const failed: ReindexResult["failed"] = [];
  const rows = await mapPool(toIngest, concurrency, async (info) => {
    try {
      const refused = rejectedBefore.get(info.path);
      if (refused !== undefined) throw new Error(refused);
      // Stream events and skip the per-turn timeline: the index stores only
      // aggregates, so a huge session never materializes as a full array.
      // The whole session tree, not just the parent file: Claude Code writes
      // subagent work to <sessionId>/subagents/, and those calls belong to this
      // row. Aggregate mode never builds bursts, so `agentMeta` is not needed
      // here — only the events are.
      const analysis = await analyzeSessionStream(streamSessionTree(sessionTree(info)), pricing, {
        detail: false,
        claimUsage: claimFor(info.path),
      });
      return {
        ...toSessionRow(analysis, info, now, aliases.byPath, rootOf.get(info.root)),
        usage: toUsageRows(analysis, info, now),
      };
    } catch (error) {
      failed.push({
        path: info.path,
        message: error instanceof Error ? error.message : String(error),
      });
      // A failed analysis keeps its old row and takes no claims: release any
      // it took before throwing so they do not block sibling copies.
      for (const [key, owner] of runClaims) if (owner === info.path) runClaims.delete(key);
      return null;
    } finally {
      done++;
      opts.onProgress?.(done, toIngest.length);
    }
  });

  // A stale alias sends the affected files (rows whose recorded project_alias
  // disagrees with the current map) through this same analysis/upsert path. A
  // changed root identity needs nothing from the file: `regroup` re-stamps those.
  const upsert = upsertStatement(db);
  const deleteStmt = db.query("DELETE FROM sessions WHERE path = ?");
  const insertUsage = insertUsageStatement(db);
  const deleteUsage = db.query("DELETE FROM session_usage WHERE path = ?");
  const deleteKeysStmt = db.query("DELETE FROM usage_keys WHERE path = ?");
  const insertKeyStmt = db.query("INSERT OR REPLACE INTO usage_keys (key, path) VALUES (?, ?)");

  const oldKeysStmt = db.query("SELECT key FROM usage_keys WHERE path = ?");
  const debtDelete = db.query("DELETE FROM reanalyze_keys WHERE key = ?");
  const debtInsert = db.query("INSERT OR REPLACE INTO reanalyze_keys (key) VALUES (?)");
  const doneDelete = db.query("DELETE FROM reanalyze_done WHERE path = ?");
  const doneInsert = db.query("INSERT OR REPLACE INTO reanalyze_done (path) VALUES (?)");
  // `indexed_at` moves too: `serve` notices an index change by it.
  const regroupStmt = db.query(
    "UPDATE sessions SET project_id = ?, project_root = ?, root_name = ?, indexed_at = ? WHERE path = ?",
  );

  let deleted = 0;
  let regrouped = 0;
  let archivedDropped = 0;
  // Nested, so a savepoint: a row the database refuses is undone completely
  // (the previous row, its usage and its claims stand) and stops no other file.
  const writeRow = db.transaction(
    (row: SessionRow & { usage: SessionUsageRow[] }, claims: Iterable<string>) => {
      upsert.run(...rowValues(row));
      deleteUsage.run(row.path);
      for (const u of row.usage) insertUsage.run(row.path, ...USAGE_COLUMNS.map((c) => u[c]));
      // Its stored claims are replaced wholesale by this run's.
      deleteKeysStmt.run(row.path);
      for (const key of claims) insertKeyStmt.run(key, row.path);
    },
  );
  const writeAll = db.transaction(() => {
    if (readSchemaVersion(db) !== SCHEMA_VERSION) {
      throw new Error(
        "The index was changed by another version of cc-analyzer while this one was indexing.",
      );
    }
    if (readGeneration(db) !== generation) {
      throw new IndexChangedError(
        "Another cc-analyzer process keeps changing the index; run `cc-analyzer index` again later.",
      );
    }
    bumpGeneration(db);
    if (keptClaims) {
      db.query("DELETE FROM usage_keys").run();
      for (const [key, path] of keptClaims) insertKeyStmt.run(key, path);
    }
    // A file that failed keeps its old row AND its old claims.
    const okPaths = new Set<string>();
    // Rows (after this run) per session key, to decide who owes re-analysis.
    const members = new Map<string, Set<string>>();
    const addMember = (path: string) => {
      const key = sessionRowKey(path);
      const set = members.get(key);
      if (set) set.add(path);
      else members.set(key, new Set([path]));
    };
    for (const path of existing.keys()) if (!pruned.has(path)) addMember(path);
    for (const row of rows) if (row) addMember(row.path);

    // This run's claims grouped by the file that took them, built once: a
    // per-row scan of `runClaims` is quadratic when many sessions keep both
    // copies (every sibling row would walk the whole portfolio's claims).
    const claimedBy = new Map<string, Set<string>>();
    for (const [key, path] of runClaims) {
      const set = claimedBy.get(path);
      if (set) set.add(key);
      else claimedBy.set(path, new Set([key]));
    }
    const rejected: RejectedFiles = new Map();

    const released = new Set<string>(); // session keys whose copies must be re-analyzed
    for (const [i, row] of rows.entries()) {
      if (!row) continue;
      const claims = claimedBy.get(row.path) ?? new Set<string>();
      // A rebuild cleared the ledger first, so there are no old claims to
      // compare against.
      const sibling = !opts.rebuild && (members.get(sessionRowKey(row.path))?.size ?? 0) > 1;
      // Claims this row held before and no longer claims. Only matters when
      // another row of the same session exists, so single-copy sessions (the
      // overwhelming majority) skip the key comparison entirely.
      if (sibling) {
        for (const { key } of oldKeysStmt.all(row.path) as { key: string }[]) {
          if (claims.has(key)) continue;
          // No other file can have taken it this run: the row's own prior claim
          // blocked every other file from it.
          released.add(sessionRowKey(row.path));
          break;
        }
      }
      try {
        writeRow(row, claims);
        okPaths.add(row.path);
      } catch (error) {
        if (!isRowRejection(error)) throw error;
        // From here on it is a failed file like any other.
        const message = error instanceof Error ? error.message : String(error);
        rejected.set(row.path, message);
        failed.push({ path: row.path, message });
        rows[i] = null;
        if (!existing.has(row.path)) members.get(sessionRowKey(row.path))?.delete(row.path);
      }
    }
    if ([...rejected.keys()].some((path) => blockers.has(path))) {
      throw new RowsRejectedError(rejected);
    }
    // Rows analyzed above were written with their current identity already.
    for (const [path, id] of regroup) {
      if (okPaths.has(path)) continue;
      regroupStmt.run(id.project_id, id.project_root, id.root_name, now, path);
      regrouped++;
    }
    const prunedKeys = new Set<string>();
    const droppedKeys = new Set<string>();
    for (const path of pruned) {
      // The deleted file's claims are freed here. Survivors of the same session
      // were re-analyzed this run with those claims available (`pruned` bypasses
      // the ledger); any that were not (a failed analysis, an unreadable
      // retained root) are recorded as debt below.
      deleteStmt.run(path);
      deleteUsage.run(path);
      deleteKeysStmt.run(path);
      doneDelete.run(path);
      const key = sessionRowKey(path);
      prunedKeys.add(key);
      const dir = existing.get(path)?.claude_dir ?? "";
      if (isArchivedRootDir(dir) && !members.get(key)?.size) droppedKeys.add(key);
      deleted++;
    }
    archivedDropped = droppedKeys.size;
    settlePathlessRows(db, now);
    // Maintain the re-analysis debt (`reanalyze_keys`, session keys). A key is
    // OWED when (a) a pruned row shared it and some surviving row of the
    // session was not successfully re-analyzed this run, or (b) a re-analyzed
    // file released claims no analyzed file took, while another row of the
    // session exists: that row's unchanged (size, mtime) means no scan would
    // ever revisit it, or (c) a file failed. A failed file held or took claims
    // its siblings were refused, and on a rebuild its old row keeps counting
    // with no claims behind it, so any other copy would count its calls again.
    // (b) and (c) may have refused calls to every row of the session this run,
    // so all of them owe again. The failed file owes until it reads again.
    const owesAll = new Set(released);
    toIngest.forEach((f, i) => {
      if (rows[i]) return;
      const key = sessionRowKey(f.path);
      const others = [...(members.get(key) ?? [])].some((p) => p !== f.path);
      if ((opts.rebuild && existing.has(f.path)) || others) owesAll.add(key);
    });
    // Otherwise each row pays its own share: one re-analyzed this run is done
    // (`reanalyze_done`) and is not planned again while the debt waits for a row
    // out of reach (an unmounted root, an absent archive). The key is SETTLED
    // once every row with it is done, or none remain.
    const paidBefore = readReanalyzeDone(db);
    const owed = new Set([...readReanalyzeKeys(db), ...prunedKeys, ...owesAll]);
    // A rebuild does not compare old claims with new ones, so a row it could
    // not reach may be due calls that its re-analyzed siblings shed.
    for (const path of retainedRows) {
      const key = sessionRowKey(path);
      paidBefore.delete(path);
      if ((members.get(key)?.size ?? 0) > 1) owed.add(key);
    }
    for (const key of owed) {
      const rest = [...(members.get(key) ?? [])];
      const paid = (p: string) => !owesAll.has(key) && (okPaths.has(p) || paidBefore.has(p));
      const settled = rest.every(paid);
      if (settled) debtDelete.run(key);
      else debtInsert.run(key);
      for (const p of rest) {
        if (!settled && paid(p)) doneInsert.run(p);
        else doneDelete.run(p);
      }
    }
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
      LAST_SCAN_KEY,
      String(Date.now()),
    );
  });
  // The write lock is taken up front, so nothing can commit between the
  // generation check and our own writes.
  writeAll.immediate();

  const indexed = rows.filter((r) => r !== null).length;
  const ingested = new Set(toIngest.map((f) => f.path));
  const kept = [...existing.keys()].filter((p) => !pruned.has(p) && !currentPaths.has(p)).length;
  return {
    total: files.length,
    indexed,
    skipped: files.filter((f) => !ingested.has(f.path) && !regroup.has(f.path)).length,
    deleted,
    ...(kept > 0 ? { kept } : {}),
    regrouped,
    failed,
    unreadable,
    ...(archivedDropped > 0 ? { archivedSessionsDropped: archivedDropped } : {}),
    ...(archiveUnavailable
      ? { archiveUnavailable, archiveRowsKept: holdsArchiveRows(db, archiveUnavailable) }
      : {}),
  };
}
