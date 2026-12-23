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
import type { ClaudeRoot } from "../core/claude-roots.ts";
import { needsRebuild, openDb } from "../core/db.ts";
import {
  listSessions,
  listSessionsIn,
  type ProjectInfo,
  type SessionInfo,
} from "../core/discover.ts";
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
  /** The alias it is grouped under. */
  alias: string | null;
}

export interface IndexedProjectName {
  path: string | null;
  alias: string | null;
}

export interface ListingIndex {
  /**
   * Keyed by the project's directory on disk (`ProjectInfo.dir`). Usually one
   * name, but `/w/my-app` and `/w/my/app` share a directory, and each path can
   * have an alias of its own: one entry per alias, and one for sessions without.
   */
  projects: Map<string, IndexedProjectName[]>;
  /** Keyed by session file path. */
  sessions: Map<string, IndexedSessionInfo>;
  /** Every indexed working directory, normalized like an alias key. */
  paths: Set<string>;
  /** Working directory → alias, as indexed. */
  aliases: Map<string, string>;
  /** An update emptied the index, so it cannot name anything (`needsRebuild`). */
  needsRebuild: boolean;
}

interface Row extends Omit<IndexedSessionInfo, "costEstimated" | "alias"> {
  path: string;
  projectPath: string | null;
  projectAlias: string | null;
  costEstimated: number | null;
}

/** One name per alias, with the greatest path, as `listIndexedProjects` picks it
 *  (MAX), so a project reads the same here as in `stats`. */
function mergeNames(names: readonly IndexedProjectName[]): IndexedProjectName[] {
  const byAlias = new Map<string | null, IndexedProjectName>();
  for (const { path, alias } of names) {
    const seen = byAlias.get(alias);
    if (!seen) byAlias.set(alias, { path, alias });
    else if (path !== null && (seen.path === null || path > seen.path)) seen.path = path;
  }
  return [...byAlias.values()];
}

/** What the index knows, or empty maps: a listing never needs (or creates) one. */
export function readListingIndex(): ListingIndex {
  const out: ListingIndex = {
    projects: new Map(),
    sessions: new Map(),
    paths: new Set(),
    aliases: new Map(),
    needsRebuild: false,
  };
  if (!existsSync(indexDbPath())) return out;
  let db: Database | undefined;
  try {
    db = openDb();
    out.needsRebuild = needsRebuild(db);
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
        alias: r.projectAlias,
      });
      if (r.projectPath !== null) out.paths.add(normalizeAliasPath(r.projectPath));
      const dir = dirname(r.path);
      out.projects.set(
        dir,
        mergeNames([
          ...(out.projects.get(dir) ?? []),
          { path: r.projectPath, alias: r.projectAlias },
        ]),
      );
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

const workingDirectory = (s: SessionInfo): Promise<string | null> =>
  sessionCwd(s.parentExists ? s.path : (s.subagentPaths[0] ?? s.path));

/** What the index calls a project, by any directory that holds it: several names
 *  when its sessions are grouped under several (see `ListingIndex.projects`). */
export const indexedNames = (project: ProjectInfo, index: ListingIndex): IndexedProjectName[] =>
  mergeNames(project.dirs.flatMap((dir) => index.projects.get(dir) ?? []));

/** The alias a session is grouped under: as indexed, else by its working directory. */
export async function sessionAlias(
  session: SessionInfo,
  index: ListingIndex,
): Promise<string | null> {
  const indexed = index.sessions.get(session.path);
  if (indexed) return indexed.alias;
  const cwd = await workingDirectory(session);
  return cwd === null ? null : (index.aliases.get(normalizeAliasPath(cwd)) ?? null);
}

/** How many of a project's sessions are opened to find its working directory. */
const CWD_PROBE_SESSIONS = 5;

/** One row of `projects`: a project, or every project sharing one alias. */
export type ListedProject = ProjectInfo & IndexedProjectName & { name: string };

/**
 * A project as `projects` lists it: one row, or one per group when the index
 * divides its sessions over several aliases. Named as indexed, else by the `cwd`
 * of its newest session that records one, else by the lossy decoding of its
 * directory name.
 */
export async function listedProjects(
  project: ProjectInfo,
  index: ListingIndex,
  roots: ClaudeRoot[],
): Promise<ListedProject[]> {
  const names = indexedNames(project, index);
  const row = ({ path, alias }: IndexedProjectName, sessionCount = project.sessionCount) => ({
    ...project,
    path,
    alias,
    name: projectDisplayName(path, project.id, alias),
    sessionCount,
  });
  // The deduped sessions, as `sessionCount` counts them; none when an archived
  // copy stands for every one.
  const divided = names.length > 1 ? await listSessions(project.id, roots) : [];
  if (divided.length > 0) {
    const aliases = await Promise.all(divided.map((s) => sessionAlias(s, index)));
    return [...new Set(aliases)].map((alias) =>
      row(
        names.find((n) => n.alias === alias) ?? { path: null, alias },
        aliases.filter((a) => a === alias).length,
      ),
    );
  }
  const [known = { path: null, alias: null }] = names;
  let path = known.path;
  if (path === null && known.alias === null) {
    const found = await Promise.all(project.dirs.map((dir) => listSessionsIn({ ...project, dir })));
    for (const s of found.flat().slice(0, CWD_PROBE_SESSIONS)) {
      path = await workingDirectory(s);
      if (path !== null) break;
    }
  }
  return [row({ path, alias: known.alias })];
}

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
