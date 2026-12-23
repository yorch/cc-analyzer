import type { SessionAnalysis } from "../core/analyze.ts";
import {
  buildContextGrowth,
  buildTurnSeries,
  burstAttributionNote,
  cumulativeShares,
  shareOf,
  turnCostShape,
  turnFlags,
} from "../core/chart-series.ts";
import {
  type CostBasis,
  costFramingNote,
  costNoun,
  costWords,
  unpricedNote,
} from "../core/cost-framing.ts";
import {
  digestPrivacyNote,
  digestSummaryRows,
  formatDigestDelta,
  isEmptyPeriod,
  isPeriodInProgress,
  newestWeekHint,
  otherProjectsLabel,
  WEEK_IN_PROGRESS_NOTE,
  type WeeklyDigest,
} from "../core/digest.ts";
import type { IndexStatus } from "../core/index-status-types.ts";
import {
  PARSE_COVERAGE_MAX_UNPARSED_SHARE,
  PORTFOLIO_DIAGNOSTIC_CODES,
  type PortfolioDiagnostic,
} from "../core/portfolio-diagnostics.ts";
import type { TokenCounts } from "../core/pricing.ts";
import { type KnownLabel, labelProjects, projectDisplayName } from "../core/project-labels.ts";
import { ownValue } from "../core/records.ts";
import { buildSessionDiagnostics } from "../core/session-diagnostics.ts";
import {
  OUTCOME_CAVEAT,
  outcomeRows,
  retriesText,
  sessionOutcomes,
  whatIfNotes,
} from "../core/session-insights.ts";
import {
  formatSignalValue,
  type SessionsEvidence,
  SIGNAL_INFO,
  scopeLabel,
} from "../core/session-signals.ts";
import { SETUP_AUDIT_CAVEAT, type SetupAudit } from "../core/setup-audit.ts";
import type {
  BashCommandRow,
  CacheTtlSplit,
  ContextTax,
  ParseCoverageSummary,
  PortfolioStats,
  RetryStats,
  TestRunSummary,
  WhatIfRepricing,
} from "../core/stats.ts";
import {
  ATTRIBUTION_NOTE,
  CONTEXT_GROWTH_CAVEAT,
  CORRECTION_CAVEAT,
  type CorrectionStats,
  INDEXED_COST_CAVEAT,
  SKILL_COST_CAVEAT,
  type SkillUsageRow,
  THRASH_REREAD_MIN,
  THRASH_STREAK_MIN,
  WHATIF_CAVEAT,
} from "../core/stats-types.ts";
import { terminalSafe } from "../core/terminal-text.ts";
import {
  errorRate,
  formatCount,
  formatDuration,
  formatRelativeTime,
  formatSignedCount,
  formatSignedUSD,
  formatTokens,
  formatUSD,
  pct,
  pctEstimated,
  pctParsed,
  table,
  truncate,
} from "./format.ts";

export interface RenderOptions {
  color?: boolean;
  projectPath?: string;
  /** Display-only cost framing preference (`getCostBasis()`). Defaults to
   *  "api" (dollars read as a bill) when omitted. */
  costBasis?: CostBasis;
  /** Every indexed project's (label, root) pair (`knownLabelPairs`). Ranked
   *  project tables are LIMIT-ed, so the "claude dir" column is decided over
   *  these too — a top-N holding one root's projects must still show it when
   *  the index has several roots. Absent = judge by the rendered rows only. */
  known?: readonly KnownLabel[];
}

const ANSI = {
  reset: "\u001B[0m",
  bold: "\u001B[1m",
  dim: "\u001B[2m",
  amber: "\u001B[38;5;214m",
  green: "\u001B[38;5;114m",
};

function paint(enabled: boolean, codes: string, value: string): string {
  return enabled ? `${codes}${value}${ANSI.reset}` : value;
}

function reportTitle(title: string, options: RenderOptions): string {
  return paint(options.color === true, `${ANSI.bold}${ANSI.amber}`, `◆ ${title}`);
}

function section(title: string, options: RenderOptions): string {
  return paint(options.color === true, `${ANSI.bold}${ANSI.amber}`, `▸ ${title}`);
}

function muted(value: string, options: RenderOptions): string {
  return paint(options.color === true, ANSI.dim, value);
}

function healthy(value: string, options: RenderOptions): string {
  return paint(options.color === true, ANSI.green, value);
}

/** The shape every findings block renders: the `session-diagnostics.ts` house
 * style, shared by session diagnostics, portfolio insights, and audit findings. */
interface FindingLike {
  severity: "info" | "warning";
  title: string;
  evidence: string;
  action: string;
}

/**
 * Append a findings block: severity glyph + title, the evidence, then the next
 * action. `project` is the optional middle line the portfolio insights add for
 * project-scoped findings, `after` the lines they add below the action; the
 * other surfaces omit both.
 */
function pushFindings<T extends FindingLike>(
  lines: string[],
  findings: readonly T[],
  options: RenderOptions,
  project?: (finding: T) => string | null | undefined,
  after?: (finding: T) => string[],
): void {
  for (const finding of findings) {
    lines.push(`${finding.severity === "warning" ? "!" : "·"} ${finding.title}`);
    lines.push(`  ${finding.evidence}`);
    const scope = project?.(finding);
    if (scope) lines.push(muted(`  Project: ${scope}`, options));
    lines.push(muted(`  Next: ${finding.action}`, options));
    if (after) lines.push(...after(finding));
  }
}

/** A session reference as a shell argument. References are file names, nearly
 *  always a UUID; anything else is quoted so the printed command is safe to paste. */
const shellArg = (ref: string): string =>
  /^[\w][\w.~-]*$/.test(ref) ? ref : `'${ref.replaceAll("'", "'\\''")}'`;

/** The sessions a finding rests on, each as a command that opens it. Only the
 *  first list with sessions in it: the finding names the others in its evidence. */
function evidenceLines(finding: PortfolioDiagnostic, options: RenderOptions): string[] {
  const target = finding.evidenceTargets?.find(
    (t): t is SessionsEvidence => t.kind === "sessions" && (t.top?.length ?? 0) > 0,
  );
  if (!target?.top) return [];
  const scope = scopeLabel(target);
  const { title } = SIGNAL_INFO[target.signal];
  const count = target.sessions ?? target.top.length;
  return [
    muted(`  ${title}${scope ? ` (${scope})` : ""}, ${target.top.length} of ${count}:`, options),
    ...target.top.map(
      (s) =>
        `    cc-analyzer analyze ${shellArg(s.ref)}  ` +
        muted(
          `${formatSignalValue(target.signal, s)} · ${truncate(s.title ?? "(untitled)", 48)}`,
          options,
        ),
    ),
  ];
}

