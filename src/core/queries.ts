import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { IndexedProject, IndexedSession, SessionWithProject } from "./api-types.ts";
import { ownCompactions } from "./compactions.ts";
import { type ProjectRefMatch, resolveProjectRef } from "./project-labels.ts";
import { foldText, hasTerms, words } from "./search-words.ts";

/** SQL fragments summing the two token buckets shown next to cost. */
const IO_TOKENS = "input_tokens + output_tokens";
const CACHE_TOKENS = "cache_write_5m + cache_write_1h + cache_read";

/**
 * SQL expression for when a session was last active, in epoch ms: its last
 * event, falling back to the file's mtime. The mtime alone is when the file was
 * *written*, which for an archived or freshly cloned copy is the copy time.
 */
export const LAST_ACTIVITY_MS =
  "COALESCE(CAST(ROUND((julianday(end_time) - 2440587.5) * 86400000) AS INTEGER), mtime_ms)";

/**
 * `LAST_ACTIVITY_MS` over a group. A session without a single timestamp (an
 * empty transcript) knows only when its file was written, so it dates the group
 * only when nothing else can.
 */
const GROUP_LAST_ACTIVITY_MS = `COALESCE(
  MAX(CASE WHEN julianday(end_time) IS NOT NULL THEN ${LAST_ACTIVITY_MS} END), MAX(mtime_ms))`;

/**
 * SQL expression for the Claude root a session belongs to. For this computer's
 * archived copy of a configured root that is the live root (`project_root`), not
 * the archive directory it was read from (`claude_dir`).
 */
export const ROW_CLAUDE_DIR = "COALESCE(project_root, claude_dir)";

/**
 * SQL expression for a `GROUP BY project_id` query's Claude root. Unaliased
 * ids are root-qualified, but an alias group (`alias~sha256`) merges rows from
 * several roots, so the root is reported only when the group has exactly one
 * distinct root; '' means "spans several roots".
 */
export const GROUP_CLAUDE_DIR = `CASE WHEN COUNT(DISTINCT ${ROW_CLAUDE_DIR}) = 1
  THEN MAX(${ROW_CLAUDE_DIR}) ELSE '' END`;

/** Beside `GROUP_CLAUDE_DIR`: the readable name of that root when it is an
 *  archived one (NULL otherwise). Meaningless when the root is ''. */
const GROUP_ROOT_NAME = "MAX(CASE WHEN project_root IS NULL THEN root_name END)";

export type { IndexedProject, IndexedSession, SessionWithProject };

