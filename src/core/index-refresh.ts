import type { Database } from "bun:sqlite";
import { unavailableArchiveWarning } from "./archive.ts";
import { needsRebuild } from "./db.ts";
import { type ReindexOptions, type ReindexResult, reindex } from "./indexer.ts";
import { isIndexEmpty } from "./queries.ts";

export interface RefreshIndexOptions extends ReindexOptions {
  /** Refresh even when the index already contains sessions. */
  refresh?: boolean;
  /** Called before the build when an update emptied the index. */
  onRebuild?: () => void;
}

/**
 * Build an empty index, or incrementally refresh an existing one when asked.
 * Returns undefined when the existing index can be used as-is.
 */
export async function refreshIndexIfNeeded(
  db: Database,
  opts: RefreshIndexOptions = {},
): Promise<ReindexResult | undefined> {
  if (!opts.refresh && !isIndexEmpty(db)) return undefined;
  if (needsRebuild(db)) opts.onRebuild?.();
  return reindex(db, opts);
}

/** Why an index that held sessions is empty (`needsRebuild`), on every surface. */
export const INDEX_NEEDS_REBUILD = "The index needs a rebuild after the update of cc-analyzer";
export const INDEX_REBUILD_MESSAGE = `${INDEX_NEEDS_REBUILD}; building it now.`;

/** What a frontend prints while `reindex` waits for another process (`onWait`). */
export const INDEX_WAIT_MESSAGE =
  "Another cc-analyzer process is indexing or archiving; waiting for it to finish...";

const MAX_LISTED = 5;

/**
 * Everything a frontend must tell the user after `reindex`: the archive step
 * that did not run or was incomplete, an unavailable archive, and sessions that
 * could not be read. Pure and returned rather than printed: core never writes
 * to the terminal. Every surface that calls `reindex` must print them — a
 * silent skip means the backup the user turned on stops happening, and sessions
 * Claude Code later cleans up were never copied.
 */
export function reindexWarnings(result: ReindexResult | undefined): string[] {
  if (!result) return [];
  const lines: string[] = [];
  const list = (title: string, items: string[]) => {
    if (items.length === 0) return;
    lines.push(`warning: ${title}`, ...items.slice(0, MAX_LISTED).map((item) => `  ${item}`));
    if (items.length > MAX_LISTED) lines.push(`  ... and ${items.length - MAX_LISTED} more`);
  };
  if (result.archiveSkipped) lines.push(`warning: ${result.archiveSkipped}`);
  else if (result.archiveUnavailable)
    lines.push(
      `warning: ${unavailableArchiveWarning(result.archiveUnavailable, result.archiveRowsKept)}`,
    );
  if (result.archiveIncomplete?.length) {
    lines.push("warning: the archive backup is incomplete.", ...result.archiveIncomplete);
  }
  const dropped = result.archivedSessionsDropped ?? 0;
  if (dropped > 0) {
    lines.push(
      `warning: ${dropped} session(s) that only an archive held left the index: that archive is ` +
        "no longer configured or no longer holds them.",
    );
  }
  const failed = result.failed ?? [];
  list(
    `${failed.length} session(s) could not be indexed:`,
    failed.map((f) => `${f.path}: ${f.message}`),
  );
  const unreadable = result.unreadable ?? [];
  list(
    `${unreadable.length} path(s) could not be read; sessions already indexed from them were kept:`,
    unreadable,
  );
  return lines;
}
