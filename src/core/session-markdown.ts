/**
 * Session markdown + HTML export — the shareable per-session artifact.
 *
 * Bun-free and pure (like `digest.ts` / `stats-types.ts`) so the CLI,
 * the web SPA's "Copy as Markdown" button, and the HTML download can
 * all call the same builder and never drift. The digest's
 * `buildDigestMarkdown` proved the pattern; this is its per-session
 * sibling.
 */

import type { SessionAnalysis } from "./analyze.ts";
import {
  buildBurnSeries,
  buildCacheSeries,
  buildContextSeries,
  buildTurnSeries,
  burstAttributionNote,
  cacheHitPct,
  groupSidechainBursts,
  headroomTarget,
  modelMixRows,
  projectHeadroom,
  turnFlags,
} from "./chart-series.ts";
import { type CostBasis, costFramingNote, costNoun, unpricedNote } from "./cost-framing.ts";
import {
  errorRate,
  formatCount,
  formatDuration,
  formatSignedUSD,
  formatUSD,
  pct,
  pctParsed,
} from "./format-shared.ts";
import { escHtml, mdCode, mdFence, mdProse, mdTable, mdText, mdToHtml } from "./markdown.ts";
import { ownValue } from "./records.ts";
import {
  type ModelNames,
  REDACTED,
  redactAnalysis,
  redactSession,
  TRANSCRIPT_MAX_BODY_CHARS,
  TRANSCRIPT_MAX_ITEMS,
} from "./redact.ts";
import { buildSessionDiagnostics } from "./session-diagnostics.ts";
import { evidenceText, type SessionHealthReport } from "./session-health.ts";
import {
  OUTCOME_CAVEAT,
  outcomeRows,
  retriesText,
  sessionOutcomes,
  whatIfNotes,
} from "./session-insights.ts";
import type { SessionCostRank, WhatIfRepricing } from "./stats-types.ts";
import {
  CORRECTION_CAVEAT,
  REDACTED_EXPORT_NOTE,
  SKILL_COST_CAVEAT,
  WHATIF_CAVEAT,
} from "./stats-types.ts";
import { stripControl } from "./terminal-text.ts";
import type { TranscriptItem } from "./transcript.ts";

