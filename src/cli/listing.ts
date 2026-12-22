/**
 * Names and figures for the filesystem-backed listings (`projects`, `sessions`).
 *
 * Both commands list what is on disk, so they work before anything is indexed;
 * the index, when it has the session, supplies what a directory listing cannot:
 * the real working directory (an encoded directory name is lossy), the shared
 * alias, the title and the cost.
 */

import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { openDb } from "../core/db.ts";
import type { ProjectInfo, SessionInfo } from "../core/discover.ts";
import { indexDbPath } from "../core/paths.ts";
import { projectDisplayName, projectIdParts } from "../core/project-labels.ts";

export interface IndexedSessionInfo {
  title: string | null;
  cost: number | null;
  costEstimated: boolean;
  startTime: string | null;
}

export interface IndexedProjectName {
  path: string | null;
  alias: string | null;
}

export interface ListingIndex {
  /** Keyed by the project's directory on disk (`ProjectInfo.dir`). */
  projects: Map<string, IndexedProjectName>;
  /** Keyed by session file path. */
  sessions: Map<string, IndexedSessionInfo>;
}

interface Row {
  path: string;
  projectPath: string | null;
  projectAlias: string | null;
  title: string | null;
  cost: number | null;
  costEstimated: number | null;
  startTime: string | null;
}

/** What the index knows, or empty maps: a listing never needs (or creates) one. */
export function readListingIndex(): ListingIndex {
  const out: ListingIndex = { projects: new Map(), sessions: new Map() };
  if (!existsSync(indexDbPath())) return out;
  let db: Database | undefined;
  try {
    db = openDb();
    const rows = db
      .query(
        `SELECT path, project_path AS projectPath, project_alias AS projectAlias, title,
          cost_total AS cost, cost_estimated AS costEstimated, start_time AS startTime
        FROM sessions`,
      )
      .all() as Row[];
    for (const r of rows) {
      out.sessions.set(r.path, {
        title: r.title,
        cost: r.cost,
        costEstimated: r.costEstimated === 1,
        startTime: r.startTime,
      });
      const dir = dirname(r.path);
      const seen = out.projects.get(dir);
      // The greatest path, as `listIndexedProjects` picks it (MAX), so a project
      // reads the same here as in `stats`.
      const path =
        [seen?.path, r.projectPath]
          .filter((p) => p != null)
          .sort()
          .at(-1) ?? null;
      out.projects.set(dir, { path, alias: r.projectAlias ?? seen?.alias ?? null });
    }
  } catch {
    // A locked or unreadable index costs the extra columns, not the listing.
  } finally {
    db?.close();
  }
  return out;
}

/** How much of a transcript is read to find its working directory. */
const CWD_PROBE_BYTES = 256 * 1024;

/** The first `cwd` a transcript records, from its opening bytes. */
async function sessionCwd(path: string): Promise<string | null> {
  const head = await Bun.file(path)
    .slice(0, CWD_PROBE_BYTES)
    .text()
    .catch(() => "");
  for (const line of head.split("\n")) {
    if (!line.includes('"cwd"')) continue;
    try {
      const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
      if (typeof cwd === "string" && cwd !== "") return cwd;
    } catch {
      // cut mid-line by the probe, or damaged: try the next one
    }
  }
  return null;
}

/** A project's name for display: indexed, else its newest session's own `cwd`,
 *  else the lossy decoding of its directory name. */
export async function nameProject(
  project: ProjectInfo,
  index: ListingIndex,
  newestSession: () => Promise<SessionInfo | undefined>,
): Promise<IndexedProjectName & { name: string }> {
  const known = index.projects.get(project.dir) ?? { path: null, alias: null };
  let path = known.path;
  if (path === null && known.alias === null) {
    const newest = await newestSession();
    path = newest ? await sessionCwd(newest.path) : null;
  }
  return { ...known, path, name: projectDisplayName(path, project.id, known.alias) };
}

/**
 * The shortest id that resolves back to each project: the bare directory name,
 * or the root-qualified id when another listed project shares that name. A name
 * starting with `--` is qualified as well, since it would be read as a flag.
 */
export function typeableIds(projects: readonly { id: string }[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const p of projects) {
    const { dirName } = projectIdParts(p.id);
    count.set(dirName, (count.get(dirName) ?? 0) + 1);
  }
  return new Map(
    projects.map((p) => {
      const { dirName } = projectIdParts(p.id);
      const bare = count.get(dirName) === 1 && !dirName.startsWith("--");
      return [p.id, bare ? dirName : p.id];
    }),
  );
}
