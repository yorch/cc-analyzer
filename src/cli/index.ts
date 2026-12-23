#!/usr/bin/env bun
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";

import { analyzeSession, type SessionAnalysis } from "../core/analyze.ts";
import {
  adoptArchiveMachine,
  archiveHasHistory,
  archiveIncompleteLines,
  archiveSessions,
  describeUnresolvedMachine,
  keepArchiveMachine,
  listArchiveMachineEntries,
  listArchiveRoots,
  listProjectAliases,
  looseArchiveDirectory,
  missingArchive,
  resolveArchiveMachine,
  setProjectAlias,
  unavailableArchive,
  unavailableArchiveWarning,
  warnIfUnresolvedMachine,
} from "../core/archive.ts";
import {
  CLAUDE_NOT_FOUND_MESSAGE,
  isValidModel,
  resolveClaudeBinary,
  runClaudeAnalysis,
  stopClaudeRuns,
} from "../core/claude-handoff.ts";
import {
  type ClaudeRootSource,
  claudeRoots,
  expandPath,
  persistentClaudeRoots,
  projectsDirOf,
  setClaudeRootsOverride,
  splitRootList,
} from "../core/claude-roots.ts";
import {
  indexErrorMessage,
  isDamaged,
  needsRebuild,
  openDb,
  replaceIfDamaged,
} from "../core/db.ts";
import {
  buildDigestMarkdown,
  futureWeekError,
  isDayString,
  withoutRenderAids,
} from "../core/digest.ts";
import { buildRedactedDigest, buildWeeklyDigest } from "../core/digest-signals.ts";
import {
  findProject,
  findSessionsById,
  listProjects,
  listSessions,
  listSessionsIn,
  type ProjectInfo,
  type ProjectLookup,
  type SessionInfo,
  type SessionSource,
  scanSessions,
  sessionSourceAt,
  sessionTree,
} from "../core/discover.ts";
import { type EndingSignal, endingSignals, signalExitCode } from "../core/ending-signals.ts";
import {
  exportBundle,
  exportName,
  isSessionPath,
  parseFormats,
  parseScope,
  writeReportFile,
} from "../core/export.ts";
import { freeExportName } from "../core/export-target.ts";
import { INDEX_NEEDS_REBUILD, INDEX_WAIT_MESSAGE, reindexWarnings } from "../core/index-refresh.ts";
import { inspectIndexStatus, lastIndexScanAt } from "../core/index-status.ts";
import { reindex } from "../core/indexer.ts";
import { scanInventories } from "../core/inventory.ts";
import { parseSessionTree } from "../core/parser.ts";
import { indexDbPath } from "../core/paths.ts";
import { buildPortfolioDiagnostics } from "../core/portfolio-diagnostics.ts";
import { assemblePortfolioSignals } from "../core/portfolio-signals.ts";
import {
  archivePathWasUsed,
  getAnalysisModel,
  getArchiveDuringIndex,
  getArchiveMachineLabel,
  getArchivePath,
  getClaudeDirs,
  getCostBasis,
  readStoredArchiveMachineId,
  recordArchivePathUsed,
  setArchiveDuringIndex,
  setArchiveMachineLabel,
  setArchivePath,
  setClaudeDirs,
  setCostBasis,
} from "../core/prefs.ts";
import type { PricingTable } from "../core/pricing.ts";
import { loadPricing } from "../core/pricing-source.ts";
import { normalizeAliasPath, projectAliasId } from "../core/project-aliases.ts";
import { isPathRef, labelProjects } from "../core/project-labels.ts";
import {
  indexedProjectForPath,
  isIndexEmpty,
  knownProjectLabels,
  resolveIndexedProject,
  sessionRowById,
} from "../core/queries.ts";
import { TRANSCRIPT_MAX_ITEMS } from "../core/redact.ts";
import { compareVersions, fetchLatestVersion } from "../core/release.ts";
import {
  type SessionExportFormat,
  sessionExporter,
  sessionExportFilename,
} from "../core/session-export.ts";
import {
  evidenceText,
  inspectSessionHealth,
  type SessionHealthFinding,
  type SessionHealthReport,
} from "../core/session-health.ts";
import { sessionWhatIf } from "../core/session-insights.ts";
import { withTopSessions } from "../core/session-signal-query.ts";
import { buildSetupAudit } from "../core/setup-audit.ts";
import {
  analyticsRollup,
  buildPortfolioStats,
  cacheTtlSplit,
  concurrency,
  contextTax,
  localDayOfMs,
  parseCoverage,
  sessionCostRank,
  whatIfRepricing,
} from "../core/stats.ts";
import { FULL_EXPORT_NOTE, REDACTED_EXPORT_NOTE, SPLIT_EXPORT_NOTE } from "../core/stats-types.ts";
import {
  flushTelemetry,
  maybeShowFirstRunNotice,
  POSTER_COMMAND,
  runTelemetryPoster,
  setTelemetryEnabled,
  telemetryStatus,
  trackCommand,
} from "../core/telemetry.ts";
import {
  escapeJsonControls,
  singleLine,
  stripControl,
  terminalJson,
  terminalSafe,
} from "../core/terminal-text.ts";
import { buildTranscript } from "../core/transcript.ts";
import { type DownloadProgress, performUpdate } from "../core/update.ts";
import { maybeNotifyUpdate } from "../core/update-check.ts";
import { VERSION } from "../core/version.ts";
import {
  argumentError,
  COMMANDS,
  commandHelp,
  commandOverview,
  suggestCommand,
} from "./commands.ts";
import {
  colorEnabled,
  formatBytes,
  formatCount,
  formatRelativeTime,
  formatUSD,
  table,
  truncate,
} from "./format.ts";
import { knownLabelPairs } from "./known-labels.ts";
import {
  groupByAlias,
  indexedNames,
  lastActivity,
  listedProjects,
  readListingIndex,
  sessionAlias,
  typeableAlias,
  typeableIds,
} from "./listing.ts";
import {
  renderParseCoverageLine,
  renderPortfolioInsights,
  renderSessionSummary,
  renderSetupAudit,
  renderStats,
  renderWeeklyDigest,
} from "./render.ts";

const LIST_SEPARATOR = process.platform === "win32" ? ";" : ":";

const HELP = `cc-analyzer ${VERSION} — analyze Claude Code sessions

Usage:
  cc-analyzer                          Launch the interactive TUI
${commandOverview()}
  cc-analyzer help [<command>]         Show this, or a command's options
                                       (also: cc-analyzer <command> --help)

Global options:
  --claude-dir=<path>                  Read this Claude data dir for one invocation
                                       (repeatable, or a ${LIST_SEPARATOR}-separated list).
                                       Only for the commands that read session
                                       files directly: ${Object.entries(COMMANDS)
                                         .filter(([, spec]) => spec.claudeDirFlag)
                                         .map(([name]) => name)
                                         .join(", ")}.
                                       Use \`claude-dir set\` for the others.

Claude data directories:
  By default cc-analyzer reads ~/.claude, and honours CLAUDE_CONFIG_DIR when
  Claude Code has been relocated — a relocated install needs no configuration.
  To read somewhere else, or to analyze several directories together as one
  portfolio:

    cc-analyzer claude-dir set <path>     # or: add / remove / reset
    cc-analyzer index                     # the index mirrors the configured set

  Run \`cc-analyzer claude-dir\` to see which directories are in effect and why.

Telemetry:
  cc-analyzer reports anonymous, cookieless usage stats (no session content,
  paths, or personal data). Opt out with CC_ANALYZER_TELEMETRY=0, DO_NOT_TRACK,
  or \`cc-analyzer telemetry off\`.

Cost basis:
  Dollar figures are always tokens × API rates. "api" (default) reads that as
  a bill. "subscription" is for flat-plan (Pro/Max) users: the same numbers
  are framed as API-equivalent value, not money owed. Set with
  \`cc-analyzer cost-basis subscription\`.
`;

/** The unknown-command error, with the likely one: short, so it is not pushed off the screen. */
function unknownCommand(command: string): number {
  const likely = suggestCommand(command);
  console.error(
    `error: unknown command '${singleLine(command)}'.` +
      `${likely ? ` Did you mean \`${likely}\`?` : ""} \`cc-analyzer help\` lists the commands.`,
  );
  return 2;
}

function cmdTelemetry(action: string | undefined): number {
  switch (action) {
    case "on": {
      setTelemetryEnabled(true);
      // The environment outranks the setting: say what is in effect.
      const { enabled, reason } = telemetryStatus();
      console.log(
        enabled
          ? "Telemetry enabled. Thank you — this helps improve cc-analyzer."
          : `Setting saved, but telemetry is still OFF — ${reason}.`,
      );
      return 0;
    }
    case "off":
      setTelemetryEnabled(false);
      console.log("Telemetry disabled.");
      return 0;
    case "status": {
      const { enabled, reason } = telemetryStatus();
      console.log(`Telemetry is ${enabled ? "ON" : "OFF"} — ${reason}.`);
      return 0;
    }
    default:
      console.error("usage: cc-analyzer telemetry <on|off|status>");
      return 2;
  }
}

function cmdCostBasis(action: string | undefined): number {
  switch (action) {
    case "api":
    case "subscription":
      setCostBasis(action);
      console.log(
        action === "subscription"
          ? "Cost basis set to subscription. Dollar figures will read as API-equivalent " +
              "value, not a bill."
          : "Cost basis set to api. Dollar figures read as billed cost.",
      );
      return 0;
    case undefined: {
      const basis = getCostBasis();
      console.log(
        basis === "subscription"
          ? "Cost basis is subscription (dollar figures shown as API-equivalent value)."
          : "Cost basis is api (dollar figures shown as billed cost).",
      );
      return 0;
    }
    default:
      console.error("usage: cc-analyzer cost-basis [api|subscription]");
      return 2;
  }
}

/**
 * One line per configured root, for the `claude-dir` report and empty states.
 *
 * A root with no `projects/` directory is marked: that is the same condition
 * the indexer treats as "unreadable this scan", and it is the one thing worth
 * telling the user about — the rest is working by definition.
 */
