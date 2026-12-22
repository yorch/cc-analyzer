import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { type ClaudeRoot, claudeRoots } from "./claude-roots.ts";
import { fileCoveredBy, listAllSessions, type SessionInfo } from "./discover.ts";
import { stateDir } from "./paths.ts";
import {
  ARCHIVE_MACHINE_ID_PATTERN,
  archivePathWasUsed,
  getArchiveMachineLabel,
  getArchivePath,
  readStoredArchiveMachineId,
  recordArchivePathUsed,
  setArchiveMachineId,
} from "./prefs.ts";
import {
  MAX_ALIAS_UPDATED_AT,
  mergeAliasSources,
  normalizeAliasPath,
  PROJECT_ALIASES_FILE,
  readAliasSources,
  readProjectAliases,
  writeMachineAliases,
} from "./project-aliases.ts";
import { rootTag } from "./project-labels.ts";
import { acquireLock, isLooseMode } from "./state-files.ts";
import { singleLine } from "./terminal-text.ts";

export interface ArchiveResult {
  copied: number;
  /** Sessions whose archived copy already matched. Incomplete ones are not counted. */
  unchanged: number;
  /**
   * Sessions with at least one file left as archived because the live source is
   * a truncated (prefix) version of the archived copy; see `copyIfChanged`.
   */
  notUpdated: number;
  committed: boolean;
  /** Destination paths skipped because a path component is a symlink. */
  refused?: string[];
  /** Source files that could not be copied; the rest of the batch still is. */
  failed?: { path: string; message: string }[];
  roots: string[];
  /** The machine identity this run archived under. */
  machine?: ArchiveMachineResolution;
}

export const MACHINE_FILE = "machine.json";

/** Identity record stored at `machines/<id>/machine.json` inside the archive. */
export interface ArchiveMachine {
  version: 1;
  id: string;
  label: string;
  hostnames: string[];
  /**
   * The Claude directory each `roots/<slug>` was copied from, so other computers
   * can name it. Absent in records written by 0.28 and older, which also drop it.
   */
  roots?: Record<string, string>;
}

/**
 * One `machines/<id>` directory. `identified` is false when it has no usable
 * `machine.json` (an archive from before identity records, or a damaged file):
 * then `label` is absent and `hostnames` is empty rather than invented.
 */
export interface ArchiveMachineEntry {
  id: string;
  label?: string;
  hostnames: string[];
  /** Original path per `roots/<slug>`, when the record has any. */
  roots?: Record<string, string>;
  identified: boolean;
}

export interface ArchiveMachineResolution {
  id: string;
  /**
   * `local`: the state file holds this computer's id. `unidentified`: it does
   * not, and `id` is a throwaway minted in memory (never persisted).
   */
  source: "local" | "unidentified";
  /** Machines already in the archive, populated when `unidentified` so callers can warn. */
  candidates: ArchiveMachineEntry[];
  /** The single candidate recording this hostname, if exactly one does. A hint, never acted on. */
  suggestion?: ArchiveMachineEntry;
}

/**
 * What an archive run left out of the backup, as printable lines (empty when
 * the backup is complete). Shared by `archive run` and every surface that
 * indexes, because a file missing from the backup is lost for good once Claude
 * Code cleans up the live one.
 */
export function archiveIncompleteLines(
  result: Pick<ArchiveResult, "failed" | "refused">,
): string[] {
  const lines: string[] = [];
  const list = (title: string, items: string[]) => {
    if (items.length === 0) return;
    lines.push(title, ...items.slice(0, MAX_LISTED).map((item) => `  ${item}`));
    if (items.length > MAX_LISTED) lines.push(`  ... and ${items.length - MAX_LISTED} more`);
  };
  const { failed = [], refused = [] } = result;
  list(
    `${failed.length} file(s) could not be copied to the archive:`,
    failed.map((f) => `${f.path}: ${f.message}`),
  );
  list(
    `${refused.length} file(s) were NOT archived because a directory or file in the archive ` +
      "is a symbolic link, which is never followed. Replace the link with a real directory:",
    [...new Set(refused)],
  );
  return lines;
}

const MAX_LISTED = 5;

/** Raised when archiving would have to guess which archived computer this is. */
export class ArchiveIdentityError extends Error {}

/** How to begin an archive where one cannot go in the configured folder. */
const START_ELSEWHERE =
  "To start an archive in another, empty folder: `cc-analyzer archive set <path>`, then " +
  "`cc-analyzer archive run`.";

/**
 * What is at the path of an unavailable archive, and what to do about it. Every
 * message about one is built from this, so none can advise a command that the
 * state it describes makes fail.
 *
 * - `gone`: nothing there, or an empty folder (an unmounted drive).
 * - `strays`: other files only, such as the `.DS_Store` or `lost+found` of a
 *   mount point. They are the user's, so no archive is ever started among them.
 * - `incomplete`: a repository without the files it should hold.
 */
export function missingArchive(repo: string): {
  kind: "gone" | "strays" | "incomplete";
  what: string;
  advice: string[];
} {
  let entries: string[] = [];
  try {
    entries = readdirSync(repo).sort();
  } catch {
    // Not there, or not readable.
  }
  if (entries.includes(".git")) {
    return {
      kind: "incomplete",
      what: `${repo} holds a Git repository, but the \`machines\` folder with its sessions is missing or cannot be read`,
      advice: [
        "If it is still being copied or checked out, wait until that is done.",
        `Otherwise \`git -C "${repo}" status\` shows what is wrong, and ` +
          `\`git -C "${repo}" checkout HEAD -- machines\` brings the folder back.`,
      ],
    };
  }
  if (entries.length > 0) {
    const names = entries.slice(0, 3).map(singleLine).join(", ");
    const more = entries.length > 3 ? ` and ${entries.length - 3} more` : "";
    return {
      kind: "strays",
      what: `${repo} holds no archive, only other files (${names}${more})`,
      advice: [
        "If it is on a removable or network drive, that drive is probably not connected: reconnect it.",
        START_ELSEWHERE,
      ],
    };
  }
  return {
    kind: "gone",
    what: repo,
    advice: [
      "If it is on a removable or network drive, reconnect it.",
      archivePathWasUsed(repo)
        ? "To start a new, empty archive there instead: `cc-analyzer archive run --new`."
        : "If it does not exist yet, `cc-analyzer archive run` creates it.",
    ],
  };
}