function totalTokens(t: TokenCounts): number {
  return (
    t.inputTokens + t.outputTokens + t.cacheWrite5mTokens + t.cacheWrite1hTokens + t.cacheReadTokens
  );
}

/** `topEntries`-shaped (sorted, limited), but human-readable prose rather than
 *  the raw "Bash:412, Read:298" the machine-facing core helper returns — the
 *  Session facts block is the one place these maps read as a sentence. */
function humanEntries(rec: Record<string, number>, limit = Number.POSITIVE_INFINITY): string {
  return Object.entries(rec)
    .sort((x, y) => y[1] - x[1])
    .slice(0, limit)
    .map(([k, n]) => `${k} ${n}`)
    .join(" · ");
}

/** Turns tables render at most this many rows; a session with more prints a
 *  truncation note and points at `--json` for the rest.
 *
 *  The rows are the costliest ones, not the first ones. A chronological cut
 *  answers "how did this session open", which is the one question a truncated
 *  turns table is never asked — and on a 400-turn session it reliably hid the
 *  turn the reader came for. Rows stay in cost order and carry their real turn
 *  number, so the ordering is visible rather than implied. */
const TURNS_ROW_CAP = 40;

/** Context-growth rows the report prints. A long session produces one entry
 *  per main-chain call, and the reading is entirely about the outliers — the
 *  tail of 200-token deltas is noise, and `--json` carries it for anyone who
 *  wants it. */
const CONTEXT_GROWTH_ROW_CAP = 10;

