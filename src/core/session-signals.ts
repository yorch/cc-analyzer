/**
 * The signals a session list can be ranked by, and the evidence a portfolio
 * finding points at.
 *
 * Every rule in `portfolio-diagnostics.ts` cites a number; an `EvidenceTarget`
 * says where that number can be seen: the sessions ranked by the signal behind
 * it, or a named section of the app. The targets are plain data, so the web
 * turns them into links, the CLI into runnable commands and the TUI into a list.
 * Bun-free: the SPA imports it. The query lives in `session-signal-query.ts`.
 */

import type { IndexedSession } from "./api-types.ts";
import { type CostBasis, costWords, unpricedNote } from "./cost-framing.ts";
import { formatCount, formatUSD, pct } from "./format-shared.ts";
import {
  CORRECTION_CAVEAT,
  INDEXED_COST_CAVEAT,
  THRASH_REREAD_MIN,
  THRASH_STREAK_MIN,
  type UnpricedModel,
} from "./stats-types.ts";

export const SESSION_SIGNALS = [
  "cost",
  "retries",
  "test-streak",
  "re-reads",
  "corrections",
  "interruptions",
  "compactions",
  "cache-waste",
  "context-tax",
  "subagents",
  "tool-errors",
  "estimated",
  "unpriced",
  "unparsed",
] as const;

export type SessionSignal = (typeof SESSION_SIGNALS)[number];

export const isSessionSignal = (value: unknown): value is SessionSignal =>
  (SESSION_SIGNALS as readonly unknown[]).includes(value);

interface SignalInfo {
  /** Name in a picker. */
  name: string;
  /** What the ranked list is: "Sessions with the most retried tool calls". */
  title: string;
  /** Column header of the value. */
  column: string;
  /** Singular and plural after a value: "12 retries". Empty for money. */
  unit: readonly [string, string];
  money?: true;
  /** Having none of it says nothing good: it is spend, or a baseline. */
  neutral?: true;
  /** Rows below this are not listed: the bar the rollup itself counts from. */
  min?: number;
}

export const SIGNAL_INFO: Record<SessionSignal, SignalInfo> = {
  cost: {
    name: "Cost",
    title: "Most expensive sessions",
    column: "Cost",
    neutral: true,
    unit: ["", ""],
    money: true,
  },
  retries: {
    name: "Retried tool calls",
    title: "Sessions with the most retried tool calls",
    column: "Retries",
    unit: ["retry", "retries"],
  },
  "test-streak": {
    name: "Failing test streak",
    title: "Sessions with the longest failing test streaks",
    column: "Failed in a row",
    unit: ["failing test run in a row", "failing test runs in a row"],
    min: THRASH_STREAK_MIN,
  },
  "re-reads": {
    name: "Redundant file reads",
    title: "Sessions that re-read files the most",
    column: "Redundant reads",
    unit: ["redundant read", "redundant reads"],
    min: THRASH_REREAD_MIN,
  },
  corrections: {
    name: "Correction turns",
    title: "Sessions with the most correction turns",
    column: "Corrections",
    unit: ["correction turn", "correction turns"],
  },
  interruptions: {
    name: "Interrupted turns",
    title: "Sessions with the most interrupted turns",
    column: "Interrupted",
    unit: ["interrupted turn", "interrupted turns"],
  },
  compactions: {
    name: "Compactions",
    title: "Sessions that compacted the most",
    column: "Compactions",
    unit: ["compaction", "compactions"],
  },
  "cache-waste": {
    name: "Cache waste",
    title: "Sessions with the most cache waste",
    column: "Waste",
    unit: ["", ""],
    money: true,
  },
  "context-tax": {
    name: "First-call tokens",
    title: "Sessions with the heaviest first call",
    column: "First-call tokens",
    neutral: true,
    unit: ["token on the first call", "tokens on the first call"],
  },
  subagents: {
    name: "Subagent cost",
    title: "Sessions with the most subagent cost",
    column: "Subagents",
    neutral: true,
    unit: ["", ""],
    money: true,
  },
  "tool-errors": {
    name: "Tool errors",
    title: "Sessions with the most tool errors",
    column: "Errors",
    unit: ["tool error", "tool errors"],
  },
  estimated: {
    name: "Estimated pricing",
    title: "Sessions with the most estimated cost",
    column: "Estimated",
    unit: ["", ""],
    money: true,
  },
  unpriced: {
    name: "Unpriced tokens",
    title: "Sessions with usage no price is known for",
    column: "Unpriced tokens",
    unit: ["unpriced token", "unpriced tokens"],
  },
  unparsed: {
    name: "Unreadable lines",
    title: "Sessions with the most lines not fully understood",
    column: "Lines",
    unit: ["line not understood", "lines not understood"],
  },
};