/** Raised instead of starting a new repository where a used one is missing right now. */
export class ArchiveMissingError extends Error {
  constructor(repo: string) {
    const { kind, what, advice } = missingArchive(repo);
    super(
      [
        `the archive repository is not available: ${what}`,
        "It was used before, so nothing was written: a new, empty archive in its place would hide " +
          "the sessions and aliases the real one holds.",
        ...advice,
        ...(kind === "gone" ? ["To use another folder: `cc-analyzer archive set <path>`."] : []),
      ].join("\n"),
    );
  }
}

/**
 * Read every `machines/<id>/machine.json`. Tolerant: this is a file humans and
 * merges can touch, so a missing or malformed one is skipped, never thrown.
 */
export async function readArchiveMachines(repo = getArchivePath()): Promise<ArchiveMachine[]> {
  if (!repo) return [];
  const machinesDir = join(resolve(repo), "machines");
  const dirs = await readdir(machinesDir).catch(() => [] as string[]);
  const found: ArchiveMachine[] = [];
  for (const dir of dirs.sort()) {
    const record = await readMachineRecord(machinesDir, dir);
    if (record) found.push(record);
  }
  return found;
}

async function readMachineRecord(machinesDir: string, dir: string): Promise<ArchiveMachine | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(machinesDir, dir, MACHINE_FILE), "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    const rec = raw as Record<string, unknown>;
    if (rec.version !== 1 || typeof rec.id !== "string" || rec.id !== dir) return null;
    if (!ARCHIVE_MACHINE_ID_PATTERN.test(rec.id)) return null;
    const hostnames = Array.isArray(rec.hostnames)
      ? rec.hostnames.filter((h): h is string => typeof h === "string" && h.length > 0)
      : [];
    const label = typeof rec.label === "string" && rec.label.trim() ? rec.label : rec.id;
    const roots = Object.fromEntries(
      Object.entries(typeof rec.roots === "object" && rec.roots !== null ? rec.roots : {}).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && entry[1].trim() !== "",
      ),
    );
    return {
      version: 1,
      id: rec.id,
      label,
      hostnames,
      ...(Object.keys(roots).length > 0 ? { roots } : {}),
    };
  } catch {
    // Missing or malformed: shrink the list instead of failing.
    return null;
  }
}

/**
 * Every `machines/<id>` directory, identified or not. A directory without a
 * usable `machine.json` (an archive predating identity records, or a damaged or
 * hand-deleted record; `alias set` writes the record itself) still appears,
 * with no label or hostnames, so it can be shown and offered for adoption.
 * Never throws.
 */
export async function listArchiveMachineEntries(
  repo = getArchivePath(),
): Promise<ArchiveMachineEntry[]> {
  if (!repo) return [];
  const machinesDir = join(resolve(repo), "machines");
  const dirs = await readdir(machinesDir).catch(() => [] as string[]);
  const entries: ArchiveMachineEntry[] = [];
  for (const dir of dirs.filter((d) => ARCHIVE_MACHINE_ID_PATTERN.test(d)).sort()) {
    const record = await readMachineRecord(machinesDir, dir);
    entries.push(
      record
        ? {
            id: dir,
            label: record.label,
            hostnames: record.hostnames,
            ...(record.roots ? { roots: record.roots } : {}),
            identified: true,
          }
        : { id: dir, hostnames: [], identified: false },
    );
  }
  return entries;
}

/**
 * Archive-aware machine identity. READ-ONLY: it never writes the state file.
 * A valid local id wins (`source: "local"`). Otherwise the id is minted in
 * memory (`source: "unidentified"`), with every archived machine as a
 * `candidate` and, when exactly one records this hostname, a `suggestion`.
 *
 * Not persisting is deliberate, not an oversight. This runs on every
 * identity-aware path; persisting there would make the first reader mint
 * silently. It never auto-adopts either: a hostname match is not identity (two
 * computers can share a hostname and a root slug), and a wrong adoption would
 * file this computer's transcripts under another computer's id in permanent Git
 * history. Identity matters only for WRITING the archive: reads and the index
 * dedupe by session, never by machine, so an unresolved identity changes no
 * number any read surface prints. What it does stop is the backup itself:
 * `archive run` refuses, and archive-during-index skips and reports it as
 * `ReindexResult.archiveSkipped`, which every surface that indexes must print.
 */
export async function resolveArchiveMachine(
  repo = getArchivePath(),
  host = hostname(),
): Promise<ArchiveMachineResolution> {
  const stored = readStoredArchiveMachineId();
  if (stored) return { id: stored, source: "local", candidates: [] };
  const candidates = repo ? await listArchiveMachineEntries(repo) : [];
  const matches = candidates.filter((m) => m.hostnames.includes(host));
  const [only] = matches;
  return {
    id: randomUUID(),
    source: "unidentified",
    candidates,
    ...(matches.length === 1 && only ? { suggestion: only } : {}),
  };
}

/** The full-id warning/refusal text for an unresolved identity (one line per entry). */
export function describeUnresolvedMachine(machine: ArchiveMachineResolution): string[] {
  if (machine.candidates.length === 0) {
    return [
      "this computer has no recorded identity and the archive repository already has history, " +
        "but no machine directory this tool can adopt.",
      "If the archive is still syncing or checking out, wait and retry. If this computer is new:",
      "  cc-analyzer archive machine keep",
    ];
  }
  const lines = [
    "this computer has no recorded identity and the archive already holds other machines.",
    "If one of them is this computer, adopt its id so its sessions stay under one archive directory:",
  ];
  for (const m of machine.candidates) {
    // The label defaults to the hostname, so only list hostnames that add
    // something — otherwise the same name prints twice.
    const extra = m.hostnames.filter((h) => h !== m.label);
    const hosts = extra.length > 0 ? `, ${extra.join(" ")}` : "";
    const what = m.identified ? `${m.label}${hosts}` : "unidentified: no machine.json";
    const hint = machine.suggestion?.id === m.id ? "  <- hostname matches this computer" : "";
    lines.push(`  cc-analyzer archive machine adopt ${m.id}   (${what})${hint}`);
  }
  lines.push("If this is a new computer that is none of them: cc-analyzer archive machine keep");
  return lines;
}