/** Render a full single-session analysis as a text report. */
export function renderSessionSummary(
  raw: SessionAnalysis,
  // `whatIf` is computed by the caller (it needs the pricing table, which the
  // renderer deliberately never sees) — absent, the section is skipped.
  options: RenderOptions & { whatIf?: WhatIfRepricing } = {},
): string {
  // Transcript text: no control code in it may reach the terminal.
  const a = terminalSafe(raw);
  const lines: string[] = [];
  const est = a.totals.cost.estimated ? " (estimated)" : "";

  lines.push(reportTitle(a.title ?? "(untitled session)", options));
  lines.push(muted(`${a.sessionId ?? "?"} · ${a.projectPath ?? "?"}`, options));
  if (a.gitBranches.length) lines.push(`  branch: ${a.gitBranches.join(", ")}`);
  if (a.versions.length) lines.push(`  cc version: ${a.versions.join(", ")}`);
  const unpriced = unpricedNote(a.pricingGaps.filter((g) => g.quality === "unpriced"));
  if (unpriced) lines.push(paint(options.color === true, ANSI.amber, `  ${unpriced}`));

  lines.push(`\n${section("Totals", options)}`);
  lines.push(
    table(
      ["metric", "value"],
      [
        ["cost", `${formatUSD(a.totals.cost.total)}${est}`],
        ["turns", String(a.totals.turns)],
        ["api calls", String(a.totals.apiCalls)],
        ["tool calls", String(a.totals.toolCalls)],
        ["tokens", formatCount(totalTokens(a.totals.tokens))],
        ["duration", formatDuration(a.durationMs)],
        ["active time", formatDuration(a.totals.activeMs)],
        ["web search / fetch", `${a.totals.webSearches} / ${a.totals.webFetches}`],
        [
          "subagent (sidechain)",
          a.totals.sidechainApiCalls > 0
            ? `${formatUSD(a.totals.sidechainCost)} over ${a.totals.sidechainApiCalls} calls`
            : "none",
        ],
        [
          "test runs",
          a.testRuns > 0 ? `${a.testRuns} (${a.testFailures} failed)` : "none detected",
        ],
        ["tool-call churn", retriesText(a)],
        // One corrections line when either counter fired; the shared
        // CORRECTION_CAVEAT prints once, under the table or in the finding below.
        ...(a.correctionTurns > 0 || a.interruptionTurns > 0
          ? [
              [
                "corrections",
                [
                  a.correctionTurns > 0
                    ? `${a.correctionTurns} correction turn${a.correctionTurns === 1 ? "" : "s"}` +
                      (a.totals.turns > 0 ? ` (${pct(a.correctionTurns / a.totals.turns)})` : "")
                    : "",
                  a.interruptionTurns > 0
                    ? `${a.interruptionTurns} interruption${a.interruptionTurns === 1 ? "" : "s"}`
                    : "",
                ]
                  .filter(Boolean)
                  .join(" · "),
              ],
            ]
          : []),
        // One thrash line, only when a signal is non-trivial (the "Actionable
        // diagnostics" section below carries the evidence and next step).
        ...(a.testFailStreak >= THRASH_STREAK_MIN || a.redundantReads >= THRASH_REREAD_MIN
          ? [
              [
                "thrash",
                [
                  a.testFailStreak >= THRASH_STREAK_MIN
                    ? `${a.testFailStreak} failing test runs in a row`
                    : "",
                  a.redundantReads >= THRASH_REREAD_MIN
                    ? `${a.redundantReads} redundant file reads`
                    : "",
                ]
                  .filter(Boolean)
                  .join(" · "),
              ],
            ]
          : []),
      ],
    ),
  );
  const framing = costFramingNote(options.costBasis ?? "api");
  if (framing) lines.push(muted(framing, options));
  const diagnostics = buildSessionDiagnostics(a);
  // A finding right below that carries the caveat says it once for both.
  const corrected = a.correctionTurns > 0 || a.interruptionTurns > 0;
  if (corrected && !diagnostics.some((d) => d.evidence.includes(CORRECTION_CAVEAT))) {
    lines.push(muted(CORRECTION_CAVEAT, options));
  }

  // Diagnostics sit right after Totals — the actionable read of the session,
  // never scrolled away by the reference tables below.
  lines.push(`\n${section("Actionable diagnostics", options)}`);
  if (diagnostics.length === 0) {
    lines.push(
      healthy("No notable context or cost patterns crossed the current thresholds.", options),
    );
  } else {
    pushFindings(lines, diagnostics, options);
  }

  lines.push(`\n${section("Cost by token category", options)}`);
  lines.push(
    table(
      ["category", "cost"],
      [
        ["input", formatUSD(a.totals.cost.input)],
        ["output", formatUSD(a.totals.cost.output)],
        ["cache write", formatUSD(a.totals.cost.cacheWrite)],
        ["cache read", formatUSD(a.totals.cost.cacheRead)],
      ],
    ),
  );

  // Cost per outcome: what the spend bought, in observable units. The row
  // set (and the absent-not-$0 rule) is the shared `outcomeRows`.
  const outcomes = outcomeRows(sessionOutcomes(a));
  if (outcomes.length) {
    lines.push(`\n${section("Cost per outcome", options)}`);
    lines.push(
      table(
        ["unit", "cost"],
        outcomes.map((r) => [r.label, formatUSD(r.cost)]),
        { align: ["left", "right"] },
      ),
    );
    lines.push(muted(OUTCOME_CAVEAT, options));
  }

  const modelRows = Object.entries(a.models)
    .sort((x, y) => y[1].cost.total - x[1].cost.total)
    .map(([m, u]) => [m, String(u.apiCalls), formatUSD(u.cost.total)]);
  if (modelRows.length) {
    lines.push(`\n${section("Models", options)}`);
    lines.push(table(["model", "calls", "cost"], modelRows, { align: ["left", "right", "right"] }));
  }

  // Session-scoped what-if: this session's token mix at other models' rates.
  const whatIf = terminalSafe(options.whatIf);
  if (whatIf && whatIf.rows.length > 0 && whatIf.summary.bestModel) {
    const s = whatIf.summary;
    lines.push(`\n${section("What-if repricing", options)}`);
    lines.push(
      table(
        ["model", "cost", "cheapest alternative", "at rate"],
        whatIf.rows.map((r) => {
          const alt = r.alternatives[0];
          return [r.model, formatUSD(r.cost), alt?.model ?? "-", alt ? formatUSD(alt.cost) : "-"];
        }),
        { align: ["left", "right", "left", "right"] },
      ),
    );
    lines.push(
      `  cheapest single model: ${s.bestModel} at ${formatUSD(s.bestCost)} ` +
        `(${formatSignedUSD(s.bestDelta)} vs actual)`,
    );
    for (const note of whatIfNotes(s)) lines.push(muted(note, options));
    lines.push(muted(WHATIF_CAVEAT, options));
  }

  const toolRows = Object.entries(a.tools).sort((x, y) => y[1] - x[1]);
  if (toolRows.length) {
    lines.push(`\n${section("Tools — per-tool counts with error rate", options)}`);
    lines.push(
      table(
        ["tool", "count", "errors", "err %"],
        toolRows.map(([t, c]) => {
          const errs = ownValue(a.toolErrors, t) ?? 0;
          return [t, String(c), String(errs), errorRate(errs, c)];
        }),
        { align: ["left", "right", "right", "right"] },
      ),
    );
  }

  const skillEntries = Object.entries(a.skills).sort((x, y) => y[1] - x[1]);
  if (skillEntries.length) {
    lines.push(
      `\n${section("Skills — per-skill uses, turn-scoped cost, and error rate", options)}`,
    );
    lines.push(
      table(
        ["skill", "uses", "turns", "turn $", "errors", "err %"],
        skillEntries.map(([s, n]) => {
          const attributed = ownValue(a.skillTurnCosts, s);
          const errs = ownValue(a.skillErrors, s) ?? 0;
          const errPct = errorRate(errs, n);
          return [
            s,
            String(n),
            String(attributed?.turns ?? 0),
            formatUSD(attributed?.cost ?? 0),
            String(errs),
            errPct,
          ];
        }),
        { align: ["left", "right", "right", "right", "right", "right"] },
      ),
    );
    lines.push(muted(SKILL_COST_CAVEAT, options));
  }
  // Per-burst subagent spend, when the session spawned any. The type column
  // is a best-effort prompt match (see SidechainBurst) — say so — and the
  // `Subagents:` line stays: it lists the exact types read off the Task
  // tool_uses, which the join can fail to attribute.
  if (a.sidechainBursts.length > 0) {
    lines.push(`\n${section("Subagent bursts", options)}`);
    lines.push(
      table(
        ["#", "type", "turn", "calls", "cost"],
        a.sidechainBursts.map((b, i) => [
          String(i + 1),
          b.subagentType ?? "(unmatched)",
          b.turnIndex !== undefined ? `#${b.turnIndex + 1}` : "-",
          String(b.apiCalls),
          formatUSD(b.cost),
        ]),
        { align: ["right", "left", "right", "right", "right"] },
      ),
    );
    const note = burstAttributionNote(a.sidechainBursts);
    if (note) lines.push(muted(note, options));
  }
  // The five session facts float unheaded between the tabled sections above and
  // below unless something is actually worth saying — a session with only
  // default permission mode and no bash/subagent activity prints no header at all.
  const factLines: string[] = [];
  if (a.subagents.length) factLines.push(`Subagents: ${a.subagents.join(", ")}`);
  if (a.filesTouched.length) factLines.push(`Files touched: ${a.filesTouched.length}`);
  if (Object.keys(a.stopReasons).length) {
    factLines.push(`Stop reasons: ${humanEntries(a.stopReasons)}`);
  }
  const modeCount = Object.keys(a.permissionModes).length;
  // Worth a line only when something other than plain "default" shows up.
  if (modeCount > 1 || (modeCount === 1 && !a.permissionModes.default)) {
    factLines.push(`Permission modes: ${humanEntries(a.permissionModes)}`);
  }
  if (Object.keys(a.bashCommands).length) {
    factLines.push(`Shell commands: ${humanEntries(a.bashCommands, 8)}`);
  }
  if (factLines.length) {
    lines.push(`\n${section("Session facts", options)}`);
    lines.push(...factLines);
  }

  const ranked = a.turns.length > TURNS_ROW_CAP;
  lines.push(`\n${section(ranked ? `Turns · top ${TURNS_ROW_CAP} by cost` : "Turns", options)}`);
  // `turnFlags()` is the one "is this turn worth flagging" predicate both
  // frontends render (interrupted / correction / retries / test failures /
  // redundant reads / tool errors); join by turn index rather than array
  // position since detail mode is the only mode this renderer ever sees.
  // Both per-turn predicates come off the SAME series: `turnFlags` (what went
  // wrong in this turn) and `turnCostShape` (what the turn's cost is made of).
  const points = buildTurnSeries(a);
  const flagsByTurn = new Map(points.map((t) => [t.index, turnFlags(t).join(" · ")]));
  const shapeByTurn = new Map(points.map((t) => [t.index, turnCostShape(t)]));
  // Ranked only when the cap actually bites: a session that fits prints its
  // whole narrative in order, which is the more useful reading of a short
  // session and keeps `#` monotonic wherever it can be.
  const shownTurns = ranked
    ? [...a.turns].sort((x, y) => y.cost.total - x.cost.total).slice(0, TURNS_ROW_CAP)
    : a.turns;
  // Share of the session's own spend, guarded by the shared `shareOf` — a $0
  // session prints 0%, never NaN%. `cum` only rides along on the ranked table,
  // where a running total answers "how much of this session is these N turns";
  // down a chronological list it would be a burn curve wearing a share's label.
  const sessionCost = a.totals.cost.total;
  const cum = ranked
    ? cumulativeShares(
        shownTurns.map((t) => t.cost.total),
        sessionCost,
      )
    : [];
  lines.push(
    table(
      ranked
        ? ["#", "cost", "share", "cum", "calls", "tools", "shape", "flags", "prompt"]
        : ["#", "cost", "share", "calls", "tools", "shape", "flags", "prompt"],
      shownTurns.map((t, i) => [
        String(t.index + 1),
        formatUSD(t.cost.total),
        pct(shareOf(t.cost.total, sessionCost)),
        ...(ranked ? [pct(cum[i] ?? 0)] : []),
        String(t.apiCalls.length),
        String(Object.values(t.toolCounts).reduce((s, n) => s + n, 0)),
        shapeByTurn.get(t.index)?.label ?? "",
        flagsByTurn.get(t.index) ?? "",
        truncate(t.prompt || "(no text)", ranked ? 34 : 48),
      ]),
      {
        align: ranked
          ? ["right", "right", "right", "right", "right", "right", "left", "left", "left"]
          : ["right", "right", "right", "right", "right", "left", "left", "left"],
      },
    ),
  );
  // The `shape` column is a two-word label; this legend is where its detail
  // sentence lives in a fixed-width table. Printed only when some turn on
  // screen actually carries a shape — most sessions have a few, not all.
  const shapesShown = new Map(
    shownTurns
      .map((t) => shapeByTurn.get(t.index))
      .filter((shape): shape is NonNullable<typeof shape> => shape !== undefined)
      .map((shape) => [shape.kind, shape]),
  );
  if (shapesShown.size > 0) {
    lines.push(
      muted(
        `Shape — why the turn cost what it did: ${[...shapesShown.values()]
          .map((shape) => `${shape.label} = ${shape.detail.split(" — ")[1] ?? shape.detail}`)
          .join(" · ")}.`,
        options,
      ),
    );
  }
  if (ranked) {
    lines.push(
      muted(
        `Ranked by cost, not session order — ${a.turns.length - TURNS_ROW_CAP} cheaper turns ` +
          "not shown; use --json for the full timeline.",
        options,
      ),
    );
  }

  // What actually filled the context window, attributed to the calls whose
  // steps put it there. Ranked by size (the whole point is the outliers) and
  // capped, since a long session has one entry per main-chain call.
  const growth = buildContextGrowth(a);
  if (growth.entries.length > 0) {
    lines.push(`\n${section("Context growth", options)}`);
    const top = [...growth.entries]
      .sort((x, y) => y.deltaTokens - x.deltaTokens)
      .slice(0, CONTEXT_GROWTH_ROW_CAP);
    lines.push(
      table(
        ["turn", "call", "tokens", "share", "issued by"],
        top.map((e) => [
          `#${e.turnIndex + 1}`,
          String(e.callIndex + 1),
          formatCount(e.deltaTokens),
          pct(e.share),
          truncate(e.steps.join(", ") || "(no tool steps)", 48),
        ]),
        { align: ["right", "right", "right", "right", "left"] },
      ),
    );
    const notes = [`${formatCount(growth.totalTokens)} tokens attributed across the session`];
    if (growth.entries.length > top.length) {
      notes.push(`${growth.entries.length - top.length} smaller contributors not shown`);
    }
    if (growth.skippedAcrossCompactions > 0) {
      notes.push(
        `${growth.skippedAcrossCompactions} call pair${
          growth.skippedAcrossCompactions === 1 ? "" : "s"
        } skipped across a compaction`,
      );
    }
    lines.push(muted(`${notes.join(" · ")}.`, options));
    lines.push(muted(CONTEXT_GROWTH_CAVEAT, options));
  }

  return lines.join("\n");
}