/** What narrows a ranked list. Everything is optional and combines. */
export interface SignalScope {
  /** A stored project id (an alias group's id covers all its roots). */
  projectId?: string;
  /** `retries` and `tool-errors`: count this tool only. */
  tool?: string;
  /** Sessions whose newest Claude Code version is this one. */
  version?: string;
  /** An `IdleCacheBucket.bucket` label. */
  idle?: string;
  /** Inclusive start-day range, YYYY-MM-DD. */
  from?: string;
  to?: string;
  /** Inclusive range of days API calls were made on, the days spend counts on.
   *  A session that ran over several days is in each of them. */
  activeFrom?: string;
  activeTo?: string;
}

/** Signals stored per day, so a call-day range measures them within the range. */
const DATED_SIGNALS: ReadonlySet<SessionSignal> = new Set(["cost", "cache-waste", "subagents"]);

const hasCallDays = (scope: SignalScope): boolean => Boolean(scope.activeFrom || scope.activeTo);

/** True when the list's values cover the range's API calls, not whole sessions. */
export const isDatedList = (signal: SessionSignal, scope: SignalScope): boolean =>
  hasCallDays(scope) && DATED_SIGNALS.has(signal);

/** What a call-day range does to the figures of a list; nothing without one. */
export const callDayNote = (signal: SessionSignal, scope: SignalScope): string | undefined =>
  !hasCallDays(scope)
    ? undefined
    : isDatedList(signal, scope)
      ? `${SIGNAL_INFO[signal].name} counts only the API calls of these days. The other columns cover each whole session.`
      : "Listed are the sessions with API calls on these days. The figures cover each whole session.";

/** Parts of the app a finding can point at when no session list shows its number. */
export type EvidenceSection =
  | "what-if"
  | "idle-cache"
  | "tool-error-trend"
  | "setup"
  | "parse-coverage"
  | "subagents";

export const SECTION_LABEL: Record<EvidenceSection, string> = {
  "what-if": "What-if repricing table",
  "idle-cache": "Idle time and cache waste",
  "tool-error-trend": "Weekly tool-error chart",
  setup: "Setup audit",
  "parse-coverage": "Parse coverage by version",
  subagents: "Subagent usage",
};

/** One of the sessions a finding rests on, ready to open. */
export interface EvidenceSession {
  /** Unique reference: `cc-analyzer analyze <ref>`, `#/session/<ref>`. */
  ref: string;
  path: string;
  sessionId: string | null;
  title: string | null;
  value: number;
  of?: number;
  names?: string[];
}

export interface SessionsEvidence extends SignalScope {
  kind: "sessions";
  signal: SessionSignal;
  /** The first few, once `withTopSessions` has run; the rules never set it. */
  top?: EvidenceSession[];
  /** How many sessions the whole list holds, set together with `top`. */
  sessions?: number;
}

export type EvidenceTarget = SessionsEvidence | { kind: "section"; section: EvidenceSection };

/** A listed session with the value of the signal it is ranked by. */
export interface SignalSession extends IndexedSession {
  projectId: string;
  projectAlias: string | null;
  projectPath: string | null;
  claudeDir: string;
  value: number;
  /** What `value` is a part of (turns, cost, tool calls, lines), when it is. */
  of?: number;
  /** What the value is made of: tools, files or models, most first. */
  names?: string[];
}