/**
 * Warn (via `log`, stderr by default) while this computer's archive identity is
 * unresolved and the archive holds other machines. Used where the user is
 * working with identity (`archive machine`) and when archiving was skipped
 * because of it. Stderr only, so `--json` consumers are unaffected.
 */
export function warnIfUnresolvedMachine(
  machine: ArchiveMachineResolution | undefined,
  log: (line: string) => void = (line) => console.error(line),
): void {
  if (machine?.source !== "unidentified" || machine.candidates.length === 0) return;
  const [first, ...rest] = describeUnresolvedMachine(machine);
  log(`warning: ${first}`);
  for (const line of rest) log(line);
}

/**
 * Whether the archive repository has any commit. This, not the parsed machine
 * list, decides "genuinely first run": `ensureRepository()` only ever
 * `git init`s an empty directory, so a repository with history belongs to
 * someone, even when `machines/` is absent or unreadable right now (a synced
 * folder mid-download, a sparse checkout).
 */
export async function archiveHasHistory(repo = getArchivePath()): Promise<boolean> {
  if (!repo) return false;
  try {
    return (await runGit(resolve(repo), ["rev-parse", "--verify", "--quiet", "HEAD"])).code === 0;
  } catch {
    return false;
  }
}

export interface KeepOptions {
  /** Keep a fresh id even though an archived machine records this hostname. */
  force?: boolean;
  host?: string;
}

export interface KeepResult extends ArchiveMachineResolution {
  /** The archived machines this choice was made against (they stay in the archive). */
  passedOver: ArchiveMachineEntry[];
}

/**
 * Persist a freshly minted id for a genuinely new computer. No-op when one is
 * already stored. Refuses without `force` when an archived machine records this
 * hostname: that is the suggestion case, where `keep` is most likely a mistake
 * (this computer's own older directory would stay in the repository next to a second copy of everything).
 */
export async function keepArchiveMachine(
  repo = getArchivePath(),
  options: KeepOptions = {},
): Promise<KeepResult> {
  const resolved = await resolveArchiveMachine(repo);
  if (resolved.source === "local") return { ...resolved, passedOver: [] };
  const host = options.host ?? hostname();
  const matching = resolved.candidates.filter((m) => m.hostnames.includes(host));
  if (!options.force && matching.length > 0) {
    throw new Error(
      `Archived machine ${matching.map((m) => m.id).join(", ")} records this computer's hostname ` +
        `(${host}). Keeping a new id leaves that directory in place, and from now on this ` +
        "computer's transcripts are archived a second time under the new id. " +
        "If it is this computer, adopt it instead: " +
        `cc-analyzer archive machine adopt ${matching[0]?.id}. Otherwise re-run with --force.`,
    );
  }
  setArchiveMachineId(resolved.id);
  return { id: resolved.id, source: "local", candidates: [], passedOver: resolved.candidates };
}

export interface AdoptOptions {
  /** Claim an id whose recorded hostnames exclude this computer. */
  force?: boolean;
  host?: string;
}

/** Explicitly claim an id that exists in the archive. Throws when it does not. */
export async function adoptArchiveMachine(
  id: string,
  repo = getArchivePath(),
  options: AdoptOptions = {},
): Promise<void> {
  if (!repo)
    throw new Error("No archive repository configured. Run `cc-analyzer archive set <path>`.");
  id = id.trim().toLowerCase();
  if (!ARCHIVE_MACHINE_ID_PATTERN.test(id)) throw new Error(`Not a valid machine id: ${id}`);
  const entry = (await listArchiveMachineEntries(repo)).find((m) => m.id === id);
  if (!entry) throw new Error(`No machine with id ${id} exists in the archive.`);
  const host = options.host ?? hostname();
  // Hostnames recorded and none is ours: this is another computer's identity.
  // An unidentified entry (no machine.json) records nothing and stays adoptable.
  if (!options.force && entry.hostnames.length > 0 && !entry.hostnames.includes(host)) {
    throw new Error(
      `Machine ${id} (${entry.label}) records hostnames ${entry.hostnames.join(", ")}, not this ` +
        `computer (${host}). Adopting another live computer's id would make two computers ` +
        "archive into one machine directory, mixing their raw transcripts in Git history. " +
        "If this computer was renamed, re-run with --force.",
    );
  }
  setArchiveMachineId(id);
}

/**
 * Write/refresh this machine's record, unioning hostnames and source roots.
 * Returns whether the file changed.
 */
async function writeMachineRecord(
  repo: string,
  id: string,
  host: string,
  sourceRoots: ClaudeRoot[] = [],
): Promise<boolean> {
  const existing = (await readArchiveMachines(repo)).find((m) => m.id === id);
  // Never add this host to a record that names other hosts only: archiving
  // from here must not launder a --force adoption into a recorded fact, or the
  // adopt guard would accept this id from either host forever after.
  const recorded = existing?.hostnames ?? [];
  const hostnames =
    recorded.length > 0 && !recorded.includes(host) ? recorded : [...new Set([...recorded, host])];
  const roots = {
    ...existing?.roots,
    ...Object.fromEntries(sourceRoots.map((root) => [root.slug, root.path])),
  };
  const record: ArchiveMachine = {
    version: 1,
    id,
    label: getArchiveMachineLabel(),
    hostnames: [...hostnames].sort(),
    ...(Object.keys(roots).length > 0
      ? { roots: Object.fromEntries(Object.entries(roots).sort(([a], [b]) => (a < b ? -1 : 1))) }
      : {}),
  };
  const body = `${JSON.stringify(record, null, 2)}\n`;
  const file = join(repo, "machines", id, MACHINE_FILE);
  const current = await readFile(file, "utf8").catch(() => null);
  if (current === body) return false;
  await assertNoSymlinks(repo, file);
  await replaceFile(file, (temp) => writeFile(temp, body));
  return true;
}