/**
 * Render the setup audit: an inventory summary block, then the findings with
 * warnings first. The audit compares live config against historical sessions,
 * so the caveat line is part of the report, not decoration.
 */
export function renderSetupAudit(raw: SetupAudit, options: RenderOptions = {}): string {
  const audit = terminalSafe(raw);
  const lines: string[] = [];
  const c = audit.counts;
  const inv = audit.inventory;

  lines.push(reportTitle("cc-analyzer · setup audit", options));
  // Every scanned root, not just the primary: with several configured, naming
  // one would misreport where the inventory below actually came from.
  lines.push(muted(`${inv.claudeDirs.join(", ")}${inv.present ? "" : " (not found)"}`, options));

  lines.push(`\n${section("Inventory", options)}`);
  const mcpScope =
    c.mcpServers > 0 ? ` (${c.mcpGlobal} global, ${c.mcpProject} project-scoped)` : "";
  lines.push(
    table(
      ["item", "installed"],
      [
        ["skills", String(c.skills)],
        ["subagents", String(c.agents)],
        [
          "plugins",
          c.plugins > 0 ? `${c.plugins} (${inv.plugins.map((p) => p.name).join(", ")})` : "0",
        ],
        ["mcp servers", `${c.mcpServers}${mcpScope}`],
        [
          "hooks",
          c.hooks > 0
            ? `${c.hooks} across ${c.hookEvents} ${c.hookEvents === 1 ? "event" : "events"}`
            : "0",
        ],
        [
          "permission rules",
          `${c.permissionAllow} allow · ${c.permissionDeny} deny · ${c.permissionAsk} ask`,
        ],
        ["model", inv.model ?? "(not pinned)"],
      ],
    ),
  );

  // Per-plugin rollup: what each installed plugin actually did. Only worth a
  // table when at least one plugin is installed.
  if (audit.plugins.length > 0) {
    lines.push(`\n${section("Plugins", options)}`);
    lines.push(
      table(
        ["plugin", "skills", "subagents", "invocations", "turn $", "last used"],
        audit.plugins.map((p) => [
          `${truncate(p.plugin, 28)}${p.disabled ? " (disabled)" : ""}`,
          `${p.skillsUsed}/${p.skillsShipped}`,
          `${p.agentsUsed}/${p.agentsShipped}`,
          formatCount(p.invocations),
          formatUSD(p.attributedCost),
          p.lastUsed ?? "—",
        ]),
        { align: ["left", "right", "right", "right", "right", "left"] },
      ),
    );
    lines.push(muted(SKILL_COST_CAVEAT, options));
  }

  lines.push(`\n${section("Findings", options)}`);
  if (audit.findings.length === 0) {
    lines.push(
      healthy("Everything installed is in use, and nothing crossed a threshold.", options),
    );
  } else {
    pushFindings(lines, audit.findings, options);
  }

  lines.push(`\n${muted(SETUP_AUDIT_CAVEAT, options)}`);
  return lines.join("\n");
}