export interface IndexedProjectMatch {
  projectId: string;
  projectPath: string;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** Session columns shared by the cross-project queries below. */
const SESSION_COLUMNS = `session_id AS sessionId,
  ${ROW_CLAUDE_DIR} AS claudeDir,
  path,
  title,
  project_path AS projectPath,
  project_alias AS projectAlias,
  cost_total AS cost,
  cost_estimated AS costEstimated,
  (${IO_TOKENS}) AS ioTokens,
  (${CACHE_TOKENS}) AS cacheTokens,
  start_time AS startTime,
  turns,
  api_calls AS apiCalls,
  tool_calls AS toolCalls,
  ${LAST_ACTIVITY_MS} AS mtimeMs`;

type RawSessionWithProject = Omit<SessionWithProject, "costEstimated"> & { costEstimated: number };
const toSessionWithProject = (r: RawSessionWithProject): SessionWithProject => ({
  ...r,
  costEstimated: r.costEstimated === 1,
});

/** Projects with rollups, for the TUI/web project list. */
export function listIndexedProjects(db: Database): IndexedProject[] {
  const rows = db
    .query(
      `SELECT project_id AS projectId,
        MAX(project_alias) AS projectAlias,
        MAX(project_path) AS projectPath,
        ${GROUP_CLAUDE_DIR} AS claudeDir,
        ${GROUP_ROOT_NAME} AS rootName,
        COUNT(*) AS sessions,
        SUM(cost_total) AS cost,
        SUM(${IO_TOKENS}) AS ioTokens,
        SUM(${CACHE_TOKENS}) AS cacheTokens,
        ${GROUP_LAST_ACTIVITY_MS} AS lastActivityMs
      FROM sessions
      GROUP BY project_id
      ORDER BY lastActivityMs DESC`,
    )
    .all() as Omit<IndexedProject, "compactions">[];
  const compactions = new Map<string, number>();
  for (const { projectId, own } of ownCompactions(db)) {
    compactions.set(projectId, (compactions.get(projectId) ?? 0) + own.length);
  }
  return rows.map((row) => ({ ...row, compactions: compactions.get(row.projectId) ?? 0 }));
}

/** Raw naming fields of one indexed project; surfaces derive their base label. */
export interface KnownProject {
  projectId: string;
  projectAlias: string | null;
  projectPath: string | null;
  /** '' = alias group spanning several roots. */
  claudeDir: string;
  /** Readable name of an archived root (see `KnownLabel.rootName`). */
  rootName: string | null;
}

/**
 * Every indexed project (unsliced, grouped like `listIndexedProjects`), for
 * `labelProjects`' `known` option: a LIMIT-ed list must still see same-named
 * twins in other roots.
 */
export function knownProjectLabels(db: Database): KnownProject[] {
  return db
    .query(
      `SELECT project_id AS projectId,
        MAX(project_alias) AS projectAlias,
        MAX(project_path) AS projectPath,
        ${GROUP_CLAUDE_DIR} AS claudeDir,
        ${GROUP_ROOT_NAME} AS rootName
      FROM sessions
      GROUP BY project_id`,
    )
    .all() as KnownProject[];
}

/**
 * Resolve a working directory to the indexed project whose authoritative cwd
 * is its closest ancestor. This intentionally never decodes a project id back
 * into a path.
 */
export function indexedProjectForPath(
  db: Database,
  workingDirectory: string,
): IndexedProjectMatch | undefined {
  const cwd = canonicalPath(workingDirectory);
  const rows = db
    .query(
      `SELECT project_id AS projectId, project_path AS projectPath,
        MIN(project_root IS NULL AND root_name IS NOT NULL) AS archiveOnly
      FROM sessions
      WHERE project_path IS NOT NULL
      GROUP BY project_id, project_path`,
    )
    .all() as (IndexedProjectMatch & { archiveOnly: number })[];

  const [best] = rows
    .filter((row) => {
      const rel = relative(canonicalPath(row.projectPath), cwd);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    })
    .sort(
      (a, b) =>
        canonicalPath(b.projectPath).length - canonicalPath(a.projectPath).length ||
        // Several roots can hold a project for the same cwd: a live one is the
        // directory we are in, an archived one another computer's. Then by id, so
        // `stats --current` picks the same one every run rather than at random.
        a.archiveOnly - b.archiveOnly ||
        a.projectId.localeCompare(b.projectId),
    );
  return best && { projectId: best.projectId, projectPath: best.projectPath };
}

/**
 * Resolve a project reference against the ids the index actually holds.
 *
 * Same lenient rule the filesystem side uses (`findProject` in `discover.ts`),
 * over the same shared `resolveProjectRef`: a fully qualified id matches
 * exactly, a bare name resolves when only one root holds that project, and
 * several roots make it ambiguous rather than silently picking one. This is
 * what keeps a bookmarked `/api/projects/<bare-id>` URL working.
 */
export function resolveIndexedProject(db: Database, ref: string): ProjectRefMatch {
  const rows = db.query("SELECT DISTINCT project_id AS id FROM sessions").all() as { id: string }[];
  const ids = rows.map((r) => r.id);
  if (ids.includes(ref)) return { status: "found", id: ref };
  const alias = db
    .query("SELECT DISTINCT project_id AS id FROM sessions WHERE project_alias = ?")
    .get(ref) as { id: string } | undefined;
  if (alias) return { status: "found", id: alias.id };
  const paths = db
    .query(
      `SELECT DISTINCT project_id AS id, project_path AS path FROM sessions
      WHERE project_path IS NOT NULL`,
    )
    .all() as { id: string; path: string }[];
  const match = resolveProjectRef(ref, ids, paths);
  return match.status === "unknown" ? resolveArchivedProjectId(db, ref) : match;
}

/**
 * An id that names a project by its place in the archive
 * (`archive-<machine>-<slug>~<dir>`), used before those sessions were grouped
 * with their live root (or under an alias): the project they are in now. Looked
 * up through the rows read from that directory, so it can never name another
 * computer's project that happens to share the slug.
 */
function resolveArchivedProjectId(db: Database, ref: string): ProjectRefMatch {
  const parts = ref.match(/^archive-([0-9a-f-]{36})-([^~]+)~(.+)$/);
  if (!parts) return { status: "unknown" };
  const dir = `/machines/${parts[1]}/roots/${parts[2]}/projects/${parts[3]}/`;
  const ids = (
    db
      .query(
        `SELECT DISTINCT project_id AS id FROM sessions
        WHERE instr(replace(path, '\\', '/'), ?) > 0`,
      )
      .all(dir) as { id: string }[]
  ).map((r) => r.id);
  if (ids.length > 1) return { status: "ambiguous", candidates: ids };
  return ids[0] === undefined ? { status: "unknown" } : { status: "found", id: ids[0] };
}

/** Sessions within a project, most recent first. */
export function listIndexedSessions(db: Database, projectId: string): IndexedSession[] {
  const rows = db
    .query(
      `SELECT session_id AS sessionId,
        path,
        title,
        cost_total AS cost,
        cost_estimated AS costEstimated,
        (${IO_TOKENS}) AS ioTokens,
        (${CACHE_TOKENS}) AS cacheTokens,
        start_time AS startTime,
        turns,
        api_calls AS apiCalls,
        tool_calls AS toolCalls,
        ${LAST_ACTIVITY_MS} AS mtimeMs
      FROM sessions
      WHERE project_id = ?
      ORDER BY mtimeMs DESC`,
    )
    .all(projectId) as (Omit<IndexedSession, "costEstimated"> & { costEstimated: number })[];
  return rows.map((r) => ({ ...r, costEstimated: r.costEstimated === 1 }));
}

/** A single indexed session by reference (see `sessionRowById` for the forms). */
export function indexedSessionById(db: Database, id: string): SessionWithProject | undefined {
  const row = db
    .query(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE path = ? LIMIT 1`)
    .get(sessionRowById(db, id)?.path ?? "") as RawSessionWithProject | undefined;
  return row ? toSessionWithProject(row) : undefined;
}

/** Every session across all projects, most recent first (for TUI global search). */
export function listAllSessions(db: Database): SessionWithProject[] {
  const rows = db
    .query(`SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY mtimeMs DESC`)
    .all() as RawSessionWithProject[];
  return rows.map(toSessionWithProject);
}

/**
 * What an open page or TUI compares to notice that the indexed rows changed:
 * every write that alters a row stamps `indexed_at`, and a removal changes the
 * count. A scan that found nothing new leaves it alone (unlike the write
 * counter in `db.ts`), so it never makes a reader reload everything.
 */
export function indexRevision(db: Database): string {
  const r = db
    .query("SELECT COUNT(*) AS n, COALESCE(MAX(indexed_at), 0) AS t FROM sessions")
    .get() as { n: number; t: number };
  return `${r.n}:${r.t}`;
}

/** Escape LIKE wildcards so user input matches literally (used with ESCAPE '\'). */
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (ch) => `\\${ch}`);

export interface SessionSearchOptions {
  limit?: number;
  /** Narrows the matches of `q` further; the same rule applies to its words. */
  narrow?: string;
  /** Leaves this row out of the matches and the total. */
  exceptPath?: string;
}

/**
 * Sessions across all projects that hold every word of `q` somewhere in their
 * title, session id, project path or project alias, most recent first, and how
 * many match without the limit. The one rule behind the TUI's `/` and the web
 * search (see `search-words.ts`).
 *
 * Matched here rather than with LIKE: that folds case for ASCII only, so
 * "übersicht" would miss "Übersicht", and a pasted text of a thousand words
 * is more expression than SQLite parses.
 */
export function searchSessions(
  db: Database,
  q: string,
  { limit = 100, narrow = "", exceptPath }: SessionSearchOptions = {},
): { sessions: SessionWithProject[]; total: number } {
  const all = db
    .query(
      `SELECT path, project_path, title, session_id, project_alias FROM sessions
      ORDER BY ${LAST_ACTIVITY_MS} DESC, path`,
    )
    .values() as [string, ...(string | null)[]][];
  // A typed path that has spaces means that path, not its pieces.
  const isPath = /^(?:[/\\]|[A-Za-z]:[\\/])/.test(q.trim()) && /\s/.test(q.trim());
  const path = foldText(q.trim());
  const wanted = isPath && all.some((r) => foldText(r[1] ?? "").includes(path)) ? [path] : words(q);
  const terms = [...wanted, ...words(narrow)];
  if (wanted.length === 0) return { sessions: [], total: 0 };
  const paths: string[] = [];
  let total = 0;
  for (const [rowPath, ...fields] of all) {
    if (rowPath === exceptPath || !hasTerms(fields.join("\n"), terms)) continue;
    if (total++ < limit) paths.push(rowPath);
  }
  const rows = db
    .query(
      `SELECT ${SESSION_COLUMNS} FROM sessions
      WHERE path IN (SELECT value FROM json_each(?)) ORDER BY mtimeMs DESC, path`,
    )
    .all(JSON.stringify(paths)) as RawSessionWithProject[];
  return { sessions: rows.map(toSessionWithProject), total };
}

export function isIndexEmpty(db: Database): boolean {
  const row = db.query("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
  return row.n === 0;
}

/** The fields id-shaped lookups resolve to (path plus what the cost-rank
 * cohorts key on). `cost` is COALESCEd — a NULL `cost_total` reads as $0. */
export interface SessionRefRow {
  path: string;
  projectId: string;
  cost: number;
}

/** What the index counts for one row: its cost and calls, which leave out calls
 *  another row owns, and the lines its files held then. */
export function indexedTotals(
  db: Database,
  path: string,
): { cost: number; apiCalls: number; lines: number } | undefined {
  return (
    (db
      .query(
        `SELECT COALESCE(cost_total, 0) AS cost, COALESCE(api_calls, 0) AS apiCalls,
          COALESCE(parse_lines, 0) AS lines FROM sessions WHERE path = ?`,
      )
      .get(path) as { cost: number; apiCalls: number; lines: number } | null) ?? undefined
  );
}

/** The session file's name without its directory or `.jsonl`. Handles both
 *  separators, whatever platform wrote the path. */
export const sessionBasename = (path: string): string =>
  (path.split(/[\\/]/).pop() ?? path).replace(/\.jsonl$/i, "");

const pathTag = (path: string): string =>
  new Bun.CryptoHasher("sha256").update(path).digest("hex").slice(0, 8);

/**
 * Build the path → reference function for every indexed session. `session_id`
 * cannot address a row: a continuation file repeats its parent's id, so several
 * rows can share one. The file's basename can, except when copies of one session
 * live in several places (a diverged archive copy beside the live one); only
 * those get a `~<path hash>` suffix. `sessionRowById` accepts both forms.
 */
export function sessionRefs(db: Database): (path: string) => string {
  const rows = db.query("SELECT path FROM sessions").all() as { path: string }[];
  const seen = new Map<string, number>();
  for (const { path } of rows) {
    const key = sessionBasename(path).toLowerCase();
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return (path) => {
    const base = sessionBasename(path);
    return (seen.get(base.toLowerCase()) ?? 0) > 1 ? `${base}~${pathTag(path)}` : base;
  };
}

/**
 * Resolve a session reference to its indexed row. This is the ONE resolution
 * rule, shared by the web session routes, `indexedSessionById` and `sessionCostRank`,
 * so the session route and its rank can never resolve two different rows for one
 * reference. In order: an exact indexed path, a disambiguated `<basename>~<tag>`
 * from `sessionRefs`, a file basename, a `session_id`. An unindexed path is NOT
 * matched by its basename here: the TUI opens such a file itself.
 */
export function sessionRowById(db: Database, id: string): SessionRefRow | undefined {
  const select =
    "SELECT path, project_id AS projectId, COALESCE(cost_total, 0) AS cost FROM sessions";
  const byPath = db.query(`${select} WHERE path = ?`).get(id) as SessionRefRow | null;
  if (byPath) return byPath;
  // Deterministic when several rows qualify (a live copy beside archive copies,
  // or a continuation file whose basename matches another row's session_id):
  // exact basename match first, live root before archive root, newest first,
  // path last as the final tiebreak. Both separators are matched.
  const like = escapeLike(id);
  const baseA = `%/${like}.jsonl`;
  const baseB = `%\\\\${like}.jsonl`; // LIKE-escaped literal backslash
  const order = `ORDER BY
      CASE WHEN path LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END,
      CASE WHEN replace(claude_dir, '\\', '/') LIKE '%/machines/%/roots/%' THEN 1 ELSE 0 END,
      mtime_ms DESC,
      path
    LIMIT 1`;
  const tagged = id.match(/^(.+)~([0-9a-f]{8})$/);
  if (tagged) {
    const base = escapeLike(tagged[1] as string);
    const copies = db
      .query(`${select} WHERE path LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\'`)
      .all(`%/${base}.jsonl`, `%\\\\${base}.jsonl`) as SessionRefRow[];
    const copy = copies.find((r) => pathTag(r.path) === tagged[2]);
    if (copy) return copy;
  }
  // The indexed `session_id` match runs first and alone; the basename LIKE scans
  // the table, so it only runs when that match is not already the named file.
  const exact = db.query(`${select} WHERE session_id = ? ${order}`).get(id, baseA, baseB) as
    | SessionRefRow
    | undefined;
  if (exact && sessionBasename(exact.path).toLowerCase() === id.toLowerCase()) return exact;
  const named = db
    .query(`${select} WHERE path LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\' ${order}`)
    .get(baseA, baseB, baseA, baseB) as SessionRefRow | undefined;
  return named ?? exact ?? undefined;
}

/**
 * Paths of every indexed session a typed id or path can mean, newest first. One
 * for an indexed path or a tagged ref; for a bare id or file name, every row
 * whose file has that name, or failing that every row with that `session_id`
 * (so the continuations of a session are not offered as copies of it). What `sessionRowById` chose from. It must pick one row for a link to open;
 * this lets a surface say that there were others instead of picking silently.
 * Input is matched against indexed values only, never read as a file.
 */
export function sessionMatches(db: Database, input: string): string[] {
  const select = "SELECT path FROM sessions";
  const isIndexed = (path: string) => db.query(`${select} WHERE path = ?`).get(path) !== null;
  if (isIndexed(input)) return [input];
  // A subagent transcript belongs to the session whose directory it sits in.
  const parent = input.match(/^(.+)[\\/]subagents[\\/][^\\/]+$/)?.[1];
  if (parent && isIndexed(`${parent}.jsonl`)) return [`${parent}.jsonl`];
  const id = sessionBasename(parent ?? input);
  if (!id) return [];
  if (/~[0-9a-f]{8}$/.test(id)) {
    const path = sessionRowById(db, id)?.path;
    if (path) return [path];
  }
  const like = escapeLike(id);
  const rows = db
    .query(
      `${select} WHERE session_id = ? OR path LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\'
      ORDER BY mtime_ms DESC, path`,
    )
    .all(id, `%/${like}.jsonl`, `%\\\\${like}.jsonl`) as { path: string }[];
  const paths = rows.map((r) => r.path);
  const named = paths.filter((p) => sessionBasename(p).toLowerCase() === id.toLowerCase());
  return named.length > 0 ? named : paths;
}
