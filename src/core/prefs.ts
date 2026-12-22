import { readFileSync, renameSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { DEFAULT_ANALYSIS_MODEL, isValidModel } from "./claude-handoff.ts";
import type { CostBasis } from "./cost-framing.ts";
import { archiveMachineIdPath, prefsConfigPath } from "./paths.ts";
import { writeStateFile } from "./state-files.ts";

/**
 * Small, general cc-analyzer preferences — same persistence pattern as
 * `telemetry.ts`: a tolerant JSON file in the tool's own state dir, never
 * `~/.claude`. One preference lives here today (`costBasis`); the shape is a
 * plain record so a future preference can be added without migrating this
 * one.
 */

interface PrefsConfig {
  costBasis?: CostBasis;
  claudeDirs?: string[];
  analysisModel?: string;
  archivePath?: string;
  archiveWrittenPath?: string;
  archiveUsedPaths?: string[];
  archiveDuringIndex?: boolean;
  archiveMachineLabel?: string;
  [key: string]: unknown;
}

type ConfigRead = { cfg: PrefsConfig; problem?: undefined } | { cfg?: undefined; problem: string };

function loadConfig(): ConfigRead {
  let text: string;
  try {
    text = readFileSync(prefsConfigPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { cfg: {} };
    return { problem: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { cfg: parsed as PrefsConfig };
    }
  } catch {}
  return { problem: "it is not a valid JSON object" };
}

/** Files already warned about: every getter reads the file, one warning is enough. */
const warnedAbout = new Set<string>();

function readConfig(): PrefsConfig {
  const { cfg, problem } = loadConfig();
  if (cfg) return cfg;
  const path = prefsConfigPath();
  if (!warnedAbout.has(path)) {
    warnedAbout.add(path);
    console.error(
      `warning: cannot use ${path} (${problem}); every setting in it reads as its default. ` +
        "Fix the file, or set your preferences again.",
    );
  }
  return {};
}

/**
 * Why prefs.json cannot be used, if it exists and cannot. Indexing refuses on
 * it: with the configured Claude directories and archive unknown, the default
 * roots would win and every other root's rows would be deleted.
 */
export function prefsProblem(): string | undefined {
  return loadConfig().problem;
}

/**
 * Apply an edit to prefs.json, preserving every other key. Throws when it
 * cannot be saved, so no caller confirms a setting that did not persist. An
 * unparsable file is kept as `prefs.json.corrupt` rather than overwritten; one
 * that cannot even be read is left alone.
 */
function updateConfig(edit: (cfg: PrefsConfig) => void): void {
  const path = prefsConfigPath();
  const { cfg = {}, problem } = loadConfig();
  edit(cfg);
  try {
    if (problem !== undefined) {
      readFileSync(path); // unreadable (permissions): throws, and nothing is replaced
      renameSync(path, `${path}.corrupt`);
      console.error(`warning: the damaged ${path} was kept as ${path}.corrupt.`);
    }
    writeStateFile(path, JSON.stringify(cfg, null, 2));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not save the setting to ${path}: ${reason}`);
  }
}

/** Current cost-basis preference. Defaults to "api" (dollars read as a bill)
 *  when unset or unreadable — the correct default for API-key users, and the
 *  neutral "est. cost (API rates)" headline wording covers everyone else. */
export function getCostBasis(): CostBasis {
  return readConfig().costBasis === "subscription" ? "subscription" : "api";
}

/** Persist the cost-basis preference (`cc-analyzer cost-basis api|subscription`).
 *  Merge-tolerant: preserves any other keys already in prefs.json. */
export function setCostBasis(basis: CostBasis): void {
  updateConfig((cfg) => {
    cfg.costBasis = basis;
  });
}

/** Persisted default model for "Analyze with Claude Code" (the web dropdown and
 *  the TUI remember the last pick). Falls back to `DEFAULT_ANALYSIS_MODEL` when
 *  unset or when a stored value fails validation. The CLI `--model` flag
 *  overrides this per-invocation. */
export function getAnalysisModel(): string {
  const model = readConfig().analysisModel;
  return typeof model === "string" && isValidModel(model) ? model : DEFAULT_ANALYSIS_MODEL;
}

/** Persist the analysis model default. Merge-tolerant, like `setCostBasis`. */
export function setAnalysisModel(model: string): void {
  updateConfig((cfg) => {
    cfg.analysisModel = model;
  });
}

/**
 * Claude data directories persisted by `cc-analyzer claude-dir`. Empty means
 * unset — resolution then falls through to `CLAUDE_CONFIG_DIR` and `~/.claude`.
 *
 * `claude-roots.ts` calls this at resolution time — it imports this module,
 * which is why root resolution lives there rather than in `paths.ts` (this
 * module reads `paths.ts` for its own location, so the two would cycle).
 */
export function getClaudeDirs(): string[] {
  const dirs = readConfig().claudeDirs;
  if (!Array.isArray(dirs)) return [];
  return dirs.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
}

/** Persist the Claude data directories. An empty list clears the preference. */
export function setClaudeDirs(dirs: string[]): void {
  updateConfig((cfg) => {
    if (dirs.length === 0) delete cfg.claudeDirs;
    else cfg.claudeDirs = dirs;
  });
}

/** Configured local Git repository used for raw transcript backups. */
export function getArchivePath(): string | undefined {
  const path = readConfig().archivePath;
  return typeof path === "string" && path.trim() ? path : undefined;
}

/** Set or clear the raw session archive repository path. */
export function setArchivePath(path: string | undefined): void {
  updateConfig((cfg) => {
    // From here on use is recorded, so an empty list means "never used" for any
    // other path. A path configured before that (0.28 and older) counts as used
    // when this computer has an archive identity.
    if (usedPathsIn(cfg) === undefined) {
      const previous = typeof cfg.archivePath === "string" ? cfg.archivePath : undefined;
      cfg.archiveUsedPaths = previous && readStoredArchiveMachineId() ? [previous] : [];
    }
    if (path) cfg.archivePath = path;
    else delete cfg.archivePath;
  });
}

/** `archiveWrittenPath` is the single path versions up to 0.28 recorded. */
function usedPathsIn(cfg: PrefsConfig): string[] | undefined {
  const { archiveUsedPaths: list, archiveWrittenPath: last } = cfg;
  if (!Array.isArray(list) && typeof last !== "string") return undefined;
  const paths = [...(Array.isArray(list) ? list : []), last];
  return [...new Set(paths.filter((p) => typeof p === "string").map((p) => resolve(p)))];
}

/**
 * Whether an archive was ever written to or read from `path` on this computer.
 * It is what tells "configured but never created" from "exists, but is not
 * mounted right now". It outlives `archive unset` and `archive set <other>`.
 */
export function archivePathWasUsed(path: string): boolean {
  // Versions that did not record it left only the machine id.
  const used = usedPathsIn(readConfig());
  return used ? used.includes(resolve(path)) : readStoredArchiveMachineId() !== undefined;
}

export function recordArchivePathUsed(path: string): void {
  if (usedPathsIn(readConfig())?.includes(resolve(path))) return;
  updateConfig((cfg) => {
    cfg.archiveUsedPaths = [...(usedPathsIn(cfg) ?? []), path];
  });
}

/** Whether ordinary index refreshes also snapshot and commit current sessions. */
export function getArchiveDuringIndex(): boolean {
  return readConfig().archiveDuringIndex === true;
}

export function setArchiveDuringIndex(enabled: boolean): void {
  updateConfig((cfg) => {
    cfg.archiveDuringIndex = enabled;
  });
}

/** Human label for this computer in the archive; display-only, defaults to the hostname. */
export function getArchiveMachineLabel(): string {
  const label = readConfig().archiveMachineLabel;
  return typeof label === "string" && label.trim() ? label.trim() : hostname();
}

/** Set or clear (undefined) the archive machine label. */
export function setArchiveMachineLabel(label: string | undefined): void {
  const value = label?.trim();
  updateConfig((cfg) => {
    if (value) cfg.archiveMachineLabel = value;
    else delete cfg.archiveMachineLabel;
  });
}

export const ARCHIVE_MACHINE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The persisted machine id when the local state file holds a valid one. */
export function readStoredArchiveMachineId(): string | undefined {
  try {
    const existing = readFileSync(archiveMachineIdPath(), "utf8").trim();
    return ARCHIVE_MACHINE_ID_PATTERN.test(existing) ? existing : undefined;
  } catch {
    return undefined;
  }
}

/** Persist an explicit machine id (adopting an identity found in the archive). */
export function setArchiveMachineId(id: string): void {
  writeStateFile(archiveMachineIdPath(), `${id}\n`);
}