/**
 * Render the portfolio insights: ranked findings from the bun-free rules
 * engine, warnings first, each with its observed evidence and next action —
 * the portfolio-wide sibling of the per-session "Actionable diagnostics".
 */
export function renderPortfolioInsights(
  raw: PortfolioDiagnostic[],
  options: RenderOptions = {},
  knownRaw: readonly KnownLabel[] = [],
): string {
  const diagnostics = terminalSafe(raw);
  const known = terminalSafe(knownRaw);
  const lines: string[] = [];
  const ruleCount = PORTFOLIO_DIAGNOSTIC_CODES.length;

  lines.push(reportTitle("cc-analyzer · portfolio insights", options));
  lines.push(muted("Named heuristics over the whole indexed portfolio — not a score.", options));
  const framingNote = costFramingNote(options.costBasis ?? "api");
  if (framingNote) lines.push(muted(framingNote, options));

  lines.push(`\n${section("Findings", options)}`);
  if (diagnostics.length === 0) {
    lines.push(
      healthy(
        `No findings — the portfolio looks healthy by every rule (${ruleCount} rules checked).`,
        options,
      ),
    );
  } else {
    // A portfolio finding may be unscoped, in which case there is no project
    // line to print at all.
    // Labelled over the whole finding set (never a subset) so a `[root]` suffix
    // appears only when two roots really hold the same project name. Findings
    // without a recorded root (unscoped or older) keep the bare name.
    const name = (d: PortfolioDiagnostic) =>
      projectDisplayName(d.projectPath, d.projectId ?? "", d.projectAlias);
    const scoped = diagnostics.filter((d) => d.projectId && d.claudeDir !== undefined);
    // `known` is every indexed project (see `knownLabelPairs`): the findings are
    // a ranked slice, so a twin in another root may not be among them.
    const labelled = labelProjects(scoped, name, (d) => d.claudeDir ?? "", known);
    pushFindings(
      lines,
      diagnostics,
      options,
      (d) =>
        d.projectId ? (d.claudeDir !== undefined ? labelled.label(d) : name(d)) : d.projectPath,
      (d) => evidenceLines(d, options),
    );
    lines.push(
      muted(
        `\n${diagnostics.length} of ${ruleCount} rules fired. The web app (\`cc-analyzer serve\`) links every ` +
          "finding to the full list of sessions behind it.",
        options,
      ),
    );
  }

  return lines.join("\n");
}

/**
 * Render the weekly digest as a terminal report: the period headline with
 * signed deltas against the prior period, then the period-scoped sections, then
 * the current-state insight snapshot. `cc-analyzer report --md` prints the
 * markdown from `buildDigestMarkdown` instead; both read the same digest object,
 * so the two renderings cannot disagree about a number.
 */