/** The ranked list plus the totals over its whole scope (never just the rows). */
export interface SignalReport {
  signal: SessionSignal;
  scope: SignalScope;
  /** Naming fields of the scoped project; null when unscoped. */
  project: {
    projectId: string;
    projectAlias: string | null;
    projectPath: string | null;
    claudeDir: string;
  } | null;
  /** Sessions in the scope, listed or not. */
  scanned: number;
  /** Sessions that belong in the list. `rows` may be capped below it. */
  sessions: number;
  total: number;
  of: number;
  worst: number;
  median?: number;
  p90?: number;
  /** `cost`: the share the most expensive tenth carries; null under ten sessions. */
  topDecileShare?: number | null;
  /** `cache-waste`: cache tokens read per token written. */
  ratio?: number;
  unpriced?: UnpricedModel[];
  rows: SignalSession[];
}

const n = (value: number): string => Math.round(value).toLocaleString("en-US");
const plural = (value: number, word: string): string =>
  `${n(value)} ${word}${value === 1 ? "" : "s"}`;

/** A value alone, for a table cell. */
export const formatSignalNumber = (signal: SessionSignal, value: number): string =>
  SIGNAL_INFO[signal].money
    ? formatUSD(value)
    : signal === "context-tax" || signal === "unpriced"
      ? formatCount(value)
      : n(value);

/** A value that explains itself: "12 retries", "$3.20 of $9.00". */
export function formatSignalValue(
  signal: SessionSignal,
  row: { value: number; of?: number },
): string {
  const text = formatSignalNumber(signal, row.value);
  const [one, many] = SIGNAL_INFO[signal].unit;
  if (one) return `${text} ${row.value === 1 ? one : many}`;
  const of = row.of !== undefined && row.of > 0 ? ` of ${formatUSD(row.of)}` : "";
  if (signal === "cache-waste") return `${text}${of} in cache writes wasted (est.)`;
  if (signal === "subagents") return `${text}${of} on subagents`;
  if (signal === "estimated") return `${text}${of} estimated`;
  return text;
}

/** What a listed row's value is out of, or made of. Empty when it says it all. */
export function signalDetail(signal: SessionSignal, row: SignalSession): string {
  const parts: string[] = [];
  if (row.of !== undefined && row.of > 0) {
    const share = pct(row.value / row.of);
    if (signal === "corrections" || signal === "interruptions") {
      parts.push(`${share} of ${plural(row.of, "turn")}`);
    } else if (signal === "tool-errors") {
      parts.push(`${share} of ${plural(row.of, "call")}`);
    } else if (signal === "unparsed") {
      parts.push(`${((row.value / row.of) * 100).toFixed(1)}% of ${plural(row.of, "line")}`);
    } else if (signal === "cache-waste") parts.push(`${share} of ${formatUSD(row.of)} written`);
    else if (signal === "cost") parts.push(`${share} of the session's ${formatUSD(row.of)}`);
    else parts.push(`${share} of ${formatUSD(row.of)}`);
  }
  if (row.names && row.names.length > 0) parts.push(row.names.join(", "));
  return parts.join(" · ");
}

/** Why a ranked list is empty although its scope holds sessions. */
export const signalEmptyText = (signal: SessionSignal, scanned: number): string =>
  `None of the ${plural(scanned, "session")} here has any ${SIGNAL_INFO[signal].name.toLowerCase()}.` +
  (SIGNAL_INFO[signal].neutral ? "" : " That is good news.");

/** A call-day range in words. */
export function callDayLabel({ activeFrom: from, activeTo: to }: SignalScope): string {
  if (from && to) return `API calls ${from === to ? `on ${from}` : `${from} to ${to}`}`;
  if (from) return `API calls ${from} or later`;
  return to ? `API calls ${to} or earlier` : "";
}

/** Which slice of the portfolio a list covers, read beside the finding (which
 *  names the project) or the project's own heading. */
