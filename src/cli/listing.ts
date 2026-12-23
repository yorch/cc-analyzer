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
import { indexedAliases, normalizeAliasPath, projectAliasId } from "../core/project-aliases.ts";
import { projectDisplayName, projectIdParts } from "../core/project-labels.ts";
import { isPlausibleMs } from "../core/stats-types.ts";

export interface IndexedSessionInfo {
  title: string | null;
  cost: number | null;
  costEstimated: boolean;
  startTime: string | null;
  endTime: string | null;
  /** The file as it was indexed; it has changed since when these differ. */
  mtimeMs: number;
  sizeBytes: number;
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
  /** Every indexed working directory, normalized like an alias key. */
  paths: Set<string>;
  /** Working directory → alias, as indexed. */
  aliases: Map<string, string>;
}

interface Row extends Omit<IndexedSessionInfo, "costEstimated"> {
  path: string;
  projectPath: string | null;
  projectAlias: string | null;
  costEstimated: number | null;
}

/** What the index knows, or empty maps: a listing never needs (or creates) one. */
export function readListingIndex(): ListingIndex {
  const out: ListingIndex = {
    projects: new Map(),
    sessions: new Map(),
    paths: new Set(),
    aliases: new Map(),
  };
  if (!existsSync(indexDbPath())) return out;
  let db: Database | undefined;
  try {
    db = openDb();
    const rows = db
      .query(
        `SELECT path, project_path AS projectPath, project_alias AS projectAlias, title,
          cost_total AS cost, cost_estimated AS costEstimated, start_time AS startTime,
          end_time AS endTime, mtime_ms AS mtimeMs, size_bytes AS sizeBytes
        FROM sessions`,
      )
      .all() as Row[];
    for (const r of rows) {
      out.sessions.set(r.path, {
        title: r.title,
        cost: r.cost,
        costEstimated: r.costEstimated === 1,
        startTime: r.startTime,
        endTime: r.endTime,
        mtimeMs: r.mtimeMs,
        sizeBytes: r.sizeBytes,
      });
      if (r.projectPath !== null) out.paths.add(normalizeAliasPath(r.projectPath));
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
    out.aliases = indexedAliases(
      rows.map((r) => ({ project_path: r.projectPath, project_alias: r.projectAlias })),
    ).byPath;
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

/** What the index calls a project, by any directory that holds it. */
export function indexedName(project: ProjectInfo, index: ListingIndex): IndexedProjectName {
  const known = project.dirs.flatMap((dir) => index.projects.get(dir) ?? []);
  return {
    path: known.find((n) => n.path !== null)?.path ?? null,
    alias: known.find((n) => n.alias !== null)?.alias ?? null,
  };
}

/** How many of a project's sessions are opened to find its working directory. */
const CWD_PROBE_SESSIONS = 5;

/** A project's name for display: indexed, else the `cwd` of its newest session
 *  that records one, else the lossy decoding of its directory name. */
export async function nameProject(
  project: ProjectInfo,
  index: ListingIndex,
  newestSessions: () => Promise<SessionInfo[]>,
): Promise<IndexedProjectName & { name: string }> {
  const known = indexedName(project, index);
  let path = known.path;
  if (path === null && known.alias === null) {
    for (const s of (await newestSessions()).slice(0, CWD_PROBE_SESSIONS)) {
      path = await sessionCwd(s.parentExists ? s.path : (s.subagentPaths[0] ?? s.path));
      if (path !== null) break;
    }
  }
  return { ...known, path, name: projectDisplayName(path, project.id, known.alias) };
}

/** One row of `projects`: a project, or every project sharing one alias. */
export type ListedProject = ProjectInfo & IndexedProjectName & { name: string };

/**
 * Merge projects that share an alias into one row, as `stats` and the web list
 * them. A group in several roots has the root "", which `labelProjects` reads as
 * "several".
 */
export function groupByAlias(rows: readonly ListedProject[]): ListedProject[] {
  const groups = new Map<string, ListedProject>();
  for (const row of rows) {
    const key = row.alias === null ? row.id : projectAliasId(row.alias);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, row.alias === null ? row : { ...row, id: key });
      continue;
    }
    group.sessionCount += row.sessionCount;
    group.dirs = [...group.dirs, ...row.dirs];
    if (group.root !== row.root) {
      group.root = "";
      group.rootName = undefined;
    }
  }
  return [...groups.values()].sort((a, b) => b.sessionCount - a.sessionCount);
}

/** An alias as it is typed on a command line: quoted when it needs it, or the
 *  alias's id when quoting would differ between shells. */
export function typeableAlias(alias: string): string {
  if (/^[\p{L}\p{N}_./][\p{L}\p{N}_./-]*$/u.test(alias)) return alias;
  return /^[\p{L}\p{N}_./(][\p{L}\p{N}_./()&+,:# -]*$/u.test(alias)
    ? `"${alias}"`
    : projectAliasId(alias);
}

/** How much of a transcript's end is read, at first and at most, to find its last event. */
const TAIL_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 16 * 1024 * 1024;

/** When a transcript's last dated event happened, from its closing bytes. */
async function lastEventMs(path: string): Promise<number | undefined> {
  const file = Bun.file(path);
  const { size } = file;
  for (let window = TAIL_BYTES; ; window *= 16) {
    const start = Math.max(0, size - window);
    const lines = (await file.slice(start, size).text()).split("\n");
    if (start > 0) lines.shift(); // cut mid-line
    for (const line of lines.reverse()) {
      if (!line.includes('"timestamp"')) continue;
      try {
        const { timestamp } = JSON.parse(line) as { timestamp?: unknown };
        const ms = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
        if (isPlausibleMs(ms)) return ms;
      } catch {
        // damaged, or still being written: try the one before
      }
    }
    if (start === 0 || window >= MAX_TAIL_BYTES) return undefined;
  }
}

/**
 * When each session was last active, by path: its last event, as every other
 * surface shows it, not when its file was written (a copy or a clone is new, the
 * session is not). From the index while the file is as indexed, else from the
 * end of its files; the file time only when no event has a date.
 */
export async function lastActivity(
  sessions: readonly SessionInfo[],
  index: ListingIndex,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const unread: { session: string; file: string }[] = [];
  for (const s of sessions) {
    const row = index.sessions.get(s.path);
    const indexed = row?.endTime ? Date.parse(row.endTime) : Number.NaN;
    if (isPlausibleMs(indexed) && row?.mtimeMs === s.mtimeMs && row.sizeBytes === s.sizeBytes) {
      out.set(s.path, indexed);
      continue;
    }
    for (const file of [...(s.parentExists ? [s.path] : []), ...s.subagentPaths]) {
      unread.push({ session: s.path, file });
    }
  }
  const BATCH = 32; // open files
  for (let i = 0; i < unread.length; i += BATCH) {
    await Promise.all(
      unread.slice(i, i + BATCH).map(async ({ session, file }) => {
        const ms = await lastEventMs(file).catch(() => undefined);
        if (ms !== undefined) out.set(session, Math.max(ms, out.get(session) ?? 0));
      }),
    );
  }
  for (const s of sessions) if (!out.has(s.path)) out.set(s.path, s.mtimeMs);
  return out;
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