export function sanitizeFilename(s: string): string {
  return (
    s
      .replaceAll(/[^a-zA-Z0-9_-]/g, "-")
      .replaceAll(/-+/g, "-")
      .replaceAll(/^-|-$/g, "")
      .slice(0, 80) || "session"
  );
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface SessionMarkdownOptions {
  /** Display-only cost framing (`api` default). Never changes the numbers. */
  costBasis?: CostBasis;
  /** Session-scoped what-if (computed by caller — needs the pricing table). */
  whatIf?: WhatIfRepricing;
  /** Health report from `inspectSessionHealth` — merged into the export. */
  health?: SessionHealthReport;
  /** Rank payload from `sessionCostRank` (needs the index). */
  rank?: SessionCostRank | null;
  /** Hide prompt / transcript text for external sharing. */
  redact?: boolean;
  /** Names of private models when redacting (`modelNames`). */
  models?: ModelNames;
  /** Append full transcript appendix. Off by default (size warning). */
  includeTranscript?: boolean;
  /** Transcript items when `includeTranscript` is true. */
  transcript?: TranscriptItem[];
  /** Project display name override (already resolved by caller). */
  projectLabel?: string;
}

// ---------------------------------------------------------------------------
// Markdown builder
// ---------------------------------------------------------------------------

/**
 * Session diagnostics for a render site. Evidence strings can embed file paths
 * (`repeated-file-reads` names the most re-read file), so a redacted render
 * keeps title/severity/action and swaps the evidence for a generic note.
 */
function sessionDiagnosticsFor(original: SessionAnalysis, redact: boolean) {
  const diagnostics = buildSessionDiagnostics(original);
  return redact
    ? diagnostics.map((d) => ({ ...d, evidence: `${REDACTED} (details hidden for sharing)` }))
    : diagnostics;
}

/** First column of the tables with one row per API call, which the HTML collapses. */
const PER_CALL_HEADER = "Call";

export function buildSessionMarkdown(
  original: SessionAnalysis,
  opts: SessionMarkdownOptions = {},
): string {
  const out: string[] = [];
  const redact = opts.redact === true;
  // Redaction happens once, up front, through the shared allowlist redactor:
  // everything below reads the redacted copy, so a field a renderer forgets to
  // guard cannot leak. Only the session diagnostics are computed from `original`
  // (their thresholds read real values) and then have their evidence replaced.
  const items = opts.transcript ?? [];
  const parts = {
    analysis: original,
    whatIf: opts.whatIf,
    health: opts.health,
    transcript: opts.includeTranscript ? items.slice(0, TRANSCRIPT_MAX_ITEMS) : [],
  };
  const shown = redact ? redactSession(parts, opts.models) : parts;
  const { analysis: a, whatIf, transcript } = shown;
  const costBasis = opts.costBasis ?? "api";
  const framing = costFramingNote(costBasis);

  // Header
  const rawTitle = a.title ?? "(untitled session)";
  const title = redact ? REDACTED : rawTitle;
  out.push(`# Session: ${mdText(title)}`);
  out.push("");
  const idLine = a.sessionId ? mdCode(a.sessionId) : "(no session id)";
  const rawProj = opts.projectLabel ?? a.projectPath ?? "(unknown project)";
  const proj = redact ? REDACTED : rawProj;
  out.push(`**Session** ${idLine} · **Project** ${mdText(proj)}`);
  if (a.startTime || a.endTime) {
    const s = a.startTime?.slice(0, 19).replace("T", " ") ?? "?";
    const e = a.endTime?.slice(0, 19).replace("T", " ") ?? "?";
    out.push(`**Window** ${mdText(s)} → ${mdText(e)}`);
  }
  if (!redact) {
    if (a.gitBranches.length) out.push(`**Branch** ${a.gitBranches.map(mdText).join(", ")}`);
    if (a.versions.length) out.push(`**Claude Code** ${a.versions.map(mdText).join(", ")}`);
  }
  if (a.durationMs !== undefined)
    out.push(
      `**Duration** ${formatDuration(a.durationMs)} wall · ${formatDuration(a.totals.activeMs)} active`,
    );
  out.push("");
  if (framing) {
    out.push(`_${framing}_`);
    out.push("");
  }
  if (redact) {
    out.push(`> _${REDACTED_EXPORT_NOTE}_`);
    out.push("");
  }

  // Overview
  const c = a.totals.cost;
  const t = a.totals.tokens;
  const est = c.estimated ? " (estimated)" : "";
  out.push("## Overview");
  out.push("");
  const unpriced = unpricedNote(a.pricingGaps.filter((g) => g.quality === "unpriced"));
  if (unpriced) {
    out.push(`_${mdText(unpriced)}_`);
    out.push("");
  }
  const rank = opts.rank;
  const rankLine = (() => {
    if (!rank) return undefined;
    // pick cohort like Session.tsx does
    const p = rank.project;
    const pf = rank.portfolio;
    if (p && p.sessions >= 5)
      return `p${p.pct} of ${p.sessions} project sessions · p${pf.pct} of ${pf.sessions} overall`;
    if (pf.sessions >= 5) return `p${pf.pct} of ${pf.sessions} sessions`;
    return undefined;
  })();

  out.push(
    mdTable(
      ["Metric", "Value"],
      ["left", "right"],
      [
        [costNoun(costBasis), `${formatUSD(c.total)}${est}`],
        ["Turns", String(a.totals.turns)],
        ["API calls", String(a.totals.apiCalls)],
        ["Tool calls", String(a.totals.toolCalls)],
        [
          "Tokens (in / out / cache)",
          `${formatCount(t.inputTokens)} / ${formatCount(t.outputTokens)} / ${formatCount(t.cacheWrite5mTokens + t.cacheWrite1hTokens + t.cacheReadTokens)}`,
        ],
        ["Web search / fetch", `${a.totals.webSearches} / ${a.totals.webFetches}`],
        [
          "Subagents",
          a.totals.sidechainApiCalls > 0
            ? `${formatUSD(a.totals.sidechainCost)} over ${a.totals.sidechainApiCalls} calls`
            : "none",
        ],
        [
          "Duration",
          `${formatDuration(a.durationMs)} wall / ${formatDuration(a.totals.activeMs)} active`,
        ],
        ...(rankLine ? [["Cost rank", rankLine] as string[]] : []),
      ],
    ),
  );
  out.push("");

  // Diagnostics
  const diagnostics = sessionDiagnosticsFor(original, redact);
  out.push("## Actionable diagnostics");
  out.push("");
  if (diagnostics.length === 0) {
    out.push("No notable context or cost patterns crossed the current thresholds.");
  } else {
    for (const d of diagnostics) {
      out.push(
        `- **${d.severity === "warning" ? "!" : "·"} ${mdProse(d.title)}** — ${mdText(d.evidence)}`,
      );
      out.push(`  - Next: ${mdProse(d.action)}`);
    }
  }
  out.push("");

  // Health
  if (shown.health) {
    const h = shown.health;
    const symbol = h.status === "healthy" ? "✓" : h.status === "damaged" ? "✗" : "!";
    out.push("## Health");
    out.push("");
    out.push(
      `${symbol} **${h.status}** · ${h.events} events · ${h.parseErrors} parse errors · ${h.unknownEvents} unknown events`,
    );
    out.push("");
    if (h.findings.length === 0) {
      out.push("No structural health problems were detected.");
    } else {
      for (const f of h.findings) {
        out.push(
          `- **${f.severity === "error" ? "✗" : "!"} ${mdProse(f.title)}** — ${mdText(redact ? f.evidence : evidenceText(f))}`,
        );
        out.push(`  - Next: ${mdProse(f.action)}`);
      }
    }
    out.push("");
    out.push("_Read-only check · no Claude Code files were changed._");
    out.push("");
  }

  // Cost breakdown
  out.push("## Cost breakdown");
  out.push("");
  out.push(
    mdTable(
      ["Category", "Cost"],
      ["left", "right"],
      [
        ["Input", formatUSD(c.input)],
        ["Output", formatUSD(c.output)],
        ["Cache write", formatUSD(c.cacheWrite)],
        ["Cache read", formatUSD(c.cacheRead)],
        ["**Total**", `**${formatUSD(c.total)}**`],
      ],
    ),
  );
  out.push("");
  out.push(
    mdTable(
      ["Token kind", "Count"],
      ["left", "right"],
      [
        ["Input", formatCount(t.inputTokens)],
        ["Output", formatCount(t.outputTokens)],
        ["Cache write 5m", formatCount(t.cacheWrite5mTokens)],
        ["Cache write 1h", formatCount(t.cacheWrite1hTokens)],
        ["Cache read", formatCount(t.cacheReadTokens)],
      ],
    ),
  );
  out.push("");

  // Cost per outcome
  const outcomes = outcomeRows(sessionOutcomes(a));
  if (outcomes.length > 0) {
    out.push("## Cost per outcome");
    out.push("");
    out.push(
      mdTable(
        ["Unit", "Cost"],
        ["left", "right"],
        outcomes.map((r) => [mdText(r.label), formatUSD(r.cost)]),
      ),
    );
    out.push("");
    out.push(`_${OUTCOME_CAVEAT}_`);
    out.push("");
  }

  // What-if repricing
  if (whatIf && whatIf.rows.length > 0 && whatIf.summary.bestModel) {
    const s = whatIf.summary;
    out.push("## What-if repricing");
    out.push("");
    out.push(
      mdTable(
        ["Model", "Cost", "Cheapest alternative", "At rate"],
        ["left", "right", "left", "right"],
        whatIf.rows.map((r) => {
          const alt = r.alternatives[0];
          return [
            mdText(r.model),
            formatUSD(r.cost),
            alt ? mdText(alt.model) : "—",
            alt ? formatUSD(alt.cost) : "—",
          ];
        }),
      ),
    );
    out.push("");
    out.push(
      // biome-ignore lint/style/noNonNullAssertion: guarded by whatIf.summary.bestModel check
      `Cheapest single model: **${mdText(s.bestModel!)}** at ${formatUSD(s.bestCost)} ` +
        `(${formatSignedUSD(s.bestDelta)} vs actual ${formatUSD(s.actualCost)}).`,
    );
    out.push("");
    out.push(mdText(whatIfNotes(s).join(" ")));
    out.push("");
    out.push(`_${WHATIF_CAVEAT}_`);
    out.push("");
  }

  // Models
  const modelRows = Object.entries(a.models).sort((x, y) => y[1].cost.total - x[1].cost.total);
  if (modelRows.length > 0) {
    out.push("## Models");
    out.push("");
    out.push(
      mdTable(
        ["Model", "Calls", "Cost"],
        ["left", "right", "right"],
        modelRows.map(([m, u]) => [mdText(m), String(u.apiCalls), formatUSD(u.cost.total)]),
      ),
    );
    out.push("");
    const mix = modelMixRows(a);
    if (mix.length > 1) {
      out.push(`Mix: ${mix.map((r) => `${mdText(r.model)} ${pct(r.share)}`).join(" · ")}`);
      out.push("");
    }
  }

  // Tools — per-tool counts with error rate (session-level breakdown)
  const toolRows = Object.entries(a.tools).sort((x, y) => y[1] - x[1]);
  if (toolRows.length > 0) {
    out.push("## Tools");
    out.push("");
    out.push(
      mdTable(
        ["Tool", "Count", "Errors", "Err %"],
        ["left", "right", "right", "right"],
        toolRows.map(([k, v]) => {
          const errs = ownValue(a.toolErrors, k) ?? 0;
          return [mdText(k), String(v), String(errs), errorRate(errs, v)];
        }),
      ),
    );
    out.push("");
  }

  // Skills — per-skill uses, turn-scoped cost, and error rate (session-level breakdown)
  const skillEntries = Object.entries(a.skills).sort((x, y) => y[1] - x[1]);
  if (skillEntries.length > 0) {
    out.push("## Skills");
    out.push("");
    out.push(
      mdTable(
        ["Skill", "Uses", "Turns", "Turn $", "Errors", "Err %"],
        ["left", "right", "right", "right", "right", "right"],
        skillEntries.map(([s, n]) => {
          const attr = ownValue(a.skillTurnCosts, s);
          const errs = ownValue(a.skillErrors, s) ?? 0;
          return [
            mdText(s),
            String(n),
            String(attr?.turns ?? 0),
            formatUSD(attr?.cost ?? 0),
            String(errs),
            errorRate(errs, n),
          ];
        }),
      ),
    );
    out.push("");
    out.push(`_${SKILL_COST_CAVEAT}_`);
    out.push("");
  }

  // Subagent bursts
  if (a.sidechainBursts.length > 0) {
    out.push("## Subagent bursts");
    out.push("");
    const roll = groupSidechainBursts(a.sidechainBursts);
    out.push(
      mdTable(
        ["Type", "Bursts", "Calls", "Cost"],
        ["left", "right", "right", "right"],
        roll.map((r) => [mdText(r.type), String(r.bursts), String(r.apiCalls), formatUSD(r.cost)]),
      ),
    );
    out.push("");
    out.push(
      mdTable(
        ["#", "Type", "Turn", "Calls", "Cost"],
        ["right", "left", "right", "right", "right"],
        a.sidechainBursts.map((b, i) => [
          String(i + 1),
          mdText(b.subagentType ?? "(unmatched)"),
          b.turnIndex !== undefined ? `#${b.turnIndex + 1}` : "—",
          String(b.apiCalls),
          formatUSD(b.cost),
        ]),
      ),
    );
    out.push("");
    const note = burstAttributionNote(a.sidechainBursts);
    if (note) {
      out.push(`_${mdText(note)}_`);
      out.push("");
    }
  }

  // Session facts
  const factLines: string[] = [];
  if (a.subagents.length)
    factLines.push(`**Subagent types:** ${a.subagents.map(mdText).join(", ")}`);
  if (!redact && a.filesTouched.length)
    factLines.push(
      `**Files touched (${a.filesTouched.length}):** ${a.filesTouched.slice(0, 20).map(mdText).join(", ")}${a.filesTouched.length > 20 ? " …" : ""}`,
    );
  else if (redact && a.filesTouched.length)
    factLines.push(`**Files touched:** ${a.filesTouched.length} (redacted)`);
  if (Object.keys(a.stopReasons).length)
    factLines.push(
      `**Stop reasons:** ${Object.entries(a.stopReasons)
        .sort((x, y) => y[1] - x[1])
        .map(([k, n]) => `${mdText(k)}:${n}`)
        .join(" · ")}`,
    );
  const modeCount = Object.keys(a.permissionModes).length;
  if (modeCount > 1 || (modeCount === 1 && !a.permissionModes.default))
    factLines.push(
      `**Permission modes:** ${Object.entries(a.permissionModes)
        .sort((x, y) => y[1] - x[1])
        .map(([k, n]) => `${mdText(k)}:${n}`)
        .join(" · ")}`,
    );
  if (!redact && Object.keys(a.bashCommands).length)
    factLines.push(
      `**Shell commands:** ${Object.entries(a.bashCommands)
        .sort((x, y) => y[1] - x[1])
        .slice(0, 8)
        .map(([k, n]) => `${mdText(k)}:${n}`)
        .join(" · ")}`,
    );
  else if (redact && Object.keys(original.bashCommands).length)
    factLines.push(
      `**Shell commands:** ${Object.keys(original.bashCommands).length} families (redacted)`,
    );
  if (!redact && a.testRuns > 0)
    factLines.push(`**Test runs:** ${a.testRuns} (${a.testFailures} failed)`);
  if (a.retries > 0) factLines.push(`**Retries:** ${retriesText(a)}`);
  if (a.testFailStreak > 0) factLines.push(`**Test fail streak:** ${a.testFailStreak}`);
  if (a.redundantReads > 0)
    factLines.push(
      `**Redundant reads:** ${a.redundantReads}${!redact && a.rereadFiles.length ? ` (${a.rereadFiles.slice(0, 3).map(mdText).join(", ")})` : ""}`,
    );
  if (a.correctionTurns > 0 || a.interruptionTurns > 0) {
    const corr =
      a.correctionTurns > 0
        ? `${a.correctionTurns} correction turn${a.correctionTurns === 1 ? "" : "s"}${a.totals.turns ? ` (${Math.round((a.correctionTurns / a.totals.turns) * 100)}%)` : ""}`
        : "";
    const intr =
      a.interruptionTurns > 0
        ? `${a.interruptionTurns} interruption${a.interruptionTurns === 1 ? "" : "s"}`
        : "";
    factLines.push(`**Corrections:** ${[corr, intr].filter(Boolean).join(" · ")}`);
  }
  if (factLines.length > 0) {
    out.push("## Session facts");
    out.push("");
    for (const f of factLines) out.push(`- ${f}`);
    out.push("");
    const corrected = a.correctionTurns > 0 || a.interruptionTurns > 0;
    if (corrected && !diagnostics.some((d) => d.evidence.includes(CORRECTION_CAVEAT))) {
      out.push(`_${CORRECTION_CAVEAT}_`);
      out.push("");
    }
  }

  // Compactions
  if (a.compactions.length > 0) {
    out.push("## Compactions");
    out.push("");
    out.push(
      mdTable(
        ["#", "Trigger", "Pre tokens", "Time", "Kind"],
        ["right", "left", "right", "left", "left"],
        a.compactions.map((c, i) => [
          String(i + 1),
          mdText(c.trigger ?? "unknown"),
          c.preTokens !== undefined ? formatCount(c.preTokens) : "—",
          c.timestamp ? mdText(c.timestamp.slice(0, 19).replace("T", " ")) : "—",
          c.isSidechain ? "sidechain" : c.inherited ? "inherited" : "main",
        ]),
      ),
    );
    out.push("");
  }

  // Turns — sampled when huge (same SAMPLE_CAP logic as charts) to avoid DOS
  out.push("## Turns");
  out.push("");
  if (a.turns.length === 0) {
    out.push("No turn timeline (aggregate mode or no real prompts).");
    out.push("");
  } else {
    const flagsNote =
      "Flags: interrupted · correction prompt · retries · failing tests · redundant reads · tool errors.";
    out.push(`_${flagsNote}_`);
    out.push("");
    // One shared derivation of the per-turn signal point, joined by turn index
    // — the literal that used to be spelled out here drifted the moment
    // `TurnPoint` grew a field, and `buildTurnSeries` is that literal's owner.
    const turnPoints = new Map(buildTurnSeries(a).map((p) => [p.index, p]));
    const turnHeaders = ["#", "Cost", "Calls", "Tools", "Flags", "Prompt"];
    const turnAlign: ("left" | "right")[] = ["right", "right", "right", "right", "left", "left"];
    const TURNS_SAMPLE_CAP = 300;
    const tStep =
      a.turns.length > TURNS_SAMPLE_CAP ? Math.ceil(a.turns.length / TURNS_SAMPLE_CAP) : 1;
    const sampledTurns = a.turns.filter((_, i) => i % tStep === 0);
    out.push(
      mdTable(
        turnHeaders,
        turnAlign,
        sampledTurns.map((t) => {
          const toolN = String(Object.values(t.toolCounts).reduce((s, n) => s + n, 0));
          const point = turnPoints.get(t.index);
          const flags = point ? turnFlags(point).join(" · ") : "";
          const prompt = redact ? REDACTED : mdText(t.prompt.slice(0, 120)) || "(no text)";
          return [
            String(t.index + 1),
            formatUSD(t.cost.total),
            String(t.apiCalls.length),
            toolN,
            mdText(flags),
            prompt,
          ];
        }),
      ),
    );
    if (tStep > 1)
      out.push(
        `\n_Sampled 1/${tStep} of ${a.turns.length} turns for readability — full timeline in JSON export (capped)._`,
      );
    out.push("");
  }

  // Charts as data tables (context / cache / burn)
  const ctx = buildContextSeries(a);
  if (ctx.points.length > 0) {
    out.push("## Charts (as tables)");
    out.push("");
    out.push("### Context window per main-chain call");
    out.push("");
    if (ctx.contextLimit)
      out.push(
        `Window: ${formatCount(ctx.contextLimit)} tokens · peak ${formatCount(ctx.peakTokens)} (${pct(ctx.peakTokens / ctx.contextLimit)}).`,
      );
    else out.push(`Peak context: ${formatCount(ctx.peakTokens)} (window unknown).`);
    const headroom = projectHeadroom(ctx);
    if (headroom) {
      out.push(
        `Headroom: ~${headroom.callsToLimit} calls to ${headroomTarget(headroom)} at +${formatCount(Math.round(headroom.perCallTokens))} / call since last compaction.`,
      );
    }
    out.push("");
    // Sampling: huge sessions would make a 10k-row markdown table unreadable.
    const SAMPLE_CAP = 300;
    const step = ctx.points.length > SAMPLE_CAP ? Math.ceil(ctx.points.length / SAMPLE_CAP) : 1;
    const sampled = ctx.points.filter((_, i) => i % step === 0);
    const cacheSeries = buildCacheSeries(ctx);
    out.push(
      mdTable(
        [PER_CALL_HEADER, "Turn", "Context", "Cached", "Hit %", "Cost"],
        ["right", "right", "right", "right", "right", "right"],
        sampled.map((p, i) => {
          const idx = i * step + 1;
          const cp = cacheSeries.points[i * step];
          return [
            String(idx),
            `#${p.turnIndex + 1}`,
            formatCount(p.contextTokens),
            formatCount(p.cachedTokens),
            cp ? `${cp.hitPct}%` : "—",
            formatUSD(p.cost),
          ];
        }),
      ),
    );
    if (step > 1)
      out.push(
        `\n_Sampled 1/${step} of ${ctx.points.length} calls for readability — full series in JSON export._`,
      );
    out.push("");
    out.push(
      `Cache hit: ${cacheSeries.hitPct}% token-weighted · ${cacheSeries.coldCalls} cold calls.`,
    );
    out.push("");

    // Burn series tail
    const burn = buildBurnSeries(a);
    if (burn.length > 0) {
      // biome-ignore lint/style/noNonNullAssertion: guarded by burn.length > 0
      const last = burn[burn.length - 1]!;
      out.push("### Cumulative cost");
      out.push("");
      out.push(
        `Total ${formatUSD(last.cost)} · sidechain ${formatUSD(last.sidechainCost)} over ${burn.length} calls.`,
      );
      out.push("");
      // Sampled burn table
      const bStep = burn.length > SAMPLE_CAP ? Math.ceil(burn.length / SAMPLE_CAP) : 1;
      const bSampled = burn.filter((_, i) => i % bStep === 0);
      out.push(
        mdTable(
          [PER_CALL_HEADER, "Cumulative", "Sidechain cum.", "This call", "Type"],
          ["right", "right", "right", "right", "left"],
          bSampled.map((p, i) => [
            String(i * bStep + 1),
            formatUSD(p.cost),
            formatUSD(p.sidechainCost),
            formatUSD(p.callCost),
            p.isSidechain ? "sidechain" : "main",
          ]),
        ),
      );
      if (bStep > 1) out.push(`\n_Sampled 1/${bStep} of ${burn.length} calls._`);
      out.push("");
    }
  }

  // Parse coverage
  if (a.parseCoverage) {
    const c = a.parseCoverage;
    const unparsed = c.parseErrors + c.unknownEvents;
    const share = c.lines > 0 ? unparsed / c.lines : 0;
    out.push("## Parse coverage");
    out.push("");
    out.push(
      `${formatCount(c.lines)} lines · ${c.parseErrors} unparseable · ${c.unknownEvents} unknown events · ${pctParsed(share)} clean.`,
    );
    if (share >= 0.01)
      out.push(`_Parser may be behind the Claude Code format — run \`cc-analyzer update\`._`);
    out.push("");
  }

  // Transcript appendix
  if (opts.includeTranscript) {
    out.push("## Transcript");
    out.push("");
    if (items.length === 0) {
      out.push("_No transcript loaded — pass the full session file to include it._");
      out.push("");
    } else {
      out.push(`_${items.length} items_`);
      if (redact) out.push("_Text redacted._");
      out.push("");
      for (const item of transcript) {
        const body = (item.body || "(empty)").slice(0, TRANSCRIPT_MAX_BODY_CHARS);
        const label = mdText(item.label);
        out.push(`### ${label}${item.isError ? " · ✗ error" : ""}`);
        out.push("");
        out.push(mdFence(body));
        out.push("");
      }
      if (items.length > TRANSCRIPT_MAX_ITEMS) {
        out.push(
          `_… ${items.length - TRANSCRIPT_MAX_ITEMS} more items truncated — every export stops at ${TRANSCRIPT_MAX_ITEMS}; read the rest in the web app or the TUI._`,
        );
        out.push("");
      }
    }
  } else {
    out.push("## Transcript");
    out.push("");
    out.push("_Omitted for shareability — pass `--include-transcript` to append it._");
    out.push("");
  }

  // Footer
  out.push("---");
  out.push("");
  out.push(`Generated by \`cc-analyzer analyze\` — ${new Date().toISOString().slice(0, 10)}.`);
  out.push("");
  // The report is printed to terminals as often as it is saved: session text in
  // it must not carry live escape sequences.
  return stripControl(out.join("\n"));
}

// ---------------------------------------------------------------------------
// HTML builder — standalone single-file export
// ---------------------------------------------------------------------------

const HTML_STYLE = `
:root{
  --bg:#0f1115; --bg-card:#1a1d23; --bg-hover:#232730; --bg-elevated:#232730;
  --border:#2a2d35; --border-strong:#3a3d47; --border-subtle:rgba(255,255,255,0.06);
  --text:#e8eaed; --text-muted:#9aa0a6; --text-faint:#8b929c;
  --accent:#6c7bfe; --accent-bg:rgba(108,123,254,0.12); --accent-strong:#818cf8;
  --success:#34d399; --warning:#fbbf24; --danger:#f87171;
  --radius:12px; --radius-sm:8px; --radius-xs:6px;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, ui-sans-serif, system-ui, sans-serif;
  --font-mono: ui-monospace, "JetBrains Mono", "SF Mono", Menlo, monospace;
}
/* Paper is light whatever the reader's screen is set to. */
@media print, (prefers-color-scheme: light){
  :root{
    --bg:#f8f9fb; --bg-card:#ffffff; --bg-hover:#f3f4f6; --bg-elevated:#ffffff;
    --border:#e5e7eb; --border-strong:#d1d5db; --border-subtle:#eceef1;
    --text:#111827; --text-muted:#4b5563; --text-faint:#5f6673;
    --accent:#4f46e5; --accent-bg:rgba(79,70,229,0.08); --accent-strong:#4338ca;
  }
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;font:14px/1.6 var(--font-sans);color:var(--text);background:var(--bg);-webkit-font-smoothing:antialiased}
@media (prefers-reduced-motion: reduce){*{transition:none !important; scroll-behavior:auto !important}}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
h1{overflow-wrap:anywhere;font-size:22px;line-height:1.25;font-weight:700;letter-spacing:-0.02em;margin:0 0 4px}
h2{font-size:15px;line-height:1.4;font-weight:600;letter-spacing:-0.01em;margin:28px 0 6px;color:var(--text);padding-bottom:8px;border-bottom:1px solid var(--border)}
h2 .kicker{display:block;font-size:11px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:var(--text-faint);margin-bottom:4px}
h3{font-size:13px;font-weight:600;color:var(--text-muted);margin:20px 0 8px}
.wrap{overflow-wrap:anywhere;max-width:1024px;margin:0 auto;padding:28px 24px}
@media (max-width:640px){.wrap{padding:20px 16px}}
.masthead{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:20px;padding-bottom:16px;border-bottom:1px solid var(--border)}
.masthead h1{margin:0}
.ai-summary{background:var(--accent-bg);border:1px solid var(--border);border-left:3px solid var(--accent);border-radius:var(--radius);padding:14px 16px;margin:16px 0 20px;font-size:13.5px;line-height:1.6;color:var(--text)}
.ai-summary strong{color:var(--accent-strong)}
.kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin:16px 0 24px}
.kpi-card{background:var(--bg-card);border:1px solid var(--border);border-radius:var(--radius);padding:14px 16px}
.kpi-card .label{font-size:11px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:var(--text-faint);margin-bottom:6px}
.kpi-card .value{font-size:20px;font-weight:700;letter-spacing:-0.02em;line-height:1.2;font-variant-numeric:tabular-nums}
.kpi-card .sub{font-size:12px;color:var(--text-muted);margin-top:4px;line-height:1.4}
.kpi-card .trend{font-size:11px;margin-top:6px}
.card{background:var(--bg-card);border:1px solid var(--border);border-radius:var(--radius);padding:16px;margin:12px 0}
.meta{color:var(--text-muted);font-size:12.5px;line-height:1.5}
.provenance{font-size:12px;color:var(--text-faint);margin-top:4px}
th,td{overflow-wrap:break-word}
table{width:100%;border-collapse:collapse;font-size:13px;margin:10px 0 16px}
thead th{font-size:11px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:var(--text-muted);background:transparent;border:none;border-bottom:2px solid var(--border-strong);padding:8px 10px;text-align:left;white-space:nowrap}
thead th.num{text-align:right}
tbody td{padding:8px 10px;border:none;border-bottom:1px solid var(--border-subtle);vertical-align:top}
tbody tr:last-child td{border-bottom:none}
tbody tr:hover{background:var(--bg-hover)}
td.num{font-family:var(--font-mono);text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
th.num{text-align:right}
td .bar-wrap{position:relative}
td .bar{position:absolute;inset:2px 0; background:var(--accent-bg);border-radius:3px;pointer-events:none}
td .bar-val{position:relative}
.muted{color:var(--text-muted)}.warn{color:var(--warning)}.err{color:var(--danger)}.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:500;border:1px solid var(--border);background:var(--bg-card)}
pre{white-space:pre-wrap;word-break:break-word;background:var(--bg-card);border:1px solid var(--border);border-radius:var(--radius-sm);padding:12px 14px;overflow:auto;font:12.5px/1.6 var(--font-mono)}
code{font-family:var(--font-mono);background:var(--bg-card);border:1px solid var(--border);padding:1px 5px;border-radius:4px;font-size:12px}
pre code{background:none;border:none;padding:0;font-size:inherit}
.kicker{font-size:11px;letter-spacing:0.06em;text-transform:uppercase;color:var(--text-faint);font-weight:600}
.tablewrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
details{margin:10px 0 16px}
summary{cursor:pointer;color:var(--text-muted);font-size:13px}
@media (max-width:640px){
  .kpi-grid{grid-template-columns:1fr 1fr;gap:10px}
  .kpi-card{padding:12px}
  thead th,tbody td{padding:7px 6px}
  td.num{white-space:normal}
  ul{padding-left:20px}
}
@media print{
  :root{--bg:#fff}
  @page{margin:14mm 12mm; size:A4}
  body{font-size:9pt;line-height:1.4}
  .wrap{max-width:none;padding:0}
  .masthead{border-bottom:2px solid #111;margin-bottom:10px;padding-bottom:8px}
  .ai-summary{margin:8px 0;padding:8px 10px;font-size:9pt;line-height:1.4}
  .kpi-grid{grid-template-columns:repeat(4,1fr);gap:8px;margin:8px 0}
  .kpi-card{padding:8px 10px}
  .kpi-card .value{font-size:13pt}
  .kpi-card .sub{font-size:8pt}
  h2{margin:14px 0 4px;padding-bottom:3px;font-size:11pt}
  h3{margin:10px 0 4px}
  h2,h3{break-after:avoid}
  p,ul{margin:4px 0}
  /* A scroll box would clip a table and keep its header from repeating. */
  .tablewrap{overflow:visible}
  table{margin:4px 0 8px;font-size:8.5pt}
  thead{display:table-header-group}
  thead th{padding:3px 6px;font-size:7.5pt}
  tbody td{padding:2px 6px}
  tr,li,.kpi-card,.ai-summary{break-inside:avoid}
  pre{padding:6px 8px;font-size:8pt;line-height:1.35}
}
`;

function buildAiSummary(a: SessionAnalysis, opts: SessionMarkdownOptions): string {
  const c = a.totals.cost.total;
  const turns = a.totals.turns;
  const dur = formatDuration(a.durationMs);
  const cachePct = cacheHitPct(a);
  const topTool = Object.entries(a.tools).sort((x, y) => y[1] - x[1])[0]?.[0] ?? "—";
  const diag = sessionDiagnosticsFor(a, opts.redact === true);
  const warn = diag.filter((d) => d.severity === "warning").length;
  const framing = opts.costBasis === "subscription" ? "is worth" : "cost";
  const atRates = opts.costBasis === "subscription" ? " at API rates" : "";
  let summary = `This session ${framing} <strong>${escHtml(formatUSD(c))}</strong>${atRates} over <strong>${escHtml(dur)}</strong> across <strong>${turns} turns</strong>`;
  if (a.totals.toolCalls > 0)
    summary += ` and <strong>${a.totals.toolCalls} tool calls</strong> (top: ${escHtml(topTool)})`;
  summary += ".";
  if (diag.length > 0) {
    summary += ` Detected <strong>${diag.length} diagnostic${diag.length === 1 ? "" : "s"}</strong>${warn > 0 ? ` (${warn} warning${warn === 1 ? "" : "s"})` : ""} — `;
    summary += diag
      .slice(0, 2)
      .map((d) => escHtml(d.title))
      .join(", ");
    if (diag.length > 2) summary += ` +${diag.length - 2} more`;
    summary += ".";
  } else {
    summary += " No major cost or context patterns crossed thresholds.";
  }
  if (cachePct) summary += ` Cache hit <strong>${cachePct}%</strong>.`;
  return summary;
}

function buildKpiCards(a: SessionAnalysis, costBasis: CostBasis): string {
  const c = a.totals.cost;
  const t = a.totals.tokens;
  const cacheRead = t.cacheReadTokens;
  const cacheWrite = t.cacheWrite5mTokens + t.cacheWrite1hTokens;
  const totalCache = cacheRead + cacheWrite;
  const cacheHit = cacheHitPct(a);
  const costLabel = costBasis === "subscription" ? costNoun(costBasis) : "Total cost";
  const models = Object.keys(a.models).join(", ") || "—";
  const unpriced = unpricedNote(a.pricingGaps.filter((g) => g.quality === "unpriced"));
  return `
  <div class="kpi-grid">
    <div class="kpi-card"><div class="label">${costLabel}${a.totals.cost.estimated ? " (est.)" : ""}</div><div class="value">${escHtml(formatUSD(c.total))}</div><div class="sub">${escHtml(formatUSD(c.input))} in · ${escHtml(formatUSD(c.output))} out</div>${unpriced ? `<div class="sub">${escHtml(unpriced)}</div>` : ""}</div>
    <div class="kpi-card"><div class="label">Duration</div><div class="value">${escHtml(formatDuration(a.durationMs))}</div><div class="sub">${escHtml(formatDuration(a.totals.activeMs))} active · ${a.totals.turns} turns · ${a.totals.apiCalls} calls</div></div>
    <div class="kpi-card"><div class="label">Tokens</div><div class="value">${escHtml(formatCount(t.inputTokens + t.outputTokens))}</div><div class="sub">+${escHtml(formatCount(totalCache))} cache · ${escHtml(models)}</div></div>
    <div class="kpi-card"><div class="label">Cache hit</div><div class="value">${cacheHit === undefined ? "—" : `${cacheHit}%`}</div><div class="sub">${escHtml(formatCount(cacheRead))} read · ${escHtml(formatCount(cacheWrite))} write</div></div>
  </div>`;
}

export function buildSessionHtml(a: SessionAnalysis, opts: SessionMarkdownOptions = {}): string {
  const redact = opts.redact === true;
  // The summary and KPI cards read the redacted copy (top tool names carry MCP
  // server names); the markdown builder redacts the original itself — redacting
  // twice would re-number the anonymized aliases.
  const shown = redact ? redactAnalysis(a, opts.models) : a;
  const aiSummary = buildAiSummary(shown, opts);
  const kpiCards = buildKpiCards(shown, opts.costBasis ?? "api");
  const md = buildSessionMarkdown(a, opts);
  // The masthead already is the title, so the Markdown's own first line is dropped.
  const body = mdToHtml(md.slice(md.indexOf("\n") + 1), (headers, rows) =>
    headers[0] === PER_CALL_HEADER
      ? `Per-call table (${rows} ${rows === 1 ? "row" : "rows"})`
      : undefined,
  );
  // The page <title>/<h1> are session text too: a redacted export must not carry them.
  const title = escHtml(redact ? "Session export" : (a.title ?? a.sessionId ?? "Session export"));
  const provenance = `Generated ${new Date().toISOString().slice(0, 10)} · cc-analyzer · Session ${escHtml(a.sessionId ?? "—")} `;
  // No scripts at all: every value is rendered server-side through escHtml, and
  // the CSP forbids script execution outright as defense in depth.
  return stripControl(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — cc-analyzer</title>
<style>${HTML_STYLE}</style>
<body>
<div class="wrap">
<header class="masthead"><h1>${title}</h1></header>
<div class="ai-summary">${aiSummary}</div>
${kpiCards}
<div class="provenance">${provenance}</div>
${body}
</div>
</body>
</html>`);
}