export function scopeLabel(scope: SignalScope): string {
  const parts: string[] = [];
  if (scope.projectId) parts.push("this project");
  if (scope.tool) parts.push(scope.tool);
  if (scope.version) parts.push(`Claude Code ${scope.version}`);
  if (scope.idle) parts.push(scope.idle);
  if (scope.from && scope.to) parts.push(`started ${scope.from} to ${scope.to}`);
  else if (scope.from) parts.push(`started ${scope.from} or later`);
  else if (scope.to) parts.push(`started ${scope.to} or earlier`);
  const calls = callDayLabel(scope);
  if (calls) parts.push(calls);
  return parts.join(" · ");
}

/**
 * The totals behind a list in one sentence. It repeats the number the finding
 * cited, computed over the same rows, so following a finding never lands on a
 * page that shows some other figure.
 */
export function signalSummary(r: SignalReport, basis: CostBasis): string {
  const share = r.of > 0 ? r.total / r.of : 0;
  const ofSessions = `${n(r.sessions)} of ${plural(r.scanned, "session")}`;
  const across = `across ${plural(r.sessions, "session")}`;
  switch (r.signal) {
    case "cost":
      return (
        `${formatUSD(r.total)} ${costWords(basis).totalSpend} ${across}.` +
        (typeof r.topDecileShare === "number"
          ? ` The most expensive 10% carry ${pct(r.topDecileShare)} of it.`
          : "")
      );
    case "retries":
      return `${r.scope.tool ?? "Tool calls"} ${r.scope.tool ? "was" : "were"} retried ${plural(r.total, "time")} with identical input, in ${ofSessions}.`;
    case "test-streak":
      return (
        `${plural(r.sessions, "session")} hit ${THRASH_STREAK_MIN}+ consecutive failing test runs ` +
        `without a pass (worst streak: ${n(r.worst)}), of ${plural(r.of, "session")} that ran tests.`
      );
    case "re-reads":
      return (
        `${plural(r.total, "redundant read")} (3rd+ read of a file); ` +
        `${plural(r.sessions, "session")} with ${THRASH_REREAD_MIN} or more.`
      );
    case "corrections":
      return `${n(r.total)} of ${plural(r.of, "turn")} (${pct(share)}) opened by correcting the turn before, ${across}.`;
    case "interruptions":
      return `${n(r.total)} of ${plural(r.of, "turn")} (${pct(share)}) were interrupted mid-flight, ${across}.`;
    case "compactions":
      return `${ofSessions} (${pct(r.scanned > 0 ? r.sessions / r.scanned : 0)}) compacted, ${plural(r.total, "compaction")} in total.`;
    case "cache-waste":
      return (
        `About ${formatUSD(r.total)} of ${formatUSD(r.of)} ${costWords(basis).cacheWriteSpend} ` +
        `(${pct(share)}) went to writing an already cached prefix again or was never read back, over ${plural(r.scanned, "session")}. ` +
        `Read:write ${(r.ratio ?? 0).toFixed(1)}×.`
      );
    case "context-tax":
      return `Median ${n(r.median ?? 0)} tokens (p90 ${n(r.p90 ?? 0)}) on the first API call ${across}.`;
    case "subagents":
      return `${formatUSD(r.total)} of ${formatUSD(r.of)} (${pct(share)}) ran on subagents, in ${ofSessions}.`;
    case "tool-errors":
      return `${n(r.total)} of ${plural(r.of, "tool call")} (${(share * 100).toFixed(1)}%) errored, in ${ofSessions}.`;
    case "estimated":
      return `${formatUSD(r.total)} of the ${formatUSD(r.of)} total (${pct(share)}) was priced by the model-family heuristic, in ${ofSessions}.`;
    case "unpriced":
      return `${unpricedNote(r.unpriced ?? []) ?? "Every model has a known price."} ${plural(r.sessions, "session")} affected.`;
    case "unparsed":
      return `${n(r.total)} of ${plural(r.of, "line")} (${(share * 100).toFixed(1)}%) were not fully understood, in ${ofSessions}.`;
  }
}

/** The caveat a list must carry, when its signal has one. */
export function signalCaveat(signal: SessionSignal): string | undefined {
  if (signal === "corrections") return CORRECTION_CAVEAT;
  return SIGNAL_INFO[signal].money ? INDEXED_COST_CAVEAT : undefined;
}