/**
 * Variables that make git act on another repository, index, or object store
 * than the one in its working directory (from `git rev-parse --local-env-vars`,
 * plus the namespace; its `GIT_CONFIG*` entries stay, since containers use them
 * for `safe.directory`). They are set inside hooks and by some tools; inherited here,
 * they would commit raw transcripts into someone else's history.
 */
const GIT_LOCATION_VARS = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_QUARANTINE_PATH",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
]);

/** The one way this module runs git. */
async function runGit(
  repo: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !GIT_LOCATION_VARS.has(name.toUpperCase())),
  );
  const proc = Bun.spawn(["git", ...args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function git(repo: string, args: string[], check = true): Promise<string> {
  const { stdout, stderr, code } = await runGit(repo, args);
  if (check && code !== 0) throw new Error(stderr.trim() || `git ${args[0]} failed (${code})`);
  return stdout.trim();
}

async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch {
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(await canonicalPath(parent), basename(absolute));
  }
}

/** Whether an archive used before is missing right now, so a new one must not take its place. */
export async function usedArchiveIsMissing(repo: string): Promise<boolean> {
  return archivePathWasUsed(repo) && (await unavailableArchive(repo)) !== undefined;
}

/**
 * Create the repository on first use. One that was used before and is missing
 * now (an unplugged drive, an empty mount point) is refused unless `startNew`,
 * which only ever fills an empty or absent folder. `path` is the configured one,
 * the spelling its use is recorded under.
 */
async function ensureRepository(path: string, startNew = false): Promise<void> {
  if (await usedArchiveIsMissing(path)) {
    if (!startNew || missingArchive(path).kind !== "gone") throw new ArchiveMissingError(path);
  }
  // Private when new; a directory the user already made keeps its mode.
  await mkdir(path, { recursive: true, mode: 0o700 });
  // The archive must BE a repository root, never a directory inside some other
  // repository: committing there would write transcripts into that history.
  const { stdout, stderr } = await runGit(path, ["rev-parse", "--show-toplevel"]);
  const top = stdout.trim();
  if (top && (await canonicalPath(top)) === (await canonicalPath(path))) {
    if (startNew) {
      throw new Error(
        `${path} already holds an archive repository, so there is nothing to start anew. ` +
          "Run `cc-analyzer archive run` without --new.",
      );
    }
    return;
  }
  const entries = await readdir(path);
  if (entries.includes(".git") || (await unavailableArchive(path)) === undefined) {
    const why = entries.includes(".git")
      ? stderr.trim() || "its .git folder is damaged"
      : "its .git folder is missing";
    throw new Error(
      `the archive's Git repository cannot be used: ${path} (${why}).\n` +
        "Nothing was written. Sessions archived in it are still read.\n" +
        "Restore its .git folder from a backup or from a clone of the archive.\n" +
        START_ELSEWHERE,
    );
  }
  if (top) {
    throw new Error(
      `Archive path is inside another Git repository (${top}); choose a dedicated directory: ${path}`,
    );
  }
  if (entries.length > 0) {
    throw new Error(
      `Archive path is not an empty directory or Git repository: ${path}\n${START_ELSEWHERE}`,
    );
  }
  // Git writes objects 0444 by default, which would expose the 0600 transcripts
  // to other users whenever the archive directory itself is traversable.
  await git(path, ["init", "--quiet", "--shared=0600"]);
}

class SymlinkRefused extends Error {
  constructor(readonly path: string) {
    super(`Refusing to write through a symbolic link in the archive: ${path}`);
  }
}

/**
 * Temp files sit beside their destination (so the rename is atomic) as
 * `.<name>.<pid>.tmp`; `project-aliases.ts` uses the same shape. One left behind
 * by a killed run is removed by the next, before it can be committed.
 */
const TEMP_NAME = /(^|\/)\.[^/]+\.\d+\.tmp$/;

/** Fill a temp file with `write`, then rename it over `destination`. */
async function replaceFile(
  destination: string,
  write: (temp: string) => Promise<unknown>,
): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const temp = join(dirname(destination), `.${basename(destination)}.${process.pid}.tmp`);
  try {
    await write(temp);
    await rename(temp, destination);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Refuse a destination whose existing components under `repo` include a symlink. */
async function assertNoSymlinks(repo: string, destination: string): Promise<void> {
  const parts = relative(repo, destination).split(sep).filter(Boolean);
  let current = repo;
  for (const part of parts) {
    current = join(current, part);
    const info = await lstat(current).catch(() => null);
    if (!info) return; // nothing deeper exists yet
    if (info.isSymbolicLink()) throw new SymlinkRefused(current);
  }
}

/** Streaming byte comparison that stops at the first difference. */
async function sameContents(a: string, b: string): Promise<boolean> {
  const readerA = Bun.file(a).stream().getReader();
  const readerB = Bun.file(b).stream().getReader();
  let bufA: Uint8Array = new Uint8Array(0);
  let bufB: Uint8Array = new Uint8Array(0);
  let doneA = false;
  let doneB = false;
  try {
    for (;;) {
      if (bufA.length === 0 && !doneA) {
        const r = await readerA.read();
        if (r.done) doneA = true;
        else bufA = r.value;
        continue;
      }
      if (bufB.length === 0 && !doneB) {
        const r = await readerB.read();
        if (r.done) doneB = true;
        else bufB = r.value;
        continue;
      }
      if (bufA.length === 0 || bufB.length === 0) return bufA.length === 0 && bufB.length === 0;
      const n = Math.min(bufA.length, bufB.length);
      for (let i = 0; i < n; i++) if (bufA[i] !== bufB[i]) return false;
      bufA = bufA.subarray(n);
      bufB = bufB.subarray(n);
    }
  } finally {
    await Promise.all([readerA.cancel().catch(() => {}), readerB.cancel().catch(() => {})]);
  }
}

type CopyOutcome = "copied" | "unchanged" | "kept";

/**
 * Copy `source` over `destination` unless that would lose data. When the
 * source is a truncated version of an already-archived file (smaller, and a
 * prefix by the same tail-window test the indexer's redundancy rule uses) the
 * archived file is kept: the working-tree copy is what the index reads, and
 * Git history holding the old content does not help it. A source that merely
 * differs (diverged) is still copied; history retains what it replaces.
 */
async function copyIfChanged(
  source: string,
  destination: string,
  repo?: string,
): Promise<CopyOutcome> {
  if (repo) await assertNoSymlinks(repo, destination);
  const sourceStat = await stat(source);
  const destinationStat = await stat(destination).catch(() => null);
  if (destinationStat?.size === sourceStat.size && (await sameContents(source, destination))) {
    return "unchanged";
  }
  if (destinationStat && destinationStat.size > sourceStat.size) {
    if (await fileCoveredBy(source, destination)) return "kept";
  }
  await replaceFile(destination, async (temp) => {
    await copyFile(source, temp);
    await utimes(temp, sourceStat.atime, sourceStat.mtime);
  });
  return "copied";
}

async function copySession(
  info: SessionInfo,
  repo: string,
  machineId: string,
): Promise<{
  changed: boolean;
  kept: boolean;
  refused: string[];
  failed: { path: string; message: string }[];
}> {
  const projectName = basename(dirname(info.path));
  const sourceRootSlug = info.projectId.slice(0, info.projectId.indexOf("~"));
  const sessionId = basename(info.path, ".jsonl");
  const sessionDir = join(
    repo,
    "machines",
    machineId,
    "roots",
    sourceRootSlug,
    "projects",
    projectName,
  );
  let changed = false;
  let kept = false;
  const refused: string[] = [];
  const failed: { path: string; message: string }[] = [];
  const copy = async (source: string, destination: string) => {
    try {
      const outcome = await copyIfChanged(source, destination, repo);
      if (outcome === "copied") changed = true;
      if (outcome === "kept") kept = true;
    } catch (error) {
      // One bad file must not cost the rest of the batch its backup: skip it
      // and report it. A symlinked destination is never followed.
      if (error instanceof SymlinkRefused) refused.push(error.path);
      // Deleted since it was listed (Claude Code's own cleanup): nothing left to copy.
      else if (await isGone(source)) return;
      else {
        const message = error instanceof Error ? error.message : String(error);
        failed.push({ path: source, message });
      }
    }
  };
  if (info.parentExists) await copy(info.path, join(sessionDir, `${sessionId}.jsonl`));
  for (const source of info.subagentPaths) {
    const name = basename(source);
    await copy(source, join(sessionDir, sessionId, "subagents", name));
    const meta = join(dirname(source), `${basename(source, ".jsonl")}.meta.json`);
    if (await Bun.file(meta).exists()) {
      await copy(meta, join(sessionDir, sessionId, "subagents", basename(meta)));
    }
  }
  return { changed, kept, refused, failed };
}

async function isGone(path: string): Promise<boolean> {
  return await stat(path).then(
    () => false,
    (error) => (error as NodeJS.ErrnoException).code === "ENOENT",
  );
}

/**
 * Keep every byte as Claude Code wrote it, whatever the user's Git config says
 * (`core.autocrlf` on Windows, LFS or other filters set globally). A rewritten
 * copy no longer matches its live session, and both would be counted.
 */
const ATTRIBUTES_FILE = ".gitattributes";
const ATTRIBUTES_BODY = "* -text -filter -ident -working-tree-encoding\n";

/** Write `.gitattributes` when the repository has none (one that exists is the user's). */
async function ensureAttributes(repo: string): Promise<void> {
  const file = join(repo, ATTRIBUTES_FILE);
  if (await lstat(file).catch(() => null)) return;
  await replaceFile(file, (temp) => writeFile(temp, ATTRIBUTES_BODY));
}

/**
 * Refuse a repository with changes this tool did not make, and return the ones
 * it did: a run killed (or whose commit failed) between copying and committing
 * leaves its own additions under `machines/<own id>/`. Refusing those would
 * stop every later backup, so the next run simply commits them.
 *
 * What is never adopted: a deletion or conflict (a run only adds and rewrites
 * files) and this computer's alias file, which people may have edited by hand.
 */
async function requireCleanRepository(repo: string, machineId?: string): Promise<string[]> {
  // -z: paths arrive unquoted. `--no-renames`: every entry is one path.
  const { stdout, stderr, code } = await runGit(repo, [
    "status",
    "--porcelain",
    "-z",
    "--no-renames",
    "--untracked-files=all",
    // A global `*.tmp` ignore rule would hide our temp files here, while the
    // forced `git add` would still commit them.
    "--ignored=matching",
  ]);
  if (code !== 0) throw new Error(stderr.trim() || `git status failed (${code})`);
  const own = machineId ? `machines/${machineId}/` : undefined;
  const leftovers: string[] = [];
  const foreign: string[] = [];
  for (const entry of stdout.split("\0").filter(Boolean)) {
    const state = entry.slice(0, 2);
    const path = entry.slice(3);
    const isOwn = own !== undefined && path.startsWith(own);
    if (/^(\?\?|!!)$/.test(state) && TEMP_NAME.test(path) && (isOwn || !path.includes("/"))) {
      await rm(join(repo, path), { force: true });
    } else if (state === "!!") {
      // Ignored files are the user's business.
    } else if (
      /^(\?\?|[ AM][ M])$/.test(state) &&
      ((isOwn && path !== `${own}${PROJECT_ALIASES_FILE}`) ||
        (path === ATTRIBUTES_FILE &&
          (await readFile(join(repo, path), "utf8").catch(() => null)) === ATTRIBUTES_BODY))
    ) {
      leftovers.push(path);
    } else {
      foreign.push(path);
    }
  }
  if (foreign.length > 0) {
    const more =
      foreign.length > MAX_LISTED ? `\n  ... and ${foreign.length - MAX_LISTED} more` : "";
    throw new Error(
      "Archive repository has uncommitted changes; commit or restore them before archiving " +
        `(git -C ${repo} status):\n` +
        foreign
          .slice(0, MAX_LISTED)
          .map((path) => `  ${path}`)
          .join("\n") +
        more,
    );
  }
  return leftovers;
}

/** Commit `paths` (relative to the repository). Returns false when nothing in them changed. */
async function commitArchiveFiles(
  repo: string,
  paths: string[],
  message: string,
): Promise<boolean> {
  await git(repo, ["add", "--force", "--", ...paths]);
  if ((await runGit(repo, ["diff", "--cached", "--quiet"])).code === 0) return false;
  await git(repo, [
    "-c",
    "user.name=cc-analyzer",
    "-c",
    "user.email=cc-analyzer@localhost",
    // The user's signing setup and hooks are for the user's commits: an
    // unattended machine commit must not fail or hang on them.
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--quiet",
    "-m",
    message,
    "--",
  ]);
  return true;
}

/** How long to wait for another cc-analyzer process that is writing the archive. */
const ARCHIVE_LOCK_WAIT_MS = 10 * 60 * 1000;

export interface ArchiveOptions {
  /** Called once when another process holds the archive and this one has to wait. */
  onWait?: () => void;
  /** Start a new, empty archive where one used before is missing (`archive run --new`). */
  startNew?: boolean;
}

/**
 * One archive writer at a time on this computer. Without it a second run sees
 * the first one's copied-but-uncommitted files.
 */
async function withArchiveLock<T>(options: ArchiveOptions, run: () => Promise<T>): Promise<T> {
  const release = await acquireLock(
    join(stateDir(), "archive.lock"),
    ARCHIVE_LOCK_WAIT_MS,
    options.onWait,
  );
  if (!release) throw new Error("Another cc-analyzer process is still writing the archive.");
  try {
    return await run();
  } finally {
    release();
  }
}

/**
 * Copy discovered raw session trees into a dedicated archive repository and
 * create one local Git commit for the batch. Remote pushes are never performed.
 */
export async function archiveSessions(
  roots: ClaudeRoot[],
  options: ArchiveOptions = {},
): Promise<ArchiveResult> {
  return await withArchiveLock(options, () => archiveSessionsLocked(roots, options.startNew));
}

async function archiveSessionsLocked(
  roots: ClaudeRoot[],
  startNew = false,
): Promise<ArchiveResult> {
  const configuredPath = getArchivePath();
  if (!configuredPath)
    throw new Error("No archive repository configured. Run `cc-analyzer archive set <path>`.");
  const repo = resolve(configuredPath);
  const canonicalRepo = await canonicalPath(repo);
  for (const root of roots) {
    const source = await canonicalPath(root.path);
    if (
      canonicalRepo === source ||
      canonicalRepo.startsWith(`${source}${sep}`) ||
      source.startsWith(`${canonicalRepo}${sep}`)
    ) {
      throw new Error(`Archive repository must not overlap a Claude data directory: ${repo}`);
    }
  }
  await ensureRepository(repo, startNew);
  const leftovers = await requireCleanRepository(repo, readStoredArchiveMachineId());
  let machine = await resolveArchiveMachine(repo);
  if (machine.source === "unidentified") {
    // Archiving writes raw transcripts into permanent history: never guess.
    // Decided from the repository, not the parsed machine list: a non-UUID or
    // not-yet-materialised `machines/` must not read as "nothing to confuse".
    if (machine.candidates.length > 0 || (await archiveHasHistory(repo))) {
      throw new ArchiveIdentityError(
        `Refusing to archive: ${describeUnresolvedMachine(machine).join("\n")}`,
      );
    }
    // Genuinely first run: nothing in the archive to be confused with.
    setArchiveMachineId(machine.id);
    machine = { id: machine.id, source: "local", candidates: [] };
  }
  const machineId = machine.id;
  await ensureAttributes(repo);
  await writeMachineRecord(repo, machineId, hostname(), roots);
  const sessions = await listAllSessions(roots);
  let copied = 0;
  let unchanged = 0;
  let notUpdated = 0;
  const refused: string[] = [];
  const failed: { path: string; message: string }[] = [];
  for (const session of sessions) {
    const outcome = await copySession(session, repo, machineId);
    refused.push(...outcome.refused);
    failed.push(...outcome.failed);
    if (outcome.changed) copied++;
    else if (outcome.refused.length + outcome.failed.length === 0) unchanged++;
    if (outcome.kept) notUpdated++;
  }
  const committed = await commitArchiveFiles(
    repo,
    [`machines/${machineId}`, ATTRIBUTES_FILE],
    copied > 0
      ? `Archive ${copied} session${copied === 1 ? "" : "s"}`
      : leftovers.length > 0
        ? "Archive files from an interrupted run"
        : "Update archive machine metadata",
  );
  recordArchivePathUsed(repo);
  return {
    copied,
    unchanged,
    notUpdated,
    committed,
    ...(refused.length > 0 ? { refused } : {}),
    ...(failed.length > 0 ? { failed } : {}),
    roots: (await listArchiveRoots(repo)).map((root) => root.path),
    machine,
  };
}

/**
 * The archive repository when other users of this computer can enter it. New
 * ones are created private; one that already existed is the user's, so its mode
 * is reported, not changed.
 */
export async function looseArchiveDirectory(repo = getArchivePath()): Promise<string | undefined> {
  if (!repo) return undefined;
  const info = await stat(repo).catch(() => null);
  return info && isLooseMode(info.mode) ? repo : undefined;
}

/** List the effective aliases (last writer wins per path across all computers' files). */
export async function listProjectAliases(): Promise<[string, string][]> {
  const { byPath } = await readProjectAliases();
  return [...byPath].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Add/update an alias, or remove one with `alias === undefined`, and commit it
 * locally. Writes ONLY this computer's `machines/<id>/project-aliases.json`
 * (removal is a tombstone), so two computers can never edit the same file and
 * Git cannot report a conflict. Each entry is stamped
 * `max(Date.now(), highest updatedAt already known for the path + 1)`: an edit
 * made now beats everything this computer can see even if its clock is behind
 * another machine's. Clocks that disagree can still make two genuinely
 * concurrent edits resolve either way, but identically on every computer.
 */
export async function setProjectAlias(
  path: string,
  alias: string | undefined,
  options: ArchiveOptions = {},
): Promise<boolean> {
  const configuredPath = getArchivePath();
  if (!configuredPath)
    throw new Error("No archive repository configured. Run `cc-analyzer archive set <path>`.");
  const repo = resolve(configuredPath);
  const key = normalizeAliasPath(path);
  if (!key || !(key.startsWith("/") || /^[A-Za-z]:\//.test(key))) {
    throw new Error("Project path must be an absolute working-directory path.");
  }
  const value = alias?.trim();
  if (alias !== undefined && !value) throw new Error("Project alias must not be empty.");
  // Identity is checked before ensureRepository so a failed edit on a fresh
  // path does not leave an empty `git init`-ed repository behind.
  const machineId = readStoredArchiveMachineId();
  if (!machineId) {
    throw new Error(
      "this computer has no recorded identity, and alias edits are stored per computer. " +
        "If this computer already appears in the archive, adopt its id:\n" +
        "  cc-analyzer archive machine adopt <id>\n" +
        "Otherwise, if it is new:\n" +
        "  cc-analyzer archive machine keep\n" +
        "(`cc-analyzer archive run` records an identity on a first run.)",
    );
  }
  return await withArchiveLock(options, () => commitProjectAlias(repo, machineId, key, value));
}

/** The locked half of `setProjectAlias`; `value` undefined removes the alias. */
async function commitProjectAlias(
  repo: string,
  machineId: string,
  key: string,
  value: string | undefined,
): Promise<boolean> {
  await ensureRepository(repo);
  // What an interrupted `archive run` left behind blocks nothing here either.
  await requireCleanRepository(repo, machineId);
  const sources = await readAliasSources(repo);
  const winner = mergeAliasSources(sources).get(key);
  if (value ? winner?.label === value : winner?.label === undefined) return false;
  const own = new Map(sources.find((s) => s.machineId === machineId)?.entries);
  const updatedAt = Math.max(Date.now(), (winner?.updatedAt ?? -1) + 1);
  if (updatedAt > MAX_ALIAS_UPDATED_AT) {
    // Refuse before writing anything: a stamp above the ceiling would make our
    // own file unreadable on every computer that pulls it.
    const holder = winner?.machineId
      ? `machines/${winner.machineId}/${PROJECT_ALIASES_FILE}`
      : PROJECT_ALIASES_FILE;
    throw new Error(
      `Cannot edit the alias for '${key}': ${holder} holds an entry with updatedAt ` +
        `${winner?.updatedAt}, so a newer edit would exceed the maximum ${MAX_ALIAS_UPDATED_AT}. ` +
        "Edit or remove that entry in that file, commit it, and try again.",
    );
  }
  own.set(key, { ...(value ? { label: value } : {}), updatedAt });
  const aliasFile = join(repo, "machines", machineId, PROJECT_ALIASES_FILE);
  await assertNoSymlinks(repo, aliasFile);
  const before = await readFile(aliasFile).catch(() => null);
  await writeMachineAliases(own, machineId, repo);
  try {
    // The identity record travels in the same commit: a `machines/<id>/` holding
    // only an alias file would look unidentified to other computers, which could
    // then adopt a live computer's id.
    await writeMachineRecord(repo, machineId, hostname());
    const relativeDir = `machines/${machineId}`;
    await commitArchiveFiles(
      repo,
      [`${relativeDir}/${PROJECT_ALIASES_FILE}`, `${relativeDir}/${MACHINE_FILE}`],
      value ? `Set project alias: ${value}` : "Remove project alias",
    );
  } catch (error) {
    // An uncommitted alias edit is refused by every later run (it could be a
    // hand edit), so a failed commit must not leave one behind.
    await runGit(repo, [
      "rm",
      "--cached",
      "--quiet",
      "--force",
      "--ignore-unmatch",
      "--",
      aliasFile,
    ]);
    if (before) {
      await replaceFile(aliasFile, (temp) => writeFile(temp, before));
      await runGit(repo, ["add", "--force", "--", aliasFile]);
    } else await rm(aliasFile, { force: true });
    throw error;
  }
  return true;
}

/** `<repo>/machines`: the parent of everything indexed from the archive. */
export function archiveMachinesDir(repo: string): string {
  return join(repo, "machines");
}

/** Whether `dir` (a row's `claude_dir`) is a root some archive repository holds. */
export function isArchivedRootDir(dir: string): boolean {
  const [slug, roots, machine, machines] = dir.split(sep).reverse();
  return (
    Boolean(slug) &&
    roots === "roots" &&
    machines === "machines" &&
    ARCHIVE_MACHINE_ID_PATTERN.test(machine ?? "")
  );
}

/**
 * The configured archive repository when it cannot be read right now, undefined
 * when it can or none is configured. Only what an archive holds proves that it
 * is there: a machine's directory, or a repository in which none was ever
 * committed (a fresh one, a clone of an empty one). A `.DS_Store` on an
 * unmounted drive's mount point does not, nor does a clone that is not checked
 * out yet. A damaged `.git` is no reason to stop reading the files beside it;
 * writing refuses it (`ensureRepository`). Callers then keep the rows indexed from it and the
 * aliases stored in it, as for an unreadable Claude root, instead of failing.
 */
export async function unavailableArchive(repo = getArchivePath()): Promise<string | undefined> {
  if (!repo) return undefined;
  try {
    const entries = await readdir(repo);
    const machines = entries.includes("machines") ? await readdir(archiveMachinesDir(repo)) : [];
    if (machines.some((name) => ARCHIVE_MACHINE_ID_PATTERN.test(name))) return undefined;
    if (!entries.includes(".git")) return repo;
    if (machines.length > 0) return undefined;
    // 1: a readable repository with no such path (or no commit at all).
    const args = ["rev-parse", "--verify", "--quiet", "HEAD:machines"];
    return (await runGit(repo, args)).code === 1 ? undefined : repo;
  } catch {
    return repo;
  }
}

/**
 * The warning for `unavailableArchive`, shared by every surface. `rowsKept` says
 * whether the index still holds what came from the archive (`holdsArchiveRows`):
 * after a schema change or a deleted index there is nothing to keep. Leave it
 * out where the index is not what is being shown.
 */
export function unavailableArchiveWarning(repo: string, rowsKept?: boolean): string {
  const effect =
    rowsKept === undefined
      ? ""
      : rowsKept
        ? "Sessions and aliases already indexed from it are kept as they are. "
        : "The index holds nothing from it, so sessions and aliases that exist only there are " +
          "missing from the numbers until it is back. ";
  const { what, advice } = missingArchive(repo);
  return (
    `the archive repository is not available: ${what}. ${effect}${advice.join(" ")} ` +
    "To stop using it: `cc-analyzer archive unset`."
  );
}

/**
 * Build stable archive roots in Claude's normal on-disk layout.
 *
 * Every machine's every root is returned: which computer is "this one" decides
 * only which project a root's sessions belong to (`archiveRoot`), never whether
 * they are read. A backup copy of a session that still exists live is dropped
 * per session by `dedupeSessions` (discover.ts), so an identity mistake can
 * never hide a session. An unavailable repository yields none; see
 * `unavailableArchive` for what callers must then keep.
 */
export async function listArchiveRoots(
  repo = getArchivePath(),
  /** The live roots in effect, which this computer's own archived roots join. */
  liveRoots: ClaudeRoot[] = claudeRoots(),
): Promise<ClaudeRoot[]> {
  if (!repo) return [];
  const machinesDir = archiveMachinesDir(repo);
  // Filtered by the SAME pattern `listArchiveMachineEntries` uses. The two must
  // stay in sync: a directory identity cannot see must not be discoverable
  // either, or it becomes a second set of session rows that no surface warns
  // about (identity reports zero candidates, so nothing can be adopted).
  const machines = (await readdir(machinesDir).catch(() => [] as string[])).filter((d) =>
    ARCHIVE_MACHINE_ID_PATTERN.test(d),
  );
  const roots: ClaudeRoot[] = [];
  const own = readStoredArchiveMachineId();
  for (const machine of machines.sort()) {
    const rootsDir = join(machinesDir, machine, "roots");
    const sourceRoots = await readdir(rootsDir).catch(() => []);
    for (const sourceRoot of sourceRoots.sort()) {
      const path = join(rootsDir, sourceRoot);
      const projects = await stat(join(path, "projects")).catch(() => null);
      if (!projects?.isDirectory()) continue;
      roots.push(archiveRoot(path, machine, sourceRoot, own, liveRoots));
    }
  }
  const names = await archiveRootNames(repo, roots);
  return roots.map((root) => ({ ...root, name: names.get(root.path) }));
}

/**
 * How an archived root is identified. THE RULE: a root of this computer (its
 * recorded id, never a guess) whose slug is a configured live root's holds that
 * root's projects, so a project stays one project when Claude Code's cleanup
 * leaves its old sessions only in the archive. Everything else is a root of its
 * own: another computer's, one no longer configured here, or any while this
 * computer's identity is unresolved.
 */
function archiveRoot(
  path: string,
  machine: string,
  sourceSlug: string,
  own: string | undefined,
  liveRoots: readonly ClaudeRoot[],
): ClaudeRoot {
  const slug = `archive-${machine}-${sourceSlug}`;
  const live = machine === own ? liveRoots.find((root) => root.slug === sourceSlug) : undefined;
  return live
    ? { path, slug: live.slug, source: "archive", projectRoot: live.path, archiveSlug: slug }
    : { path, slug, source: "archive" };
}

/**
 * `archiveRoot` for the `claude_dir` of an indexed row, without reading the
 * archive: rows kept while it is unavailable still follow the identity and the
 * configured roots. Undefined when `dir` is not an archived root of `repo`.
 */
export function archiveRootOfRow(
  dir: string,
  repo: string,
  liveRoots: readonly ClaudeRoot[],
): ClaudeRoot | undefined {
  const [machine, roots, slug, ...rest] = relative(archiveMachinesDir(repo), dir).split(sep);
  if (!machine || roots !== "roots" || !slug || rest.length > 0) return undefined;
  if (!ARCHIVE_MACHINE_ID_PATTERN.test(machine)) return undefined;
  return archiveRoot(dir, machine, slug, readStoredArchiveMachineId(), liveRoots);
}

/**
 * A readable, unique name per archived root: the computer's label (else its
 * hostname) and the directory it was copied from ("desk: work/.claude"). Ids
 * appear only where a record is missing or two computers share a label.
 */
async function archiveRootNames(
  repo: string,
  roots: readonly ClaudeRoot[],
): Promise<Map<string, string>> {
  const machines = (await listArchiveMachineEntries(repo)).map((m) => {
    const label = m.label !== undefined && m.label !== m.id ? m.label : m.hostnames[0];
    return { ...m, who: singleLine(label ?? "").trim() || `computer ${m.id.slice(0, 8)}` };
  });
  const names = new Map<string, string>();
  for (const m of machines) {
    const shared = machines.some((o) => o !== m && o.who.toLowerCase() === m.who.toLowerCase());
    const who = shared ? `${m.who} ${m.id.slice(0, 8)}` : m.who;
    const own = roots.filter((root) => dirname(dirname(root.path)).endsWith(`${sep}${m.id}`));
    const sources = own.map((root) => m.roots?.[basename(root.path)]);
    const known = sources.filter((s): s is string => s !== undefined);
    own.forEach((root, i) => {
      const source = sources[i];
      const what =
        source !== undefined
          ? singleLine(rootTag(source, known))
          : own.length > 1
            ? basename(root.path)
            : undefined;
      names.set(root.path, what === undefined ? who : `${who}: ${what}`);
    });
  }
  return names;
}