function rootLines(): string[] {
  return claudeRoots().map((r) => {
    const missing = existsSync(projectsDirOf(r.path)) ? "" : " — no projects/ directory";
    return `  ${r.path}  (${ROOT_SOURCE_LABEL[r.source]})${missing}`;
  });
}

/** True when not one configured root holds a `projects/` directory. */
const noReadableRoot = (): boolean => !claudeRoots().some((r) => existsSync(projectsDirOf(r.path)));

const REBUILD_ADVICE = `${INDEX_NEEDS_REBUILD}. Run \`cc-analyzer index\` once.`;

/**
 * What to print when the index holds no sessions. Once a scan has run, "run
 * `index`" would send the user in a circle: the data directory is wrong or
 * empty, so say where cc-analyzer looked and how to point it elsewhere.
 */
function emptyIndexMessage(db: Database): string {
  if (needsRebuild(db)) return REBUILD_ADVICE;
  if (lastIndexScanAt(db) === null) return "Index is empty. Run `cc-analyzer index` first.";
  return `The index is empty: ${noSessionsFound()}`;
}

/** Where no session was found, and how to look somewhere else. */
const noSessionsFound = (): string =>
  `no sessions were found under:\n${rootLines().join("\n")}\n\n` +
  "Point cc-analyzer at another directory with `cc-analyzer claude-dir set <path>`, " +
  "then run `cc-analyzer index`.";

const ROOT_SOURCE_LABEL: Record<ClaudeRootSource, string> = {
  archive: "session archive",
  flag: "--claude-dir",
  env: "CC_ANALYZER_CLAUDE_DIR",
  prefs: "cc-analyzer claude-dir",
  "claude-code": "CLAUDE_CONFIG_DIR",
  default: "default",
};

const printWaiting = () => console.error(INDEX_WAIT_MESSAGE);

