/**
 * The ONE composition of a single-session export.
 *
 * CLI `analyze --md/--html/--json`, `GET /api/sessions/:id/report`, the TUI
 * export view and the bulk `export` bundle all hand their parsed session here
 * and only do I/O with the string they get back. Four hand-kept copies of this
 * used to exist, and one had drifted: the web pre-capped the transcript, so its
 * reports lost the end of a long session without saying so.
 *
 * Bun-free and pure; the caller supplies what needs the index (`rank`) or the
 * prefs file (`costBasis`).
 */

import type { SessionAnalysis } from "./analyze.ts";
import type { CostBasis } from "./cost-framing.ts";
import type { ParseCoverage, SessionEvent } from "./events.ts";
import type { ParseError } from "./parser.ts";
import type { PricingTable } from "./pricing.ts";
import { buildSessionJsonPayload, type ModelNames, modelNames } from "./redact.ts";
import { inspectSessionHealth } from "./session-health.ts";
import { sessionWhatIf } from "./session-insights.ts";
import { buildSessionHtml, buildSessionMarkdown, sanitizeFilename } from "./session-markdown.ts";
import type { SessionCostRank } from "./stats-types.ts";
import { buildTranscript } from "./transcript.ts";

export type SessionExportFormat = "md" | "html" | "json";

export interface SessionExportInput {
  analysis: SessionAnalysis;
  /** The parse the analysis came from: health, transcript, and error count. */
  parsed: { events: SessionEvent[]; errors: ParseError[]; coverage?: ParseCoverage };
  pricing: PricingTable;
  rank: SessionCostRank | null;
  costBasis: CostBasis;
  redact: boolean;
  includeTranscript: boolean;
  /** Private model names shared with the other files of a bundle. */
  models?: ModelNames;
}

/** Derive the shared inputs once, then render any number of formats from them. */
export function sessionExporter(
  input: SessionExportInput,
): (format: SessionExportFormat) => string {
  const { analysis, parsed, redact, includeTranscript } = input;
  const options = {
    costBasis: input.costBasis,
    whatIf: sessionWhatIf(analysis.models, input.pricing),
    health: inspectSessionHealth(parsed.events, parsed.errors, parsed.coverage),
    rank: input.rank,
    redact,
    models: input.models ?? modelNames(input.pricing),
    includeTranscript,
    // Raw and uncapped: each builder caps it itself and says what it cut.
    transcript: includeTranscript ? buildTranscript(parsed.events) : undefined,
  };
  return (format) => {
    if (format === "md") return buildSessionMarkdown(analysis, options);
    if (format === "html") return buildSessionHtml(analysis, options);
    const payload = buildSessionJsonPayload(analysis, {
      ...options,
      parseErrors: parsed.errors.length,
    });
    return JSON.stringify(payload, null, 2);
  };
}

/** `cc-analyzer-<id>[-redacted].<ext>`, the name every surface gives a session
 *  export. A redacted and a full one never share a name: a file that says
 *  "redacted" must not be replaced by one that holds the prompts. */
export function sessionExportFilename(
  id: string,
  format: SessionExportFormat,
  redact: boolean,
): string {
  return `cc-analyzer-${sanitizeFilename(id)}${redact ? "-redacted" : ""}.${format}`;
}
