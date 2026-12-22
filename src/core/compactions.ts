import type { Database } from "bun:sqlite";
import type { Compaction } from "./analyze.ts";
import {
  type CompactionBreakdown,
  dedupeCompactions,
  summarizeCompactions,
} from "./chart-series.ts";
import { parseJson } from "./db.ts";

/** One row's compactions once every record another row counts is gone. */
export interface OwnCompactions extends CompactionBreakdown {
  path: string;
  projectId: string;
}

/**
 * Every compaction once, on the row it counts for. A copied session file repeats
 * its original's boundaries under the same uuids, so all surfaces that count
 * compactions (the rollup, its project rows, the ranked session list) read them
 * from here, over the whole portfolio and in one order. Deduplicated across all
 * categories, since a copy repeats subagent and inherited records too; a record a
 * continuation inherited gives way to the session it happened in.
 */
export function ownCompactions(db: Database): OwnCompactions[] {
  // ORDER BY path: which row keeps a deduped record must not depend on scan
  // order, or reruns could attribute the compaction to different sessions.
  const rows = db
    .query(
      `SELECT path, project_id AS projectId, compactions_json AS j FROM sessions
      WHERE compactions_json IS NOT NULL AND compactions_json != '[]'
      ORDER BY path`,
    )
    .all() as { path: string; projectId: string; j: string | null }[];
  const seen = new Set<string>();
  const firsthand = rows.map(({ j, ...row }) => {
    const all = parseJson<Compaction[]>(j, []);
    const kept = dedupeCompactions(
      all.filter((c) => !c.inherited),
      seen,
    );
    return { ...row, kept, inherited: all.filter((c) => c.inherited) };
  });
  return firsthand.map(({ path, projectId, kept, inherited }) => ({
    path,
    projectId,
    ...summarizeCompactions([...kept, ...dedupeCompactions(inherited, seen)]),
  }));
}