export function renderWeeklyDigest(raw: WeeklyDigest, options: RenderOptions = {}): string {
  const d = terminalSafe(raw);
  const lines: string[] = [];
  const h = d.headline;
  const change = formatDigestDelta;

  lines.push(reportTitle("cc-analyzer · weekly digest", options));
  lines.push(
    muted(`${d.period.start} → ${d.period.end} · vs ${d.prior.start} → ${d.prior.end}`, options),
  );
  if (isPeriodInProgress(d)) lines.push(WEEK_IN_PROGRESS_NOTE);
  lines.push(muted(digestPrivacyNote(d), options));
  const framingNote = costFramingNote(d.costBasis);
  if (framingNote) lines.push(muted(framingNote, options));

  lines.push(`\n${section("Summary", options)}`);
  if (isEmptyPeriod(d)) {
    lines.push("No sessions in this period.");
    if (h.sessions.prior > 0) {
      lines.push(
        muted(
          `Prior period: ${h.sessions.prior} ${h.sessions.prior === 1 ? "session" : "sessions"} · ` +
            `${formatUSD(h.cost.prior)}.`,
          options,
        ),
      );
    }
    const hint = newestWeekHint(d);
    if (hint) lines.push(hint);
  } else {
    lines.push(
      table(
        ["metric", "this period", "prior", "change"],
        digestSummaryRows(d, [
          costNoun(d.costBasis),
          "sessions",
          "active time",
          "tokens (in+out)",
          "cache tokens",
        ]),
        { align: ["left", "right", "right", "right"] },
      ),
    );

    if (d.projects.length) {
      // Two roots can hold a project for the same cwd, so a ranked list needs
      // a root column the moment more than one root is in play — the same
      // decision `cmdProjects` makes, applied here because the digest table
      // has room for the full column instead of a suffixed label.
      const { multiRoot, rootLabel } = labelProjects(
        d.projects,
        (p) => projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
        (p) => p.claudeDir,
        d.knownLabels,
      );
      const cells = (
        name: string,
        row: Pick<WeeklyDigest["projects"][number], "cost" | "sessions" | "delta">,
        root: string,
      ): string[] => {
        const base = [
          formatUSD(row.cost),
          String(row.sessions),
          change(row.delta, formatUSD),
          truncate(name, 44),
        ];
        return multiRoot ? [...base, truncate(root, 24)] : base;
      };
      const rows = d.projects.map((p) =>
        cells(
          projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
          p,
          rootLabel(p.claudeDir),
        ),
      );
      if (d.otherProjects) {
        rows.push(cells(otherProjectsLabel(d.otherProjects), d.otherProjects, ""));
      }
      lines.push(`\n${section("Top projects", options)}`);
      lines.push(
        table(
          multiRoot
            ? ["cost", "sessions", "change", "project", "claude dir"]
            : ["cost", "sessions", "change", "project"],
          rows,
          {
            align: multiRoot
              ? ["right", "right", "right", "left", "left"]
              : ["right", "right", "right", "left"],
          },
        ),
      );
    }

    if (d.models.length) {
      lines.push(`\n${section("Models", options)}`);
      lines.push(
        table(
          ["model", "calls", "cost", "prior"],
          d.models.map((m) => [
            truncate(m.model, 32),
            formatSignedCount(m.calls),
            formatUSD(m.cost),
            formatUSD(m.priorCost),
          ]),
          { align: ["left", "right", "right", "right"] },
        ),
      );
    }

    const r = d.reliability;
    lines.push(`\n${section("Cache & reliability", options)}`);
    lines.push(
      table(
        ["signal", "value"],
        [
          [
            "cache",
            `${formatUSD(d.cache.writeCost)} written · ${formatUSD(d.cache.readCost)} read · ` +
              `about ${formatUSD(d.cache.waste)} wasted`,
          ],
          [
            "tool calls",
            `${formatSignedCount(r.toolCalls)} (${formatSignedCount(r.toolErrors)} errors, ` +
              `${pct(r.toolErrorRate, 1)})`,
          ],
          [
            "test runs",
            r.testRuns > 0
              ? `${formatSignedCount(r.testRuns)} (${formatSignedCount(r.testFailures)} failed) · ` +
                `worst streak ${r.worstTestFailStreak}`
              : "none detected",
          ],
          [
            "churn",
            `${formatSignedCount(r.retries)} repeated calls · ${formatSignedCount(r.redundantReads)} redundant reads`,
          ],
          [
            "corrections",
            `${formatSignedCount(r.correctionTurns)} of ${formatSignedCount(r.turns)} turns ` +
              `(${pct(r.correctionShare)}) · ` +
              `${formatSignedCount(r.interruptionTurns)} interrupted`,
          ],
        ],
      ),
    );
    if (r.correctionTurns > 0 || r.interruptionTurns > 0) {
      lines.push(muted(CORRECTION_CAVEAT, options));
    }

    if (d.skills.length) {
      lines.push(`\n${section("Skills · cost of the turns that invoked them", options)}`);
      lines.push(
        table(
          ["skill", "invoc", "turns", "turn $"],
          d.skills.map((s) => [
            truncate(s.name, 28),
            formatSignedCount(s.invocations),
            formatSignedCount(s.attributedTurns),
            formatUSD(s.attributedCost),
          ]),
          { align: ["left", "right", "right", "right"] },
        ),
      );
      lines.push(muted(SKILL_COST_CAVEAT, options));
    }
  }

  lines.push(`\n${section("Insights · current state, whole portfolio", options)}`);
  if (d.insights.length === 0) {
    lines.push(healthy("No findings — the portfolio looks healthy by every rule.", options));
  } else {
    pushFindings(lines, d.insights, options);
  }

  lines.push(
    `\n${muted(
      `${ATTRIBUTION_NOTE} Insights above are current state, not period-scoped.`,
      options,
    )}`,
  );
  lines.push(
    muted(`Paste-ready markdown: cc-analyzer report --md${d.redacted ? " --redact" : ""}`, options),
  );
  return lines.join("\n");
}

/**
 * One line of portfolio parse coverage for the freshness surfaces
 * (`cc-analyzer index --check`). Read straight off the indexed rows — no
 * session file is re-parsed to produce it.
 */
export function renderParseCoverageLine(c: ParseCoverageSummary): string {
  if (c.lines === 0) return "Parse coverage: no indexed lines yet.";
  const clean = pctParsed(c.unparsedShare);
  const tail =
    c.unparsedShare >= PARSE_COVERAGE_MAX_UNPARSED_SHARE
      ? " — run `cc-analyzer update`; the session format may have moved ahead of this parser."
      : "";
  return (
    `Parse coverage: ${clean} of ${formatCount(c.lines)} indexed lines fully parsed ` +
    `(${formatCount(c.parseErrors)} unreadable, ${formatCount(c.unknownEvents)} unknown events)${tail}`
  );
}

/** The shared portfolio shape plus the CLI's terminal-only extras. */
export interface PortfolioView extends PortfolioStats {
  index: IndexStatus;
  ttl: CacheTtlSplit;
  bash: BashCommandRow[];
  skills: SkillUsageRow[];
  tests: TestRunSummary;
  retries: RetryStats;
  corrections: CorrectionStats;
  concurrency: { peak: number; parallelDayShare: number };
  contextTax: ContextTax;
  whatIf: WhatIfRepricing;
  costBasis: CostBasis;
}