async function cmdArchive(
  action: string | undefined,
  operands: string[],
  force = false,
  startNew = false,
): Promise<number> {
  const operand = operands[0];
  if (startNew && action !== "run") {
    console.error("error: --new belongs to `cc-analyzer archive run --new`.");
    return 2;
  }
  if (action === undefined || action === "show") {
    console.log(`Archive repository: ${getArchivePath() ?? "(not configured)"}`);
    console.log(`Archive during index: ${getArchiveDuringIndex() ? "on" : "off"}`);
    console.log(
      "Archived transcripts are raw, sensitive data; Git does not encrypt them. Push is manual.",
    );
    const repo = getArchivePath();
    if (repo) {
      const unavailable = await unavailableArchive(repo);
      if (unavailable) console.error(`warning: ${unavailableArchiveWarning(unavailable)}`);
      const machines = await listArchiveMachineEntries(repo);
      const own = readStoredArchiveMachineId();
      if (machines.length > 0) {
        console.log("Machines in archive:");
        for (const m of machines) {
          const mark = m.id === own ? "  <- this computer" : "";
          console.log(
            m.identified
              ? `  ${m.label}  ${m.id}  ${m.hostnames.join(", ") || "(no hostnames)"}${mark}`
              : `  (unidentified)  ${m.id}  no machine.json yet; it is written when that computer next runs archive run${mark}`,
          );
        }
        if (own && !machines.some((m) => m.id === own))
          console.log(`This computer's id (${own}) has no directory in the archive yet.`);
      }
    }
    return 0;
  }
  if (action === "machine") {
    const sub = operands[0];
    if (sub === undefined) {
      const resolved = await resolveArchiveMachine();
      console.log(`Machine id: ${resolved.id}`);
      console.log(`Source: ${resolved.source}`);
      console.log(`Label: ${getArchiveMachineLabel()}`);
      console.log(`Hostname: ${hostname()}`);
      if (resolved.source === "unidentified") {
        if (resolved.candidates.length > 0) warnIfUnresolvedMachine(resolved);
        else if (!getArchivePath())
          console.log(
            "This id is not saved yet. Configure an archive first (`cc-analyzer archive set <path>`), then `cc-analyzer archive run` saves it.",
          );
        else if (await archiveHasHistory())
          for (const line of describeUnresolvedMachine(resolved)) console.log(line);
        else
          console.log(
            "This id is not saved yet. `cc-analyzer archive run` saves it, or run `cc-analyzer archive machine keep`.",
          );
      }
      return 0;
    }
    if (sub === "keep") {
      try {
        const kept = await keepArchiveMachine(undefined, { force });
        console.log(`Machine id: ${kept.id} (saved for this computer).`);
        if (kept.passedOver.length > 0) {
          console.log("Kept a NEW id, not any of the archived machines:");
          for (const m of kept.passedOver)
            console.log(`  ${m.id}  ${m.identified ? m.label : "(unidentified)"}`);
          console.log(
            "Those directories stay in the archive. If one of them is this computer, its " +
              "transcripts will be archived a second time under the new id. " +
              "Undo by adopting it: cc-analyzer archive machine adopt <id> --force.",
          );
        }
        return 0;
      } catch (error) {
        console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    }
    if (sub === "set") {
      const label = operands.slice(1).join(" ").trim();
      if (!label) {
        console.error("usage: cc-analyzer archive machine set <label>");
        return 2;
      }
      setArchiveMachineLabel(label);
      console.log(`Machine label set to ${label}. It is recorded on the next \`archive run\`.`);
      return 0;
    }
    if (sub === "adopt") {
      const id = operands[1]?.trim().toLowerCase();
      if (!id) {
        console.error("usage: cc-analyzer archive machine adopt <id> [--force]");
        return 2;
      }
      try {
        await adoptArchiveMachine(id, undefined, { force });
        console.log(`Adopted machine id ${id}.`);
        return 0;
      } catch (error) {
        console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    }
    console.error("usage: cc-analyzer archive machine [set <label>|adopt <id> [--force]|keep]");
    return 2;
  }
  if (action === "set") {
    if (!operand) {
      console.error("usage: cc-analyzer archive set <path>");
      return 2;
    }
    const path = expandPath(operand);
    setArchivePath(path);
    const missing = await unavailableArchive(path);
    // A folder that is not there yet is simply a new archive.
    if (missing && (archivePathWasUsed(path) || missingArchive(path).kind !== "gone")) {
      console.log(`Archive repository set to ${path}.`);
      console.error(`warning: ${unavailableArchiveWarning(path)}`);
      return 0;
    }
    // It holds something already: from here on its absence is not "never created".
    if (!missing) recordArchivePathUsed(path);
    const machine = await resolveArchiveMachine(path);
    if (machine.source === "unidentified" && (await archiveHasHistory(path))) {
      // `archive run` would refuse: this computer has to be named first.
      const [first, ...rest] = describeUnresolvedMachine(machine);
      console.log(`Archive repository set to ${path}.`);
      console.log([`Before \`cc-analyzer archive run\`: ${first}`, ...rest].join("\n"));
      return 0;
    }
    console.log(
      `Archive repository set to ${path}. Run \`cc-analyzer archive run\` to archive sessions.`,
    );
    return 0;
  }
  if (action === "unset") {
    const previous = getArchivePath();
    if (previous === undefined) {
      console.log("No archive repository is configured.");
      return 0;
    }
    setArchiveDuringIndex(false);
    setArchivePath(undefined);
    console.log(
      `Stopped using the archive repository ${previous}; its files were not touched. ` +
        "The next `cc-analyzer index` drops the sessions read only from it.",
    );
    return 0;
  }
  if (action === "index") {
    if (operand !== "on" && operand !== "off") {
      console.error("usage: cc-analyzer archive index <on|off>");
      return 2;
    }
    setArchiveDuringIndex(operand === "on");
    console.log(`Archiving during index is ${operand}.`);
    return 0;
  }
  if (action === "alias") {
    const operation = operands[0];
    if (operation === "list") {
      let aliases: [string, string][];
      const away = await unavailableArchive();
      try {
        if (away) {
          const index = readListingIndex();
          console.error(`warning: ${unavailableArchiveWarning(away)}`);
          if (index.needsRebuild) {
            // Rebuilding now would not bring them back: only the archive has them.
            console.error(
              `${INDEX_NEEDS_REBUILD}, so the aliases are not known until the archive is back.`,
            );
            return 0;
          }
          console.error("These are the aliases the index was last built with:");
          aliases = [...index.aliases].sort(([a], [b]) => a.localeCompare(b));
        } else aliases = await listProjectAliases();
      } catch (error) {
        console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
      if (aliases.length === 0)
        console.log(away ? "No indexed session has an alias." : "No project aliases configured.");
      else console.log(table(["working directory", "shared name"], aliases));
      return 0;
    }
    // Shells retain the logical spelling in PWD (for example `/tmp` rather
    // than macOS's physical `/private/tmp`), which is the form Claude Code
    // records when it is launched from that shell. Prefer it so `current`
    // maps the same project path the transcript carries.
    const shellDirectory = process.env.PWD;
    const currentDirectory =
      shellDirectory && (shellDirectory.startsWith("/") || /^[A-Za-z]:[\\/]/.test(shellDirectory))
        ? shellDirectory
        : process.cwd();
    const path = operation === "current" ? currentDirectory : operands[1];
    // The name may be several words (`alias set <path> My Name`): join them.
    const nameWords = operation === "current" ? operands.slice(1) : operands.slice(2);
    const name = nameWords.join(" ").trim() || undefined;
    if (operation === "remove" && operands.length > 2) {
      console.error("error: alias remove takes one path. Quote a path containing spaces.");
      return 2;
    }
    if (path && name && (operation === "set" || operation === "current")) {
      try {
        const changed = await setProjectAlias(path, name, { onWait: printWaiting });
        console.log(
          changed
            ? `Alias set. Commit created locally; run \`cc-analyzer index\`.`
            : "Alias unchanged.",
        );
        const { paths } = readListingIndex();
        if (paths.size > 0 && !paths.has(normalizeAliasPath(path))) {
          console.error(
            `note: no indexed session ran in ${singleLine(path)}, so this changes nothing yet. ` +
              "`cc-analyzer projects` shows the paths in use.",
          );
        }
        return 0;
      } catch (error) {
        console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    }
    if (operation === "remove" && path) {
      try {
        const changed = await setProjectAlias(path, undefined, { onWait: printWaiting });
        console.log(
          changed
            ? `Alias removed. Commit created locally; run \`cc-analyzer index\`.`
            : "No alias found for that path.",
        );
        return 0;
      } catch (error) {
        console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    }
    console.error(
      "usage: cc-analyzer archive alias <list|set <path> <name>|current <name>|remove <path>>",
    );
    return 2;
  }
  if (action === "run") {
    try {
      const result = await archiveSessions(claudeRoots(), {
        onWait: printWaiting,
        startNew,
      });
      console.log(`Archived ${result.copied} changed session(s); ${result.unchanged} unchanged.`);
      if (result.notUpdated > 0) {
        console.log(
          `${result.notUpdated} session${result.notUpdated === 1 ? "" : "s"} not updated: ` +
            "the live copy is a truncated version of the archived one.",
        );
      }
      console.log(
        result.committed ? "Changes committed locally; push is manual." : "No changes to commit.",
      );
      const loose = await looseArchiveDirectory();
      if (loose) {
        console.error(
          `warning: other users of this computer can read the raw transcripts in ${loose}. ` +
            `Restrict it with: chmod 700 ${loose}`,
        );
      }
      const missing = archiveIncompleteLines(result);
      if (missing.length > 0) {
        console.error(["error: the backup is incomplete.", ...missing].join("\n"));
        return 1;
      }
      return 0;
    } catch (error) {
      console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  console.error(
    "usage: cc-analyzer archive [show|set <path>|unset|run [--new]|index on|off|machine ...|alias ...]",
  );
  return 2;
}

async function allSessionRoots() {
  const liveRoots = claudeRoots();
  if (liveRoots[0]?.source === "flag") return liveRoots;
  const unavailable = await unavailableArchive();
  if (unavailable) {
    console.error(`warning: ${unavailableArchiveWarning(unavailable)}`);
    return liveRoots;
  }
  return [...liveRoots, ...(await listArchiveRoots(undefined, liveRoots))];
}

async function cmdProjects(json: boolean): Promise<number> {
  const roots = await allSessionRoots();
  const projects = await listProjects(roots);
  if (projects.length === 0) {
    // Name the directories actually searched and why: the commonest cause of an
    // empty portfolio is a relocated Claude dir, and "~/.claude" would be a lie.
    const hint =
      `No projects found under:\n${rootLines().join("\n")}\n\n` +
      "Point cc-analyzer at another directory with `cc-analyzer claude-dir add <path>` " +
      "or --claude-dir=<path>.";
    if (json) {
      console.log("[]");
      console.error(hint);
    } else console.log(hint);
    return 0;
  }
  const index = readListingIndex();
  // Aliases come from an archive: without one, nothing is missing.
  if (index.needsRebuild && getArchivePath() !== undefined) {
    console.error(`note: ${REBUILD_ADVICE} Until then, project aliases are missing here.`);
  }
  const rows = (await Promise.all(projects.map((p) => listedProjects(p, index, roots)))).flat();
  if (json) {
    console.log(
      terminalJson(
        rows.map((p) => ({
          id: p.id,
          name: p.name,
          path: p.path,
          alias: p.alias,
          sessions: p.sessionCount,
          claudeDir: p.root,
          // Archived roots only: their path is just ids.
          rootName: p.rootName ?? null,
        })),
      ),
    );
    return 0;
  }
  const listed = groupByAlias(rows);
  const ids = typeableIds(listed.filter((p) => p.alias === null));
  // Shared decision, table-shaped rendering: a terminal table has room for the
  // full root path in its own column, so it disambiguates there rather than
  // with the suffix the space-constrained surfaces use.
  // The root column carries `rootLabel`, not the raw path: truncating full paths
  // renders roots that share a long prefix identically — the synced-machines
  // case the docs recommend — so the column would disambiguate nothing.
  const { multiRoot, rootLabel } = labelProjects(
    listed,
    (p) => p.name,
    (p) => p.root,
    listed.map((p) => ({ label: p.name, root: p.root, rootName: p.rootName })),
  );
  console.log(
    table(
      ["sessions", "project", ...(multiRoot ? ["claude dir"] : []), "id"],
      // The id is what the user copies, so it is never cut and comes last.
      listed.map((p) => [
        String(p.sessionCount),
        truncate(p.name, multiRoot ? 60 : 80),
        ...(multiRoot ? [truncate(rootLabel(p.root), 40)] : []),
        p.alias === null ? (ids.get(p.id) ?? p.id) : typeableAlias(p.alias),
      ]),
      { align: ["right"] },
    ),
  );
  console.log(
    `\n${listed.length} project${listed.length === 1 ? "" : "s"} · ` +
      "list one with `cc-analyzer sessions <id>` (its path works too)",
  );
  return 0;
}

/**
 * Show or change the Claude data directories cc-analyzer reads.
 *
 * Writes only cc-analyzer's own prefs.json — the directories themselves are
 * never touched, in keeping with the tool's read-only contract.
 */
function cmdClaudeDir(action: string | undefined, operands: string[]): number {
  const operand = operands[0];
  /** The one report every branch ends with, so the wording can't drift. */
  const report = (prefix = ""): number => {
    console.log(`${prefix}Reading Claude Code data from:\n${rootLines().join("\n")}`);
    return 0;
  };

  switch (action) {
    case undefined:
    case "show": {
      report();
      // Only nudge when something is actually wrong. The default `~/.claude` and
      // an inherited CLAUDE_CONFIG_DIR are both working setups that persist
      // nothing, and telling those users to configure something reads as a fault.
      if (noReadableRoot()) {
        console.log(
          "\nNo Claude sessions found in any of these. If Claude Code stores its data " +
            "elsewhere, point cc-analyzer at it:\n  cc-analyzer claude-dir set <path>",
        );
      }
      return 0;
    }
    case "set":
    case "add":
    case "remove":
    case "reset": {
      const current = getClaudeDirs();
      let next: string[];

      if (action === "reset") {
        next = [];
      } else {
        if (!operand) {
          console.error(`usage: cc-analyzer claude-dir ${action} <path>`);
          return 2;
        }
        if (operands.length > 1) {
          console.error(
            `error: claude-dir ${action} takes one path, got ${operands.length}. ` +
              `Quote a path containing spaces, or run \`claude-dir add\` once per path.`,
          );
          return 2;
        }
        // Normalize with the same function resolution uses, so a path stored
        // here and a path resolved later can never disagree.
        const path = expandPath(operand);
        if (action === "set") next = [path];
        else if (action === "add") {
          // `add` appends to what is *persistently* in effect. With nothing
          // stored that is `~/.claude` (or CLAUDE_CONFIG_DIR): writing a
          // one-element list would make the exclusive prefs tier win and
          // silently drop it, and the next `index` would prune all its rows.
          // Deliberately not `claudeRoots()` — that would bake a `--claude-dir=`
          // or `CC_ANALYZER_CLAUDE_DIR` root, scoped to one command, into
          // prefs.json permanently.
          const base = current.length > 0 ? current : persistentClaudeRoots().map((r) => r.path);
          next = base.includes(path) ? base : [...base, path];
        } else {
          next = current.filter((p) => p !== path);
          if (next.length === current.length) {
            console.error(`error: '${path}' is not a persisted Claude directory.`);
            return 1;
          }
        }
        if (action !== "remove" && !existsSync(path)) {
          // A warning, not an error: a synced or mounted directory can be absent
          // right now and present on the next run.
          console.error(`warning: '${path}' does not exist yet.`);
        } else if (action !== "remove" && !existsSync(projectsDirOf(path))) {
          const parent = basename(path) === "projects" ? dirname(path) : undefined;
          console.error(
            `warning: '${path}' has no projects/ directory, so no sessions will be found there.` +
              (parent ? ` Did you mean '${parent}'?` : ""),
          );
        }
      }

      setClaudeDirs(next);
      report(action === "reset" ? "Cleared. " : "");
      // A `--claude-dir=`/`CC_ANALYZER_CLAUDE_DIR` root outranks the pref, so the
      // list above is *not* what was just written. Say so rather than letting the
      // confirmation contradict the change.
      const overriding = claudeRoots()[0]?.source;
      const roots = persistentClaudeRoots().map((r) => r.path);
      const same = action === "add" && operand ? expandPath(operand) : undefined;
      if (same !== undefined && !roots.includes(same)) {
        console.log(`\nNote: '${same}' is a link to a directory already listed; it is read once.`);
      }
      if (overriding === "flag" || overriding === "env") {
        console.log(
          `\nNote: ${ROOT_SOURCE_LABEL[overriding]} is overriding the stored list for this ` +
            `invocation. Persisted: ${next.length > 0 ? next.join(", ") : "(none)"}`,
        );
      }
      console.log("\nReindex with `cc-analyzer index` to pick up the change.");
      return 0;
    }
    default:
      console.error(
        "usage: cc-analyzer claude-dir [show|set <path>|add <path>|remove <path>|reset]",
      );
      return 2;
  }
}

async function cmdSessions(ref: string | undefined, json: boolean): Promise<number> {
  if (!ref) {
    console.error("error: missing <project>. Run `cc-analyzer projects` to list ids.");
    return 2;
  }
  // Stored ids are root-qualified, but nobody should have to type a hash: a
  // bare encoded name resolves when only one root holds that project. When
  // several do, name them instead of silently picking one.
  const roots = await allSessionRoots();
  // A typed path may be relative or start with `~`; ids never look like one.
  const projectId = isPathRef(ref) ? expandPath(ref) : ref;
  const index = readListingIndex();
  const projects = await listProjects(roots);
  const names = new Map(projects.map((p) => [p.id, indexedNames(p, index)]));
  const namesOf = (p: ProjectInfo) => names.get(p.id) ?? [];
  const sharing = (alias: string) =>
    projects.filter((p) => namesOf(p).some((n) => n.alias === alias));
  const exact = projects.find((p) => p.id === projectId);
  // An alias names every project under it, as it does in `stats`; an id or a
  // directory name only its own.
  const typed = exact
    ? undefined
    : [...names.values()]
        .flat()
        .find(({ alias }) => alias !== null && (alias === ref || projectAliasId(alias) === ref));
  let members = exact ? [exact] : typed?.alias ? sharing(typed.alias) : [];
  // One directory can hold sessions of several aliases. Then an alias or a path
  // means its own, and an id those without one, as `projects` lists them.
  let meant =
    typed?.alias ??
    (isPathRef(ref) ? (index.aliases.get(normalizeAliasPath(projectId)) ?? null) : null);
  const divided = (p: ProjectInfo) =>
    namesOf(p).length > 1 && namesOf(p).some((n) => n.alias === meant);
  const aliasOf = (p: ProjectInfo) => {
    if (divided(p)) return meant;
    return namesOf(p).length === 1 ? (namesOf(p)[0]?.alias ?? null) : null;
  };
  const found: ProjectLookup =
    members.length > 0 ? { status: "unknown" } : await findProject(projectId, roots);
  let candidates = found.status === "ambiguous" ? found.candidates : [];
  if (found.status === "found") members = [found.project];
  else if (members.length === 0 && candidates.length === 0) {
    // Not a directory name: maybe a recorded path that does not encode to it.
    candidates = projects.filter((p) =>
      p.dirs.some((dir) => index.projects.get(dir)?.some((n) => n.path === projectId)),
    );
  }
  if (members.length === 0 && candidates.length > 0) {
    const aliases = new Set(candidates.map(aliasOf));
    const [alias] = aliases;
    if (candidates.length === 1) members = candidates;
    else if (aliases.size === 1 && alias) {
      members = sharing(alias);
      meant = alias;
    }
  }
  const alias = members.length === 1 ? aliasOf(members[0] as ProjectInfo) : null;
  if (alias !== null && alias !== ref && sharing(alias).length > 1) {
    console.error(
      `note: this project is one of ${sharing(alias).length} grouped as '${singleLine(alias)}'. ` +
        `List them all with: cc-analyzer sessions ${typeableAlias(alias)}`,
    );
  }
  if (members.length === 1 && meant === null && divided(members[0] as ProjectInfo)) {
    const others = namesOf(members[0] as ProjectInfo).flatMap((n) => n.alias ?? []);
    console.error(
      "note: other sessions of this directory are grouped by alias. List them with:\n" +
        others.map((a) => `  cc-analyzer sessions ${typeableAlias(a)}`).join("\n"),
    );
  }
  if (members.length === 0 && candidates.length > 0) {
    console.error(
      `error: '${projectId}' matches ${candidates.length} projects across your Claude ` +
        `directories. Use the full id:\n` +
        candidates.map((p) => `  ${p.id}  (${p.rootName ?? p.root})`).join("\n"),
    );
    return 2;
  }
  if (members.length === 0 && index.needsRebuild) {
    // It may be an alias, or a path only the index knows.
    console.error(`No project '${singleLine(ref)}' without the index. ${REBUILD_ADVICE}`);
    return 1;
  }
  if (members.length === 0) {
    console.error(`No project '${projectId}'. Run \`cc-analyzer projects\` to list ids.`);
    return 1;
  }
  // The deduped listing, so this agrees with `projects` and with what the index holds.
  const memberIds = new Set(members.map((p) => p.id));
  const held =
    members.length === 1
      ? await listSessions((members[0] as ProjectInfo).id, roots)
      : (await scanSessions(roots)).sessions.filter((s) => memberIds.has(s.projectId));
  const dividedIds = new Set(members.filter(divided).map((p) => p.id));
  const sessions: SessionInfo[] = [];
  for (const s of held) {
    if (!dividedIds.has(s.projectId) || (await sessionAlias(s, index)) === meant) sessions.push(s);
  }
  if (sessions.length === 0) {
    // Redirect only when sessions really are here and were dropped as redundant
    // to another copy of the same session (typically the archive: the live files
    // were truncated or removed, so the archive copy is the one the portfolio
    // shows). Point at the projects of the copies that shadow them, nobody else:
    // a same-named project in another root is not related to this one.
    const shadowed = (await scanSessions(roots)).shadowed;
    const winners = new Set<string>();
    for (const project of members) {
      for (const dir of project.dirs) {
        for (const s of await listSessionsIn({ ...project, dir })) {
          for (const path of shadowed.get(s.path) ?? []) winners.add(path);
        }
      }
    }
    const holders = projects.filter(
      (p) => !memberIds.has(p.id) && [...winners].some((w) => p.dirs.includes(dirname(w))),
    );
    if (holders.length > 0) {
      console.error(
        `No sessions to list under '${projectId}': its sessions are shown under the archived ` +
          `copy of this project instead (the copy here is contained in it).\n` +
          holders
            .map((p) => `  cc-analyzer sessions ${p.id}  (${p.rootName ?? p.root})`)
            .join("\n") +
          `\nRun \`cc-analyzer projects\` to see both.`,
      );
      return 1;
    }
    console.error(`No sessions found for project '${projectId}'.`);
    return 1;
  }
  const activeAt = await lastActivity(sessions, index);
  const rows = sessions
    .map((s) => ({
      ...s,
      indexed: index.sessions.get(s.path),
      activeMs: activeAt.get(s.path) ?? s.mtimeMs,
    }))
    .sort((a, b) => b.activeMs - a.activeMs || (a.path < b.path ? -1 : 1));
  if (json) {
    console.log(
      terminalJson(
        rows.map((s) => ({
          id: s.id,
          path: s.path,
          title: s.indexed?.title ?? null,
          cost: s.indexed?.cost ?? null,
          costEstimated: s.indexed?.costEstimated ?? null,
          startTime: s.indexed?.startTime ?? null,
          lastActivity: new Date(s.activeMs).toISOString(),
          modified: new Date(s.mtimeMs).toISOString(),
          sizeBytes: s.sizeBytes,
          indexed: s.indexed !== undefined,
        })),
      ),
    );
    return 0;
  }
  // Title and cost come from the index; parsing every file for a listing would
  // take as long as indexing them.
  const missing = rows.filter((s) => !s.indexed).length;
  console.log(
    table(
      ["session id", "last active", "size", "cost", "title"],
      rows.map((s) => [
        s.id,
        formatRelativeTime(s.activeMs),
        formatBytes(s.sizeBytes),
        s.indexed?.cost != null ? formatUSD(s.indexed.cost) : "-",
        s.indexed ? truncate(s.indexed.title ?? "(untitled)", 60) : "-",
      ]),
      { align: ["left", "left", "right", "right", "left"] },
    ),
  );
  console.log(`\n${sessions.length} session${sessions.length === 1 ? "" : "s"}`);
  if (missing > 0) {
    console.log(
      `${missing} not indexed yet: run \`cc-analyzer index\` to see ${
        missing === 1 ? "its title and cost" : "their titles and costs"
      }.`,
    );
  }
  return 0;
}

const ORPHAN_NOTE =
  "note: the main transcript of this session is gone; this covers what its subagents left.";

/**
 * Resolve a session reference to its whole tree — the parent transcript plus
 * the subagent transcripts Claude Code keeps beside it — so `analyze` and
 * `doctor` see a session's full spend, not just its main chain.
 */
async function resolveSessionSource(ref: string): Promise<SessionSource | undefined> {
  if (ref.endsWith(".jsonl") || ref.includes("/")) {
    const source = await sessionSourceAt(ref);
    if (source.parentExists) return source;
    if (!ref.endsWith(".jsonl") || source.subagentPaths.length === 0) return undefined;
    console.error(ORPHAN_NOTE);
    return source;
  }
  const [found, ...copies] = await findSessionsById(ref, await allSessionRoots());
  if (found) {
    if (copies.length > 0) {
      const them = copies.length === 1 ? "another copy" : `${copies.length} other copies`;
      console.error(
        `note: this id has ${them}; showing ${singleLine(found.path)}. Pass a path to open another:`,
      );
      for (const copy of copies) console.error(`  ${singleLine(copy.path)}`);
    }
    if (!found.parentExists) console.error(ORPHAN_NOTE);
    return {
      path: found.path,
      subagentPaths: found.subagentPaths,
      agentMeta: found.agentMeta,
      parentExists: found.parentExists,
    };
  }
  // A reference only the index can resolve, printed by our own lists: `<id>~<tag>`,
  // written when copies of a session share a file name. Without an index there is
  // none, and asking must not create one.
  if (!existsSync(indexDbPath())) return undefined;
  const db = openDb();
  try {
    if (needsRebuild(db)) console.error(`note: ${REBUILD_ADVICE}`);
    const path = sessionRowById(db, ref)?.path;
    const source = path === undefined ? undefined : await sessionSourceAt(path);
    if (!source || (!source.parentExists && source.subagentPaths.length === 0)) return undefined;
    if (!source.parentExists) {
      console.error(ORPHAN_NOTE);
    }
    return source;
  } finally {
    db.close();
  }
}

/** Result of pulling one `--name value` / `--name=value` flag out of argv. */
interface FlagTake {
  /** The value, when the flag was present with a usable one. */
  value?: string;
  /** The flag was present but valueless, empty, or followed by another flag. */
  missing: boolean;
  /** argv with the flag (and its space-form value, when usable) removed. */
  rest: string[];
}

/** Extract a `--name value` or `--name=value` flag. A flag that is present but
 *  has no value (nothing follows, the next token is another flag, or `--name=`)
 *  reports `missing` instead of swallowing the next flag or being ignored, so
 *  callers can exit 2. The last occurrence wins. */
function takeFlagValue(rest: string[], name: string): FlagTake {
  const out: string[] = [];
  let value: string | undefined;
  let missing = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) continue;
    if (arg === name) {
      const next = rest[i + 1];
      if (next === undefined || next === "" || next.startsWith("-")) {
        missing = true;
        value = undefined;
      } else {
        value = next;
        missing = false;
        i++;
      }
      continue;
    }
    if (arg.startsWith(`${name}=`)) {
      const v = arg.slice(name.length + 1);
      if (v === "") {
        missing = true;
        value = undefined;
      } else {
        value = v;
        missing = false;
      }
      continue;
    }
    out.push(arg);
  }
  return { value, missing, rest: out };
}

/** `takeFlagValue` for a repeatable flag: every value, in order. */
function takeFlagValues(rest: string[], name: string): string[] | null {
  const values: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg !== name && !arg.startsWith(`${name}=`)) continue;
    const take = takeFlagValue(arg === name ? rest.slice(i, i + 2) : [arg], name);
    if (take.missing || take.value === undefined) return null;
    values.push(take.value);
  }
  return values;
}

/** Print the "needs a value" error for a valueless flag; returns exit code 2. */
function needsValue(name: string): number {
  console.error(`error: ${name} needs a value.`);
  return 2;
}

/** What a shell reports for a program that wrote to a closed pipe. */
const SIGPIPE_EXIT_CODE = 141;

/** Stream a Claude Code retrospective for a session to stdout. Text streams as
 *  it arrives; the run's own cost prints to stderr at the end so stdout stays
 *  the retrospective. */
async function cmdAnalyzeWithClaude(
  analysis: SessionAnalysis,
  path: string,
  pricing: PricingTable,
  modelOverride: string | undefined,
): Promise<number> {
  if (modelOverride !== undefined && !isValidModel(modelOverride)) {
    console.error(`error: invalid --model '${modelOverride}'.`);
    return 2;
  }
  const claudeBin = resolveClaudeBinary();
  if (!claudeBin) {
    console.error(`error: ${CLAUDE_NOT_FOUND_MESSAGE}`);
    return 1;
  }
  const model = modelOverride ?? getAnalysisModel();
  process.stderr.write(`Analyzing with Claude Code (${model})…\n\n`);
  let streamedText = false;
  let cost: number | undefined;
  let errored = false;
  // Ctrl-C, SIGTERM or a closed terminal cancels the run and says so.
  const abort = new AbortController();
  let interrupted: EndingSignal | undefined;
  const onSignal = (sig: NodeJS.Signals) => {
    interrupted = sig as EndingSignal;
    abort.abort();
  };
  for (const s of endingSignals()) process.on(s, onSignal);
  // `| head` closed the pipe: nobody reads the rest, so the run is not paid for.
  // Each write is asked, because Bun 1.3 emits no "error" for it; Bun 1.4 does, and
  // throws one that nobody listens for.
  let unread = false;
  const onWritten = (error?: Error | null) => {
    if ((error as NodeJS.ErrnoException | null | undefined)?.code !== "EPIPE") return;
    unread = true;
    abort.abort();
  };
  process.stdout.on("error", onWritten);
  const write = (text: string) => process.stdout.write(stripControl(text), onWritten);
  try {
    for await (const event of runClaudeAnalysis({
      claudeBin,
      sessionPath: path,
      analysis,
      model,
      whatIf: sessionWhatIf(analysis, pricing),
      signal: abort.signal,
    })) {
      if (event.type === "text") {
        // Untrusted: Claude quotes the transcript it read.
        write(event.delta);
        streamedText = true;
      } else if (event.type === "result") {
        // Older Claude Code without partial streaming carries the text only here.
        if (!streamedText && event.text) write(event.text);
        cost = event.costUsd;
      } else if (!interrupted && !unread) {
        errored = true;
        cost = event.costUsd;
        process.stderr.write(`\nerror: ${stripControl(event.message)}\n`);
      }
    }
  } finally {
    // Kept when interrupted: the handoff raises the signal again once the child is
    // gone, and that must not cut off the message and the exit code below.
    if (!interrupted) for (const s of endingSignals()) process.off(s, onSignal);
  }
  if (unread) return SIGPIPE_EXIT_CODE;
  process.stdout.write("\n");
  if (interrupted) {
    process.stderr.write("Interrupted; the Claude run was cancelled.\n");
    return signalExitCode(interrupted);
  }
  if (cost !== undefined) process.stderr.write(`\nRun cost: ${formatUSD(cost)}\n`);
  return errored ? 1 : 0;
}

async function cmdAnalyze(
  ref: string | undefined,
  json: boolean,
  opts: {
    force?: boolean;
    withClaude?: boolean;
    model?: string;
    md?: boolean;
    html?: boolean;
    out?: string;
    redact?: boolean;
    includeTranscript?: boolean;
  } = {},
): Promise<number> {
  if (!ref) {
    console.error("error: missing <id|path>.");
    return 2;
  }
  const source = await resolveSessionSource(ref);
  if (!source) {
    console.error(`error: session '${ref}' not found.`);
    return 1;
  }
  const path = source.path;
  const { events, errors, coverage } = await parseSessionTree(sessionTree(source));
  const { table: pricing } = await loadPricing();
  const analysis = analyzeSession(events, pricing, { coverage, agentMeta: source.agentMeta });
  // Any file is accepted, so say when this one is not a session: an all-zero
  // report reads as a session that cost nothing.
  if (!analysis.sessionId && analysis.totals.turns === 0 && analysis.totals.apiCalls === 0) {
    console.error(
      `error: no Claude Code session events in '${ref}' (${coverage.lines} lines read). ` +
        `\`cc-analyzer doctor ${ref}\` shows what is wrong with the file.`,
    );
    return 1;
  }

  if (opts.withClaude) {
    return cmdAnalyzeWithClaude(analysis, path, pricing, opts.model);
  }

  // --- export path: --md / --html / --json with --out / --redact / --include-transcript ---
  const wantsExport = json || opts.md || opts.html;
  // P1-2: redact/transcript without a format would be silently ignored on the TTY render
  if (!wantsExport && (opts.redact || opts.includeTranscript)) {
    console.error("error: --redact and --include-transcript require --md, --html, or --json.");
    return 2;
  }
  if (wantsExport) {
    let rank: ReturnType<typeof sessionCostRank> | null = null;
    // Without an index there is no rank, and asking must not create one.
    if (existsSync(indexDbPath()))
      try {
        const db = openDb();
        try {
          // By path, since a session id can name several rows; null when unindexed.
          rank = sessionCostRank(db, resolve(path)) ?? null;
        } finally {
          db.close();
        }
      } catch {
        // index unavailable — export without rank
      }
    const includeTranscript = opts.includeTranscript === true;
    const format: SessionExportFormat = opts.html ? "html" : opts.md ? "md" : "json";
    const content = sessionExporter({
      analysis,
      parsed: { events, errors, coverage },
      pricing,
      rank,
      costBasis: getCostBasis(),
      redact: opts.redact === true,
      includeTranscript,
    })(format);
    if (includeTranscript) {
      const items = buildTranscript(events).length;
      if (items > TRANSCRIPT_MAX_ITEMS)
        console.error(`note: transcript truncated to ${TRANSCRIPT_MAX_ITEMS} of ${items} items.`);
    }

    if (opts.out) {
      const autoName = sessionExportFilename(
        analysis.sessionId ?? "session",
        format,
        opts.redact === true,
      );
      const outPath = await resolveOutPath(opts.out, autoName, `.${format}`);
      try {
        writeReportFile(outPath, content, opts.force === true);
      } catch (e) {
        console.error(`error: cannot write ${outPath}: ${(e as Error).message}`);
        return 1;
      }
      console.log(`Wrote ${format} export to ${outPath}`);
      console.error(opts.redact ? REDACTED_EXPORT_NOTE : FULL_EXPORT_NOTE);
    } else {
      console.log(format === "json" ? escapeJsonControls(content) : content);
    }
    return 0;
  }

  // Default: terminal rendering (unchanged)
  console.log(
    renderSessionSummary(analysis, {
      color: colorEnabled(),
      // Session-scoped what-if: computed here because the renderer never
      // sees the pricing table.
      whatIf: sessionWhatIf(analysis, pricing),
      costBasis: getCostBasis(),
    }),
  );
  // Parse coverage, not just the error count: a line kept as a tolerant
  // "unknown" event is not skipped, but it is also not understood.
  if (coverage.parseErrors > 0 || coverage.unknownEvents > 0) {
    console.log(
      `\n(${coverage.parseErrors} unparseable lines skipped, ` +
        `${coverage.unknownEvents} kept as unknown events, of ${coverage.lines} lines)`,
    );
  }
  return 0;
}

/** Resolve --out to a concrete file path. Directory → auto-named file. */
async function resolveOutPath(out: string, autoName: string, ext: string): Promise<string> {
  const { stat } = await import("node:fs/promises");
  const { extname, join, dirname } = await import("node:path");
  try {
    const s = await stat(out);
    if (s.isDirectory()) {
      return join(out, autoName);
    }
    // A device or pipe (/dev/stdout) is the target itself, extension or not.
    if (!s.isFile()) return out;
  } catch {
    // not existing — check if parent is dir-like (trailing slash)
    if (out.endsWith("/")) {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(out, { recursive: true });
      return join(out, autoName);
    }
  }
  // Add inferred extension when none present (use path.extname, not String.includes)
  if (extname(out) === "" && !out.endsWith("/")) return `${out}${ext}`;
  // Ensure parent directory exists for nested paths like a/b/c.md
  try {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dirname(out), { recursive: true });
  } catch {
    // ignore — the write will surface EACCES/ENOENT
  }
  return out;
}

/** `Line 12`, or `Lines 3, 9; Line 4 of subagents/agent-a.jsonl; and 12 more`. */
function lineList(
  found: NonNullable<SessionHealthFinding["lines"]>,
  /** How many records the finding is about; not all of them have a known line. */
  total: number,
): string {
  const shown = found.slice(0, 10);
  const byFile = new Map<string, number[]>();
  for (const { file = "", line } of shown) {
    byFile.set(file, [...(byFile.get(file) ?? []), line]);
  }
  const parts = [...byFile].map(
    ([file, lines]) =>
      `${lines.length === 1 ? "Line" : "Lines"} ${lines.join(", ")}${file ? ` of ${file}` : ""}`,
  );
  const more = total - shown.length;
  return [...parts, ...(more > 0 ? [`and ${more} more`] : [])].join("; ");
}

function renderHealthReport(ref: string, report: SessionHealthReport): string {
  const symbol = report.status === "healthy" ? "✓" : report.status === "damaged" ? "✗" : "!";
  const lines = [
    `${symbol} Session health: ${report.status}`,
    `${ref} · ${report.events} events · ${report.parseErrors} parse errors · ` +
      `${report.unknownEvents} unknown events`,
  ];
  if (report.findings.length === 0) {
    lines.push("", "No structural health problems were detected.");
  } else {
    lines.push("");
    for (const finding of report.findings) {
      lines.push(`${finding.severity === "error" ? "✗" : "!"} ${finding.title}`);
      lines.push(`  ${evidenceText(finding)}`);
      if (finding.lines) {
        const total = finding.code === "schema-drift" ? report.unknownEvents : report.parseErrors;
        lines.push(`  ${lineList(finding.lines, total)}`);
      }
      lines.push(`  Next: ${finding.action}`);
    }
  }
  lines.push("", "Read-only check · no Claude Code files were changed.");
  return lines.join("\n");
}

async function cmdDoctor(ref: string | undefined, json: boolean): Promise<number> {
  if (!ref) {
    console.error("error: missing <id|path>.");
    return 2;
  }
  const source = await resolveSessionSource(ref);
  if (!source) {
    console.error(`error: session '${ref}' not found.`);
    return 1;
  }
  const path = source.path;
  const { events, errors, coverage } = await parseSessionTree(sessionTree(source));
  const report = inspectSessionHealth(events, errors, coverage);
  if (json) console.log(terminalJson({ path, ...report }));
  else console.log(renderHealthReport(singleLine(path), terminalSafe(report)));
  return report.status === "healthy" ? 0 : 1;
}

function indexChangeSummary(status: { added: number; changed: number; deleted: number }): string {
  return `${status.added} new, ${status.changed} changed, ${status.deleted} deleted`;
}

async function cmdIndex(rebuild: boolean, check: boolean): Promise<number> {
  let db = openDb();
  if (check) {
    let status: Awaited<ReturnType<typeof inspectIndexStatus>>;
    try {
      status = await inspectIndexStatus(db);
    } catch (error) {
      db.close();
      console.error(`error: ${indexErrorMessage(error)}`);
      return 1;
    }
    if (status.archiveUnavailable) {
      console.error(
        `warning: ${unavailableArchiveWarning(status.archiveUnavailable, status.archiveRowsKept)}`,
      );
    }
    if (isIndexEmpty(db) && (!status.lastRefreshedAt || !status.stale)) {
      const built = status.lastRefreshedAt !== null;
      const outdated = needsRebuild(db);
      db.close();
      if (status.added > 0) {
        const waiting = `${status.added} session${status.added === 1 ? "" : "s"} to index`;
        console.log(
          outdated ? `${INDEX_NEEDS_REBUILD}: ${waiting}.` : `There is no index yet: ${waiting}.`,
        );
        console.log("Run `cc-analyzer index` to build it.");
        return 1;
      }
      console.log(built ? "Index is current, but empty." : "There is no index yet.");
      console.error(`\nNothing to index: ${noSessionsFound()}`);
      return 0;
    }
    // Coverage comes from the indexed rows (schema v11), so `--check` keeps its
    // no-parse guarantee: this is one SQL scan, no session file is reopened.
    const coverage = parseCoverage(db).summary;
    db.close();
    if (status.stale) {
      console.log(`Index is stale: ${indexChangeSummary(status)} sessions.`);
      console.log("Run `cc-analyzer index` to refresh.");
      console.log(renderParseCoverageLine(coverage));
      return 1;
    }
    const refreshed = status.lastRefreshedAt
      ? formatRelativeTime(Date.parse(status.lastRefreshedAt))
      : "unknown";
    console.log(`Index is current (${status.added + status.changed + status.deleted} changes).`);
    console.log(`Last refreshed: ${refreshed}.`);
    console.log(renderParseCoverageLine(coverage));
    return 0;
  }
  const start = Date.now();
  let lastLogged = 0;
  let result: Awaited<ReturnType<typeof reindex>>;
  const run = () =>
    reindex(db, {
      rebuild,
      onProgress: (done, total) => {
        if (!process.stderr.isTTY) return;
        if (done === total || done - lastLogged >= 200) {
          lastLogged = done;
          process.stderr.write(`\rindexing ${done}/${total}...`);
        }
      },
      onWait: printWaiting,
    });
  try {
    // An incremental run may never read the damaged part, so a rebuild looks for it.
    if (rebuild) db = replaceIfDamaged(db) ?? db;
    try {
      result = await run();
    } catch (error) {
      const fresh = isDamaged(error) ? replaceIfDamaged(db) : undefined;
      if (!fresh) throw error;
      db = fresh;
      result = await run(); // once: damage to a new file is not ours to repair
    }
  } catch (error) {
    db.close();
    process.stderr.write("\n");
    console.error(`error: ${indexErrorMessage(error)}`);
    return 1;
  }
  const nothing = result.total === 0 && isIndexEmpty(db) ? emptyIndexMessage(db) : undefined;
  db.close();
  if (process.stderr.isTTY && result.total > result.skipped) process.stderr.write("\n");
  for (const line of reindexWarnings(result)) console.error(line);
  const secs = ((Date.now() - start) / 1000).toFixed(1);
  console.log(
    `Indexed ${result.indexed}, skipped ${result.skipped}, deleted ${result.deleted} ` +
      `(${result.total} sessions) in ${secs}s.`,
  );
  if (result.kept) {
    console.log(
      `${result.kept} more session${result.kept === 1 ? " was" : "s were"} kept from an earlier ` +
        "run: their files cannot be read right now.",
    );
  }
  if (result.archived) {
    console.log(
      `Archived ${result.archived} changed session${result.archived === 1 ? "" : "s"} first and ` +
        "committed them locally; push is manual.",
    );
  }
  if (result.regrouped > 0) {
    console.log(
      `Updated the project of ${result.regrouped} more session${result.regrouped === 1 ? "" : "s"} ` +
        "without reading them again (the archive or the Claude directories changed).",
    );
  }
  if (nothing) console.error(`\n${nothing}`);
  return 0;
}

async function cmdStats(json: boolean, current: boolean): Promise<number> {
  const db = openDb();
  if (isIndexEmpty(db)) {
    console.error(emptyIndexMessage(db));
    db.close();
    return 1;
  }
  const project = current ? indexedProjectForPath(db, process.cwd()) : undefined;
  if (current && !project) {
    db.close();
    console.error(
      `No indexed Claude Code project contains '${process.cwd()}'. ` +
        "Run `cc-analyzer index` and try again.",
    );
    return 1;
  }
  const projectId = project?.projectId;
  if (project) {
    const holding = resolveIndexedProject(db, project.projectPath);
    if (holding.status === "ambiguous") {
      const others = holding.candidates.filter((id) => id !== projectId);
      console.error(
        `note: ${holding.candidates.length} projects hold ${singleLine(project.projectPath)}; ` +
          `these numbers are ${projectId} only. Not included: ${others.join(", ")}`,
      );
    }
  }
  // The shared portfolio shape comes from the same builder as /api/stats;
  // the CLI adds its terminal-only extras on top.
  const portfolio = buildPortfolioStats(db, localDayOfMs(Date.now()), { projectId });
  const analytics = analyticsRollup(db, projectId);
  // The CLI reports only the concurrency headline, not the per-day series.
  const { peak, parallelDayShare } = concurrency(db, projectId);
  // What-if repricing needs live rates; `loadPricing` serves the cached table
  // (bundled snapshot offline), the same one the index was priced with.
  const { table: pricing } = await loadPricing();
  const scope = project
    ? {
        type: "project" as const,
        projectId: project.projectId,
        projectPath: project.projectPath,
      }
    : { type: "portfolio" as const };
  const costBasis = getCostBasis();
  // The whole index, so a LIMIT-ed project table still shows its root column
  // when the slice holds only one root's projects.
  const known = knownLabelPairs(knownProjectLabels(db));
  let indexStatus: Awaited<ReturnType<typeof inspectIndexStatus>>;
  try {
    indexStatus = await inspectIndexStatus(db);
  } catch (error) {
    // A strict alias-file read failure: report it cleanly instead of a stack trace.
    db.close();
    console.error(`error: ${indexErrorMessage(error)}`);
    return 1;
  }
  if (indexStatus.archiveUnavailable) {
    console.error(
      `warning: ${unavailableArchiveWarning(indexStatus.archiveUnavailable, indexStatus.archiveRowsKept)}`,
    );
  }
  const view = {
    scope,
    index: indexStatus,
    ...portfolio,
    ttl: cacheTtlSplit(db, projectId),
    bash: analytics.bash.slice(0, 10),
    // Ranked by turn-scoped cost — the primary skill-cost number.
    skills: [...analytics.skills].sort((a, b) => b.attributedCost - a.attributedCost).slice(0, 10),
    tests: analytics.tests,
    retries: analytics.retries,
    corrections: analytics.corrections,
    concurrency: { peak, parallelDayShare },
    contextTax: contextTax(db, projectId),
    whatIf: whatIfRepricing(db, pricing, projectId),
    costBasis,
  };
  db.close();
  console.log(
    json
      ? terminalJson(view)
      : renderStats(view, {
          color: colorEnabled(),
          projectPath: project?.projectPath,
          costBasis,
          known,
        }),
  );
  return 0;
}

/**
 * Cross-reference the installed setup (skills, subagents, plugins, MCP servers,
 * hooks, permission rules) with what the indexed sessions actually used.
 *
 * The inventory is read live off the Claude dir; usage comes from the index, so
 * an empty index would report the whole setup as unused — refuse instead.
 */
function cmdAudit(json: boolean): number {
  const db = openDb();
  let usage: ReturnType<typeof analyticsRollup>;
  try {
    if (isIndexEmpty(db)) {
      console.error(
        `Without sessions, every installed skill and server would look unused. ${emptyIndexMessage(db)}`,
      );
      return 1;
    }
    usage = analyticsRollup(db);
  } finally {
    db.close();
  }
  const audit = buildSetupAudit(scanInventories(), usage, localDayOfMs(Date.now()));
  console.log(
    json
      ? terminalJson(audit)
      : renderSetupAudit(audit, {
          color: colorEnabled(),
        }),
  );
  return 0;
}

/**
 * Portfolio insights: every portfolio signal folded through the bun-free rules
 * engine into ranked, explainable findings. Usage comes from the index; an
 * empty index has no signals to diagnose — refuse, like `stats` and `audit`.
 */
async function cmdInsights(json: boolean): Promise<number> {
  const costBasis = getCostBasis();
  const db = openDb();
  let diagnostics: ReturnType<typeof buildPortfolioDiagnostics>;
  let known: ReturnType<typeof knownLabelPairs>;
  try {
    if (isIndexEmpty(db)) {
      console.error(emptyIndexMessage(db));
      return 1;
    }
    // The whole index, so a finding's `Project:` line tags against projects
    // the ranked findings don't mention.
    known = knownLabelPairs(knownProjectLabels(db));
    // The what-if signal needs live rates; `loadPricing` serves the cached table
    // (bundled snapshot offline), the same one the index was priced with.
    const { table: pricing } = await loadPricing();
    diagnostics = withTopSessions(
      db,
      buildPortfolioDiagnostics(assemblePortfolioSignals(db, pricing), costBasis),
    );
  } finally {
    db.close();
  }
  console.log(
    json
      ? terminalJson(diagnostics)
      : renderPortfolioInsights(diagnostics, { color: colorEnabled(), costBasis }, known),
  );
  return 0;
}

/**
 * Weekly digest: one week of usage, what changed against the week before, and
 * the current-state insight snapshot. `--md` prints paste-ready markdown to
 * stdout (never a file — users redirect); `--json` prints the plain digest.
 * `--redact` gives any of the three in the shareable form.
 *
 * An empty index has nothing to report, so it exits 1 like `stats`/`insights`.
 * A period with zero sessions is NOT an error: "you didn't use Claude Code last
 * week" is a legitimate answer, and the prior week still renders.
 */
async function cmdReport(
  json: boolean,
  md: boolean,
  week: string | null | undefined,
  redact: boolean,
): Promise<number> {
  if (week === null) {
    console.error("error: missing value for --week (expected a YYYY-MM-DD day inside the week).");
    return 2;
  }
  if (week !== undefined && !isDayString(week)) {
    console.error(`error: invalid --week '${week}' (expected a YYYY-MM-DD day inside the week).`);
    return 2;
  }
  const today = localDayOfMs(Date.now());
  const future = week === undefined ? undefined : futureWeekError(week, today);
  if (future) {
    console.error(`error: invalid --week '${week}': ${future}`);
    return 2;
  }
  const db = openDb();
  let digest: ReturnType<typeof buildWeeklyDigest>;
  try {
    if (isIndexEmpty(db)) {
      console.error(emptyIndexMessage(db));
      return 1;
    }
    // The insight snapshot needs live rates for what-if repricing; `loadPricing`
    // serves the cached table (bundled snapshot offline).
    const { table: pricing } = await loadPricing();
    // Cost framing is read here, at the CLI's presentation boundary — the digest
    // builder never touches the prefs file.
    const build = redact ? buildRedactedDigest : buildWeeklyDigest;
    digest = build(db, pricing, { week, today, costBasis: getCostBasis() });
  } finally {
    db.close();
  }
  if (json) console.log(terminalJson(withoutRenderAids(digest)));
  else if (md) console.log(stripControl(buildDigestMarkdown(digest)));
  else
    console.log(
      renderWeeklyDigest(digest, {
        color: colorEnabled(),
      }),
    );
  return 0;
}

/**
 * `--week=YYYY-MM-DD` or `--week YYYY-MM-DD`. `undefined` when the flag is
 * absent, `null` when it is present without a value — nothing follows it, or
 * the next token is another flag, since `report --week --md` must report a
 * missing week rather than swallow `--md` as its value.
 */
function weekArg(rest: string[]): string | null | undefined {
  const { value, missing } = takeFlagValue(rest, "--week");
  if (missing) return null;
  return value;
}

async function cmdPricingUpdate(): Promise<number> {
  const loaded = await loadPricing({ force: true });
  const count = Object.keys(loaded.table).length;
  if (loaded.source !== "remote") {
    console.error(
      `error: could not refresh pricing from the remote source; ` +
        `still using ${loaded.source} (${formatCount(count)} models).`,
    );
    return 1;
  }
  console.log(`Pricing loaded from ${loaded.source}: ${formatCount(count)} models.`);
  console.log(
    "Run `cc-analyzer index` to re-price sessions that were estimated or had no price; " +
      "`index --rebuild` re-prices all of them.",
  );
  return 0;
}

/** Live download progress on stderr (TTY only, so piped output stays clean). */
function renderDownloadProgress(p: DownloadProgress): void {
  if (!process.stderr.isTTY) return;
  const mb = (n: number) => (n / 1_000_000).toFixed(1);
  const status = p.total
    ? `${Math.floor((p.received / p.total) * 100)}% (${mb(p.received)}/${mb(p.total)} MB)`
    : `${mb(p.received)} MB`;
  process.stderr.write(`\rDownloading update… ${status}   `);
}

async function cmdUpdate(checkOnly: boolean): Promise<number> {
  try {
    if (checkOnly) {
      const latest = await fetchLatestVersion();
      if (compareVersions(latest, VERSION) <= 0) {
        console.log(`You're on the latest version (v${VERSION}).`);
      } else {
        console.log(
          `v${latest} is available (you have v${VERSION}).\n` +
            `Run 'cc-analyzer update' to install it.`,
        );
      }
      return 0;
    }
    const result = await performUpdate(renderDownloadProgress);
    if (result.status === "updated" && process.stderr.isTTY) process.stderr.write("\n");
    console.log(result.message);
    return result.status === "unsupported" ? 1 : 0;
  } catch (err) {
    console.error(`update failed: ${(err as Error).message}`);
    return 1;
  }
}

async function cmdExport(rest: string[]): Promise<number> {
  let scope: ReturnType<typeof parseScope>;
  try {
    scope = parseScope(rest);
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 2;
  }
  const { value: formatRaw, missing: formatMissing, rest: rest1 } = takeFlagValue(rest, "--format");
  if (formatMissing) return needsValue("--format");
  let formats: ReturnType<typeof parseFormats>;
  try {
    formats = parseFormats(formatRaw);
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 2;
  }
  const { value: outRaw, missing: outMissing, rest: rest2 } = takeFlagValue(rest1, "--out");
  if (outMissing) return needsValue("--out");
  const redact = rest2.includes("--redact");
  const split = rest2.includes("--split");
  const includeTranscript = rest2.includes("--include-transcript");
  const zip = rest2.includes("--zip");
  const force = rest2.includes("--force");
  if (redact && split) {
    console.error(
      "error: --redact and --split are mutually exclusive (split already includes both).",
    );
    return 2;
  }
  // Resolve out dir: folder is default; file not allowed for bulk scopes
  const outRawTrimmed = outRaw?.trim() ?? "";
  let outDir = outRawTrimmed;
  // `--out` path validation (and any root containment) lives in exportBundle
  // (export.ts); the CLI only rejects the obvious system roots here.
  if (isAbsolute(outDir) && (outDir === "/" || outDir === "/etc" || outDir.startsWith("/etc/"))) {
    console.error(`error: --out path '${outDir}' is not allowed.`);
    return 2;
  }
  const db = openDb();
  try {
    // Everything but a session file, which is read directly, is found by the index.
    if (isIndexEmpty(db) && !(scope.kind === "session" && isSessionPath(scope.idOrPath))) {
      console.error(emptyIndexMessage(db));
      return 1;
    }
    // Resolve a project reference exactly as the API does (qualified id, alias,
    // or an unambiguous bare name), so a bare id typed here and one in a
    // bookmark mean the same project.
    if (scope.kind === "project") {
      const ref = scope.projectId;
      const match = resolveIndexedProject(db, isPathRef(ref) ? expandPath(ref) : ref);
      if (match.status === "ambiguous") {
        const roots = new Map(
          knownProjectLabels(db).map((p) => [p.projectId, p.rootName ?? p.claudeDir]),
        );
        const named = match.candidates.map((id) => {
          const root = roots.get(id);
          return root ? `  ${id}  (${singleLine(root)})` : `  ${id}`;
        });
        console.error(
          `error: project '${scope.projectId}' matches ${match.candidates.length} projects. ` +
            `Use the full id:\n${named.join("\n")}`,
        );
        return 2;
      }
      if (match.status === "unknown") {
        console.error(
          `error: project '${scope.projectId}' not found in index. Run \`cc-analyzer projects\` to list ids. Re-index if the project is new.`,
        );
        return 1;
      }
      scope = { kind: "project", projectId: match.id };
    }
    // The default name is ours to pick, so a second export of the day gets its own;
    // a folder the user named is refused when used (`exportBundle`).
    const contents = split ? "both" : redact ? "redacted" : "full";
    if (outDir === "") outDir = freeExportName(exportName(db, scope, contents));
    const { table: pricing } = await loadPricing();
    const result = await exportBundle(db, pricing, {
      scope,
      formats,
      outDir,
      redact,
      split,
      includeTranscript,
      zip,
      force,
    });
    const privacy = split ? "split (private/ + shareable/)" : contents;
    console.log(
      `Exported ${result.sessions} session${result.sessions === 1 ? "" : "s"} (${privacy}, ${[...formats].join(",")}) to ${result.zipPath ?? result.outDir}${result.skipped > 0 ? ` (${result.skipped} skipped)` : ""}`,
    );
    console.error(split ? SPLIT_EXPORT_NOTE : redact ? REDACTED_EXPORT_NOTE : FULL_EXPORT_NOTE);
    return 0;
  } catch (e) {
    console.error(`export failed: ${(e as Error).message}`);
    return 1;
  } finally {
    db.close();
  }
}

/** Commands that emit a passive "update available" notice when appropriate. */
const NOTIFY_COMMANDS = new Set([
  "projects",
  "sessions",
  "analyze",
  "doctor",
  "index",
  "stats",
  "audit",
  "insights",
  "report",
  "export",
  "pricing",
]);

/**
 * Commands that read or write the SQLite index, and therefore cannot honour a
 * one-invocation `--claude-dir` scope. `undefined` (the TUI) is checked
 * alongside them.
 *
 * The index always covers *every* configured Claude directory — that is what
 * lets the query layer aggregate with no root clause anywhere. So a one-off
 * scope is either silently ignored (a read command would still report the whole
 * portfolio) or quietly destructive (`index` would prune the directories it was
 * not pointed at). Refusing is the honest option; `claude-dir set` is the way to
 * scope these for real.
 */
const INDEX_BACKED = new Set(["index", "stats", "audit", "insights", "report", "export", "serve"]);

/** Whether the roots in effect came from `--claude-dir=` rather than config. */
const flagScoped = (): boolean => claudeRoots()[0]?.source === "flag";

async function runCommand(command: string | undefined, rest: string[]): Promise<number> {
  // `--help`/`-h` after any subcommand prints help and never performs the
  // action (`update --help` must not update, `serve --help` must not serve).
  if (command !== POSTER_COMMAND && (rest.includes("--help") || rest.includes("-h"))) {
    console.log(commandHelp(command ?? "") ?? HELP);
    return 0;
  }
  const json = rest.includes("--json");
  const positional = rest.filter((a) => !a.startsWith("--"));

  const invalid = argumentError(command, rest);
  if (invalid !== undefined) {
    console.error(`error: ${invalid}. See \`cc-analyzer help ${command}\`.`);
    return 2;
  }

  if (flagScoped() && (command === undefined || INDEX_BACKED.has(command))) {
    const name = command ?? "the interactive TUI";
    console.error(
      `error: --claude-dir cannot be used with \`${name}\`, which ${
        command === "index" ? "writes" : "reads"
      } the session index.\n` +
        "The index covers every configured Claude directory, so a one-off scope would be " +
        (command === "index"
          ? "destructive here: it would drop the rows of every directory it was not pointed at."
          : "ignored — you would still see the whole portfolio.") +
        "\nConfigure the directories instead, then reindex:\n" +
        "  cc-analyzer claude-dir set <path>\n" +
        "  cc-analyzer index",
    );
    return 2;
  }

  // Fire at dispatch time (before serve/tui block forever). `telemetry`, `version`,
  // and help are never tracked; undefined command means the TUI is launching.
  const TRACKED = new Set([
    "projects",
    "sessions",
    "analyze",
    "doctor",
    "index",
    "stats",
    "audit",
    "insights",
    "report",
    "export",
    "serve",
    "pricing",
    "update",
  ]);
  if (command === undefined || TRACKED.has(command)) {
    await maybeShowFirstRunNotice({ json });
    trackCommand(command ?? "tui");
  }

  switch (command) {
    case "projects":
      return cmdProjects(json);
    case "sessions":
      return cmdSessions(positional[0], json);
    case "analyze": {
      const withClaude = rest.includes("--with-claude");
      const md = rest.includes("--md");
      const html = rest.includes("--html");
      const redact = rest.includes("--redact");
      const includeTranscript = rest.includes("--include-transcript");
      const { value: out, missing: outMissing, rest: restOut } = takeFlagValue(rest, "--out");
      if (outMissing) return needsValue("--out");
      // `--model x` puts its value where the positional filter can't see it's a
      // flag argument, so strip the flag+value before resolving the id.
      const {
        value: model,
        missing: modelMissing,
        rest: rest2,
      } = takeFlagValue(restOut, "--model");
      if (modelMissing) return needsValue("--model");
      if (json && withClaude) {
        console.error("error: --json cannot be combined with --with-claude.");
        return 2;
      }
      if (md && withClaude) {
        console.error("error: --md cannot be combined with --with-claude.");
        return 2;
      }
      if (html && withClaude) {
        console.error("error: --html cannot be combined with --with-claude.");
        return 2;
      }
      if (json && md) {
        console.error("error: --json and --md cannot be used together.");
        return 2;
      }
      if (json && html) {
        console.error("error: --json and --html cannot be used together.");
        return 2;
      }
      if (md && html) {
        console.error("error: --md and --html cannot be used together.");
        return 2;
      }
      if (out !== undefined && !json && !md && !html) {
        console.error("error: --out requires --json, --md, or --html.");
        return 2;
      }
      if (out !== undefined && out.trim() === "") {
        console.error("error: --out needs a file path.");
        return 2;
      }
      if (rest.includes("--force") && out === undefined) {
        console.error("error: --force requires --out.");
        return 2;
      }
      const args = rest2.filter((a) => !a.startsWith("--"));
      return cmdAnalyze(args[0], json, {
        force: rest.includes("--force"),
        withClaude,
        model,
        md,
        html,
        out,
        redact,
        includeTranscript,
      });
    }
    case "doctor":
      return cmdDoctor(positional[0], json);
    case "archive":
      return cmdArchive(
        positional[0],
        positional.slice(1),
        rest.includes("--force"),
        rest.includes("--new"),
      );
    case "index":
      if (rest.includes("--rebuild") && rest.includes("--check")) {
        console.error("error: --rebuild and --check cannot be used together.");
        return 2;
      }
      return cmdIndex(rest.includes("--rebuild"), rest.includes("--check"));
    case "stats":
      return cmdStats(json, rest.includes("--current"));
    case "audit":
      return cmdAudit(json);
    case "insights":
      return cmdInsights(json);
    case "report": {
      const md = rest.includes("--md");
      // Two different renderings of the same digest — asking for both hides one.
      if (md && json) {
        console.error("error: --md and --json cannot be used together.");
        return 2;
      }
      return cmdReport(json, md, weekArg(rest), rest.includes("--redact"));
    }
    case "export":
      return cmdExport(rest);
    case "serve": {
      const { value: portRaw, missing: portMissing, rest: rest1 } = takeFlagValue(rest, "--port");
      if (portMissing) return needsValue("--port");
      let port: number | undefined;
      if (portRaw !== undefined) {
        const parsed = Number(portRaw);
        if (!/^\d+$/.test(portRaw) || parsed < 1 || parsed > 65535) {
          console.error(`error: invalid --port '${portRaw}' (expected an integer 1-65535).`);
          return 2;
        }
        port = parsed;
      }
      const { value: host, missing: hostMissing } = takeFlagValue(rest1, "--host");
      if (hostMissing) return needsValue("--host");
      const allowHosts = takeFlagValues(rest1, "--allow-host");
      if (allowHosts === null) return needsValue("--allow-host");
      const { hostName } = await import("../web/loopback.ts");
      const badHost = allowHosts.find((h) => hostName(h) === undefined);
      if (badHost !== undefined) {
        console.error(`error: invalid --allow-host '${badHost}' (expected a host name).`);
        return 2;
      }
      const { runServe } = await import("../web/server.ts");
      return await runServe({
        port,
        host,
        allowHosts,
        readOnly: rest.includes("--read-only"),
        refresh: rest.includes("--refresh"),
        open: rest.includes("--open"),
      });
    }
    case "pricing":
      if (positional[0] === "update") return cmdPricingUpdate();
      console.error("usage: cc-analyzer pricing update");
      return 2;
    case "update":
      return cmdUpdate(rest.includes("--check"));
    case "version":
    case "--version":
    case "-v":
      console.log(VERSION);
      return 0;
    case "telemetry":
      return cmdTelemetry(positional[0]);
    case "cost-basis":
      return cmdCostBasis(positional[0]);
    case "claude-dir":
      return cmdClaudeDir(positional[0], positional.slice(1));
    // Hidden re-entry point: the detached child that delivers one telemetry
    // event after its parent has exited. Reads argv directly (the payload is
    // JSON, not a flag) and prints nothing. Never itself tracked.
    case POSTER_COMMAND:
      return await runTelemetryPoster(rest[0], rest[1]);
    case undefined: {
      const { runTui } = await import("../tui/run.tsx");
      return await runTui();
    }
    case "help":
    case "--help":
    case "-h": {
      const [topic] = positional;
      const help = topic === undefined || topic === "help" ? HELP : commandHelp(topic);
      if (help === undefined) return unknownCommand(topic as string);
      console.log(help);
      return 0;
    }
    default:
      return unknownCommand(command);
  }
}

/**
 * Pull `--claude-dir=<path>` (repeatable, or one `PATH`-style list) out of argv
 * and apply it before anything resolves a directory.
 *
 * Only the `--flag=value` form is accepted, matching `--port=`/`--host=`: the
 * space-separated form would leave the path in argv as a positional and quietly
 * break `sessions <projectId>`.
 */
function applyClaudeDirFlag(argv: string[]): string[] | null {
  const PREFIX = "--claude-dir=";
  if (argv.includes("--claude-dir")) {
    console.error("error: --claude-dir takes its value inline, as --claude-dir=<path>.");
    return null;
  }
  const flags = argv.filter((a) => a.startsWith(PREFIX));
  const paths = flags.flatMap((a) => splitRootList(a.slice(PREFIX.length)));
  if (flags.length > 0 && paths.length === 0) {
    console.error("error: --claude-dir=<path> needs a path.");
    return null;
  }
  if (paths.length > 0) setClaudeRootsOverride(paths);
  return argv.filter((a) => !a.startsWith(PREFIX));
}

async function main(): Promise<number> {
  // Strip the global flag before the command is read, so it may appear anywhere.
  const argv = applyClaudeDirFlag(process.argv.slice(2));
  if (argv === null) return 2;
  const [command, ...rest] = argv;
  let code: number;
  try {
    code = await runCommand(command, rest);
    // Best-effort, non-blocking "update available" notice for quick commands.
    if (command && NOTIFY_COMMANDS.has(command) && !rest.includes("--json")) {
      await maybeNotifyUpdate();
    }
  } catch (error) {
    console.error(`error: ${indexErrorMessage(error)}`);
    code = 1;
  }
  await flushTelemetry();
  return code;
}

const exitCode = await main();
// Quitting the TUI cancels a run without waiting for it. Only one that does not
// end when asked is worth a word.
const stopping = setTimeout(
  () => console.error("Stopping the Claude run… (ctrl-c to stop it at once)"),
  500,
);
await stopClaudeRuns();
clearTimeout(stopping);
process.exit(exitCode);
