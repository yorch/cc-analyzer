import type { Database } from "bun:sqlite";
import { sep } from "node:path";
import { archiveMachinesDir, listArchiveRoots, unavailableArchive } from "./archive.ts";
import { type ClaudeRoot, claudeRoots } from "./claude-roots.ts";
import { planSessions, retainsMissingRows, scanRoots } from "./discover.ts";
import type { IndexStatus } from "./index-status-types.ts";
import type { PricingTable } from "./pricing.ts";
import { aliasNeedsReindex, indexedAliases, readProjectAliases } from "./project-aliases.ts";
import { pathsPricedBetterNow } from "./repricing.ts";

export const LAST_SCAN_KEY = "last_scan_at";

export function lastIndexScanAt(db: Database): number | null {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(LAST_SCAN_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  const value = Number(row.value);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Session keys whose surviving rows owe a re-analysis (see `reanalyze_keys` in
 * db.ts). Read by both `reindex` and `inspectIndexStatus` so `--check` reports
 * exactly the work the next `index` does.
 */
export function readReanalyzeKeys(db: Database): Set<string> {
  const rows = db.query("SELECT key FROM reanalyze_keys").all() as { key: string }[];
  return new Set(rows.map((r) => r.key));
}

/**
 * Rows that already did their part of a debt still owed by another row of the
 * session (one that is out of reach right now), so no scan repeats them.
 */
export function readReanalyzeDone(db: Database): Set<string> {
  const rows = db.query("SELECT path FROM reanalyze_done").all() as { path: string }[];
  return new Set(rows.map((r) => r.path));
}

/** Whether any indexed row or alias came from the archive repository `repo`. */
export function holdsArchiveRows(db: Database, repo: string): boolean {
  const dir = archiveMachinesDir(repo) + sep;
  return (
    db
      .query(
        `SELECT 1 FROM sessions
         WHERE project_alias IS NOT NULL OR substr(path, 1, length(?1)) = ?1 LIMIT 1`,
      )
      .get(dir) !== null
  );
}

/** The columns of an indexed row that decide whether a scan has work to do for it. */
export interface PlannedRow {
  path: string;
  mtime_ms: number;
  size_bytes: number;
  claude_dir: string;
  project_path: string | null;
  project_alias: string | null;
}

/**
 * Everything a scan plans from, read the same way by `reindex` and
 * `inspectIndexStatus` so `--check` cannot disagree with `index`: the roots
 * (archive included), the indexed rows, the alias map, the deduped plan, and
 * the rows today's prices would improve.
 */
export async function planScan(
  db: Database,
  sourceRoots: ClaudeRoot[],
  /** The table the run prices with; loaded only when some row could use it. */
  pricing?: PricingTable,
) {
  // While the archive is away its rows and aliases stay as indexed.
  const archiveUnavailable = await unavailableArchive();
  const roots = [...sourceRoots, ...(archiveUnavailable ? [] : await listArchiveRoots())];
  // A configured-but-unreadable root (unmounted volume, a synced folder
  // mid-setup) must not have its rows pruned — only a root the user actually
  // de-configured should lose its data.
  const retained = retainsMissingRows(
    await scanRoots(roots),
    archiveUnavailable && archiveMachinesDir(archiveUnavailable),
  );
  const existing = new Map(
    (
      db
        .query(
          "SELECT path, mtime_ms, size_bytes, claude_dir, project_path, project_alias FROM sessions",
        )
        .all() as PlannedRow[]
    ).map((row) => [row.path, row]),
  );
  const aliases = archiveUnavailable
    ? indexedAliases(existing.values())
    : await readProjectAliases();
  const plan = await planSessions(
    roots,
    existing,
    retained,
    readReanalyzeKeys(db),
    readReanalyzeDone(db),
  );
  const repriced = await pathsPricedBetterNow(db, pricing);
  /** Beyond size/mtime, a row is stale when the alias it was indexed under (its
   * own `project_alias` column) disagrees with the current map. Using the row
   * as ground truth means a run that failed partway, or a root that was
   * unreadable, can never leave a stale alias that a later run cannot see. */
  const isStale = (file: { path: string; mtimeMs: number; sizeBytes: number }): boolean => {
    const row = existing.get(file.path);
    return (
      !row ||
      row.mtime_ms !== file.mtimeMs ||
      row.size_bytes !== file.sizeBytes ||
      plan.reingest.has(file.path) ||
      repriced.has(file.path) ||
      aliasNeedsReindex(row.project_path, row.project_alias, aliases.byPath)
    );
  };
  return { archiveUnavailable, existing, aliases, plan, isStale };
}

/** Compare source file metadata with the SQLite cache without parsing sessions. */
export async function inspectIndexStatus(
  db: Database,
  now = Date.now(),
  sourceRoots: ClaudeRoot[] = claudeRoots(),
  pricing?: PricingTable,
): Promise<IndexStatus> {
  const { archiveUnavailable, existing, plan, isStale } = await planScan(db, sourceRoots, pricing);
  let added = 0;
  let changed = 0;
  for (const file of plan.sessions) {
    if (!existing.has(file.path)) added++;
    else if (isStale(file)) changed++;
  }
  const deleted = plan.pruned.size;

  const lastScan = lastIndexScanAt(db);
  return {
    lastRefreshedAt: lastScan === null ? null : new Date(lastScan).toISOString(),
    ageMs: lastScan === null ? null : Math.max(0, now - lastScan),
    stale: added + changed + deleted > 0,
    added,
    changed,
    deleted,
    ...(archiveUnavailable
      ? { archiveUnavailable, archiveRowsKept: holdsArchiveRows(db, archiveUnavailable) }
      : {}),
  };
}