/** Render portfolio-wide or project-scoped analytics as a text report. */
export function renderStats(raw: PortfolioView, rawOptions: RenderOptions = {}): string {
  const v = terminalSafe(raw);
  const options = terminalSafe(rawOptions);
  const lines: string[] = [];
  const s = v.summary;
  const range = s.firstDay && s.lastDay ? `${s.firstDay} → ${s.lastDay}` : "-";
  const estimatedSharePct = pctEstimated(s.estimatedShare);
  const estPct = s.estimatedShare > 0 ? ` (${estimatedSharePct} estimated)` : "";

  const d = v.duration;
  const dist = v.distribution;
  const rr = v.runRate;
  const sc = v.sidechain;
  const ioTokens = s.inputTokens + s.outputTokens;
  const cacheTokens = s.cacheWriteTokens + s.cacheReadTokens;
  const costBasis = options.costBasis ?? "api";
  const words = costWords(costBasis);
  lines.push(
    reportTitle(
      options.projectPath ? `cc-analyzer · ${options.projectPath}` : "cc-analyzer · portfolio",
      options,
    ),
  );
  const sessionCount = `${s.sessions} ${s.sessions === 1 ? "session" : "sessions"}`;
  const projectCount = `${s.projects} ${s.projects === 1 ? "project" : "projects"}`;
  const scopeSummary = options.projectPath
    ? `· ${sessionCount} · ${range}`
    : `· ${sessionCount} · ${projectCount} · ${range}`;
  lines.push(
    `${paint(
      options.color === true,
      ANSI.bold,
      `${formatUSD(s.cost)} total, est. ${costNoun(costBasis)} (API rates)`,
    )}  ${muted(scopeSummary, options)}`,
  );
  lines.push(
    muted(
      `${formatTokens(ioTokens, cacheTokens)} · ${formatDuration(d.totalActiveMs)} active ` +
        `(${pct(d.activeShare)} of session time)`,
      options,
    ),
  );
  const refreshed = v.index.lastRefreshedAt
    ? formatRelativeTime(Date.parse(v.index.lastRefreshedAt))
    : "unknown";
  lines.push(
    v.index.stale
      ? paint(
          options.color === true,
          ANSI.amber,
          `Index behind · ${v.index.added} new · ${v.index.changed} changed · ` +
            `${v.index.deleted} deleted · run cc-analyzer index`,
        )
      : muted(`Index refreshed ${refreshed}`, options),
  );
  const framingNote = costFramingNote(costBasis);
  if (framingNote) lines.push(muted(framingNote, options));
  lines.push(muted(INDEXED_COST_CAVEAT, options));
  const unpriced = unpricedNote(s.unpriced);
  if (unpriced) {
    lines.push(
      paint(
        options.color === true,
        ANSI.amber,
        `${unpriced} Run cc-analyzer pricing update, then cc-analyzer index.`,
      ),
    );
  }

  lines.push(`\n${section("Activity", options)}`);
  lines.push(
    table(
      ["metric", "value"],
      [
        [
          "pricing",
          [estPct && `${estimatedSharePct} estimated`, unpriced && "some usage unpriced"]
            .filter(Boolean)
            .join(" · ") || "exact",
        ],
        ["tokens (in/out)", `${formatCount(s.inputTokens)} / ${formatCount(s.outputTokens)}`],
        [
          "cache tokens (w/r)",
          `${formatCount(s.cacheWriteTokens)} / ${formatCount(s.cacheReadTokens)}`,
        ],
        [
          "time with claude",
          `${formatDuration(d.totalMs)} (${formatDuration(d.totalActiveMs)} active, ${pct(d.activeShare)})`,
        ],
        [
          "session duration",
          `median ${formatDuration(d.medianMs)} · p90 ${formatDuration(d.p90Ms)}`,
        ],
        [
          "session cost",
          `median ${formatUSD(dist.p50)} · p90 ${formatUSD(dist.p90)} · p99 ${formatUSD(dist.p99)}`,
        ],
        [
          `${words.spend} concentration`,
          dist.topDecileShare !== null
            ? `top 10% of sessions carry ${pct(dist.topDecileShare)} of ${words.spend}`
            : "n/a (fewer than 10 sessions)",
        ],
        [
          "streaks",
          `${v.streaks.currentStreak}d current · ${v.streaks.longestStreak}d longest · ${v.streaks.last30ActiveDays}/30 days active`,
        ],
        [
          `run rate (${rr.month})`,
          `${formatUSD(rr.monthToDate)} to date → ~${formatUSD(rr.projected)} projected ` +
            `${costNoun(costBasis)} (prev month ${formatUSD(rr.prevMonthTotal)})`,
        ],
      ],
    ),
  );

  lines.push(`\n${section("Efficiency & reliability", options)}`);
  lines.push(
    table(
      ["signal", "value"],
      [
        [
          `subagent ${words.spend}`,
          sc.cost > 0
            ? `${formatUSD(sc.cost)} (${pct(sc.share)} of total, ${formatCount(sc.calls)} calls)`
            : "none",
        ],
        [
          "cache write TTL",
          `${formatCount(v.ttl.write5mTokens)} @5m / ${formatCount(v.ttl.write1hTokens)} @1h`,
        ],
        [
          "test runs",
          v.tests.runs > 0
            ? `${v.tests.runs} (${pct(v.tests.failureRate)} failed, ${v.tests.sessions} sessions)`
            : "none detected",
        ],
        [
          "tool-call churn",
          v.retries.total > 0
            ? `${v.retries.total} repeated identical calls in ${v.retries.sessions} ${
                v.retries.sessions === 1 ? "session" : "sessions"
              }`
            : "none",
        ],
        [
          "corrections",
          v.corrections.correctionTurns > 0 || v.corrections.interruptionTurns > 0
            ? `${formatCount(v.corrections.correctionTurns)} correction turns ` +
              `(${pct(v.corrections.correctionShare)} of ${formatCount(v.corrections.turns)} turns) · ` +
              `${formatCount(v.corrections.interruptionTurns)} interrupted`
            : "none detected",
        ],
        [
          "parallel sessions",
          `peak ${v.concurrency.peak} · ${pct(v.concurrency.parallelDayShare)} of days overlapped`,
        ],
      ],
    ),
  );
  if (v.corrections.correctionTurns > 0 || v.corrections.interruptionTurns > 0) {
    lines.push(muted(CORRECTION_CAVEAT, options));
  }

  if (dist.buckets.some((b) => b.count > 0)) {
    lines.push(`\n${section("Session cost distribution", options)}`);
    const maxCount = Math.max(...dist.buckets.map((b) => b.count), 1);
    lines.push(
      table(
        ["bucket", "sessions", ""],
        dist.buckets.map((b) => [
          b.label,
          String(b.count),
          "█".repeat(Math.round((b.count / maxCount) * 24)),
        ]),
        { align: ["left", "right", "left"] },
      ),
    );
  }

  if (v.byMonth.length) {
    lines.push(`\n${section(`${words.Spend} by month`, options)}`);
    lines.push(
      table(
        ["month", "cost", "sessions", "tokens"],
        v.byMonth.map((m) => [
          m.month,
          formatUSD(m.cost),
          String(m.sessions),
          formatTokens(m.ioTokens, m.cacheTokens),
        ]),
        { align: ["left", "right", "right", "right"] },
      ),
    );
  }

  if (v.byProject.length) {
    // Two roots can hold a project for the same cwd, so a ranked list needs a
    // root column the moment more than one root is in play — the CLI table
    // has room for the full column instead of the suffixed label the
    // space-constrained surfaces use (see `labelProjects`'s docstring).
    const { multiRoot, rootLabel } = labelProjects(
      v.byProject,
      (p) => projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
      (p) => p.claudeDir,
      options.known,
    );
    lines.push(`\n${section("Top projects by cost", options)}`);
    lines.push(
      table(
        multiRoot
          ? ["cost", "tokens", "sessions", "project", "claude dir"]
          : ["cost", "tokens", "sessions", "project"],
        v.byProject.map((p) => {
          const base = [
            formatUSD(p.cost),
            formatTokens(p.ioTokens, p.cacheTokens),
            String(p.sessions),
            truncate(projectDisplayName(p.projectPath, p.projectId, p.projectAlias), 52),
          ];
          return multiRoot ? [...base, truncate(rootLabel(p.claudeDir), 24)] : base;
        }),
        {
          align: multiRoot
            ? ["right", "right", "right", "left", "left"]
            : ["right", "right", "right", "left"],
        },
      ),
    );
  }

  if (v.byModel.length) {
    lines.push(`\n${section(`${words.Spend} by model`, options)}`);
    lines.push(
      table(
        ["model", "calls", "cost", "tokens"],
        v.byModel.map((m) => [
          m.model,
          formatCount(m.calls),
          formatUSD(m.cost),
          formatTokens(m.ioTokens, m.cacheTokens),
        ]),
        { align: ["left", "right", "right", "right"] },
      ),
    );
  }

  if (v.whatIf.rows.length && v.whatIf.rows.some((r) => r.alternatives.length)) {
    const w = v.whatIf;
    lines.push(`\n${section("What-if · same tokens, other model's rates", options)}`);
    lines.push(
      table(
        ["model", "alternative", "repriced", "delta"],
        w.rows.flatMap((r) =>
          r.alternatives.map((a) => [
            r.model,
            a.model,
            formatUSD(a.cost),
            formatSignedUSD(a.delta),
          ]),
        ),
        { align: ["left", "left", "right", "right"] },
      ),
    );
    if (w.summary.bestModel && w.summary.bestDelta < 0) {
      lines.push(
        muted(
          `All of it on ${w.summary.bestModel}: ${formatUSD(w.summary.bestCost)} vs ` +
            `${formatUSD(w.summary.actualCost)} actual (${formatUSD(-w.summary.bestDelta)} lower).`,
          options,
        ),
      );
    }
    for (const note of whatIfNotes(w.summary)) lines.push(muted(note, options));
    lines.push(muted(WHATIF_CAVEAT, options));
  }

  if (v.contextTax.summary.sessions > 0) {
    const ct = v.contextTax;
    const top10 = ct.byProject.slice(0, 10);
    // Same root-disambiguation decision as the other ranked project tables.
    const { multiRoot, rootLabel } = labelProjects(
      top10,
      (p) => projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
      (p) => p.claudeDir,
      options.known,
    );
    lines.push(`\n${section("Context tax · tokens before you type", options)}`);
    lines.push(
      table(
        multiRoot
          ? ["median", "p90", "avg", "sessions", "project", "claude dir"]
          : ["median", "p90", "avg", "sessions", "project"],
        top10.map((p) => {
          const base = [
            formatCount(Math.round(p.medianTokens)),
            formatCount(Math.round(p.p90Tokens)),
            formatCount(Math.round(p.avgTokens)),
            String(p.sessions),
            truncate(projectDisplayName(p.projectPath, p.projectId, p.projectAlias), 44),
          ];
          return multiRoot ? [...base, truncate(rootLabel(p.claudeDir), 24)] : base;
        }),
        {
          align: multiRoot
            ? ["right", "right", "right", "right", "left", "left"]
            : ["right", "right", "right", "right", "left"],
        },
      ),
    );
    lines.push(
      muted(
        `Portfolio median ${formatCount(Math.round(ct.summary.medianTokens))} · ` +
          `p90 ${formatCount(Math.round(ct.summary.p90Tokens))} over ${ct.summary.sessions} ` +
          `${ct.summary.sessions === 1 ? "session" : "sessions"}. ` +
          "First main-chain call's prompt side: system prompt + CLAUDE.md + MCP tool schemas.",
        options,
      ),
    );
    lines.push(
      muted(
        "Heuristic: continuation sessions and big opening pastes inflate it — read the median.",
        options,
      ),
    );
  }

  if (v.top.length) {
    lines.push(`\n${section("Most expensive sessions", options)}`);
    lines.push(
      table(
        ["cost", "tokens", "date", "title"],
        v.top.map((t) => [
          formatUSD(t.cost),
          formatTokens(t.ioTokens, t.cacheTokens),
          t.startTime?.slice(0, 10) ?? "-",
          truncate(t.title ?? t.sessionId ?? "?", 48),
        ]),
        { align: ["right", "right", "left", "left"] },
      ),
    );
  }

  if (v.bash.length) {
    lines.push(`\n${section("Top shell commands", options)}`);
    lines.push(
      table(
        ["command", "uses", "err %", "sessions"],
        v.bash.map((b) => [
          b.command,
          formatCount(b.uses),
          pct(b.errorRate, 1),
          String(b.sessions),
        ]),
        { align: ["left", "right", "right", "right"] },
      ),
    );
  }

  if (v.skills.length) {
    lines.push(`\n${section("Skills · cost of the turns that invoked them", options)}`);
    lines.push(
      table(
        ["skill", "invoc", "turns", "turn $", "session $", "err %"],
        v.skills.map((s) => [
          truncate(s.name, 28),
          formatCount(s.invocations),
          formatCount(s.attributedTurns),
          formatUSD(s.attributedCost),
          formatUSD(s.totalCost),
          pct(s.errorRate, 1),
        ]),
        { align: ["left", "right", "right", "right", "right", "right"] },
      ),
    );
    lines.push(muted(SKILL_COST_CAVEAT, options));
  }

  if (v.retries.byTool.length) {
    lines.push(`\n${section("Most retried tools", options)}`);
    lines.push(
      table(
        ["tool", "retries", "sessions"],
        v.retries.byTool.slice(0, 8).map((r) => [r.tool, String(r.retries), String(r.sessions)]),
        { align: ["left", "right", "right"] },
      ),
    );
    lines.push(muted("Identical consecutive calls on the same chain.", options));
  }

  lines.push(`\n${healthy("✓ Read-only · session data stayed local", options)}`);
  lines.push(muted("Explore interactively: cc-analyzer", options));

  return lines.join("\n");
}
