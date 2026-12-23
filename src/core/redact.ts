/**
 * The ONE redaction path for session exports.
 *
 * Bun-free and pure. Every surface that emits a shareable session (CLI
 * `analyze --redact` / `export`, the TUI export, `GET /api/sessions/:id/export`,
 * the markdown/HTML builders) goes through `redactAnalysis()` /
 * `buildSessionJsonPayload()` so what "redacted" means cannot drift between
 * them (it did, four times over, before this module existed).
 *
 * Allowlist-minded: the redactor is a generic deep walk, not a list of fields
 * to blank. Numbers, booleans and structure survive; a *string* survives only
 * when its key has a rule, and the rule decides on the value, not on trust in
 * the key. Everything else — including a string field added to
 * `SessionAnalysis` next year — is replaced by `REDACTED`.
 *
 * Names people chose become numbered ones that hold within one document:
 * `skill-1`, `mcp-server-1`, `agent-1`, `tool-1`, `model-1`. Two names never
 * share a number, so no row of a table is lost. What Claude Code or Anthropic
 * named stays readable (`BUILTIN_TOOLS`, `isPublicModel()`). The same rules
 * (`toolName`, `modelName`, …) serve a session, a bundle and the weekly digest:
 * a kind of name that is private in one is private in all.
 *
 * Records are the exception to look out for, because their *keys* can be text:
 * a record keyed by names goes in `RECORD_RULES`, one keyed by commands or paths
 * in `REDACT_DROPPED_KEYS`. The canary tests in `test/core/redact.test.ts` fail
 * if a planted string survives anywhere, and do not compile if `SessionAnalysis`
 * gains a record they do not know.
 */

import type { SessionAnalysis } from "./analyze.ts";
import type { CostBasis } from "./cost-framing.ts";
import type { WeeklyDigest } from "./digest.ts";
import { buildPortfolioDiagnostics, type PortfolioSignals } from "./portfolio-diagnostics.ts";
import type { PricingTable } from "./pricing.ts";
import { emptyRecord, ownValue } from "./records.ts";
import type { SessionHealthReport } from "./session-health.ts";
import type { SessionCostRank, WhatIfRepricing } from "./stats-types.ts";
import type { TranscriptItem } from "./transcript.ts";

export const REDACTED = "[redacted]";

/** Transcript caps, centralized so every surface truncates identically. */
export const TRANSCRIPT_MAX_ITEMS = 600;
export const TRANSCRIPT_MAX_BODY_CHARS = 2000;

/** Records keyed by free text (command heads, file paths…): emptied wholesale. */
export const REDACT_DROPPED_KEYS: ReadonlySet<string> = new Set([
  "bashCommands",
  "bashErrors",
  "commandHeads",
  "commandHeadErrors",
  "rereadCounts",
]);

/** Object keys removed outright (full tool input/result bodies). */
const OMITTED_KEYS: ReadonlySet<string> = new Set(["detail"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Built-in agent types / tools that are product vocabulary, not user config. */
export const BUILTIN_AGENT_TYPES: ReadonlySet<string> = new Set([
  "general-purpose",
  "Explore",
  "Plan",
  "statusline-setup",
  "output-style-setup",
  "claude-code-guide",
  "Task",
  "Agent",
  "Read",
  "Bash",
  "Edit",
  "Write",
  "Grep",
  "Glob",
]);

/** Tools Claude Code itself ships. Any other name was chosen by someone. */
const BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  ...["Agent", "AgentOutputTool", "Artifact", "AskUserQuestion", "Bash", "BashOutput", "Config"],
  ...["CronCreate", "CronDelete", "CronList", "Edit", "EnterPlanMode", "EnterWorktree"],
  ...["ExitPlanMode", "ExitWorktree", "Glob", "Grep", "KillBash", "KillShell", "LS", "LSP"],
  ...["ListMcpResourcesTool", "ListPlugins", "ListSkills", "Monitor", "MultiEdit", "NotebookEdit"],
  ...["NotebookRead", "PowerShell", "PushNotification", "REPL", "Read", "ReadMcpResourceDirTool"],
  ...["ReadMcpResourceTool", "RemoteTrigger", "ReportFindings", "ScheduleWakeup", "SearchPlugins"],
  ...["SearchSkills", "SendMessage", "SendUserFile", "SendUserMessage", "Skill", "SlashCommand"],
  ...["StructuredOutput", "SubagentHandback", "SuggestPluginInstall", "Task", "TaskCreate"],
  ...["TaskGet", "TaskList", "TaskOutput", "TaskStop", "TaskUpdate", "TeamCreate", "TeamDelete"],
  ...["TodoRead", "TodoWrite", "ToolSearch", "WaitForMcpServers", "WebFetch", "WebSearch"],
  ...["Workflow", "Write"],
]);

/** Step and transcript labels that are our own words; any other label is a tool's name. */
const FIXED_LABELS: ReadonlySet<string> = new Set([
  ...["You", "Assistant", "thinking", "result", "result (error)", "tool"],
  ...["Compaction summary", "Task notification", "Agent message", "Command output"],
  "Local command",
]);

/**
 * A model id as Anthropic, Bedrock and Vertex publish them. Strict on purpose:
 * an id is a free-text setting, so whatever stands before or after the published
 * part (an account, a deployment, a gateway's own alias) was chosen by someone.
 */
const CLAUDE_MODEL =
  /^(?:(?:(?:us|eu|apac|au|jp|global|us-gov)\.)?anthropic[./])?claude-(?:(?:\d{1,2}(?:[-.]\d{1,2})?-)?(?:opus|sonnet|haiku|instant|fable|mythos)(?:-\d{1,2}(?:[-.]\d{1,2})?)?|\d(?:\.\d)?)(?:-preview|-latest)?(?:-v\d{1,2})?(?:[-@]20\d{6}|@latest|@default)?(?:-v\d{1,2}(?::\d{1,2})?)?(?:\[\d{1,2}[km]\])?$/i;

/** What stands where a call names no real model: Claude Code's error stubs, ours. */
const NO_MODEL: ReadonlySet<string> = new Set(["", "<synthetic>", "(unknown)"]);

/** Is this id public knowledge: a published Claude id, or one the price list has? */
export function isPublicModel(id: string, pricing: PricingTable = {}): boolean {
  return (
    NO_MODEL.has(id) ||
    CLAUDE_MODEL.test(id) ||
    // `hasOwn`: "constructor" is not in the price list.
    Object.hasOwn(pricing, id) ||
    Object.hasOwn(pricing, `anthropic/${id}`)
  );
}

/** Compaction triggers Claude Code writes. */
export const KNOWN_COMPACT_TRIGGERS: ReadonlySet<string> = new Set(["auto", "manual"]);
/** Anthropic API stop reasons. */
export const KNOWN_STOP_REASONS: ReadonlySet<string> = new Set([
  "end_turn",
  "tool_use",
  "max_tokens",
  "stop_sequence",
  "pause_turn",
  "refusal",
]);
/** Claude Code permission modes. */
export const KNOWN_PERMISSION_MODES: ReadonlySet<string> = new Set([
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "auto",
  "dontAsk",
]);

const VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]{1,20})?$/;
/** A month, a day or an ISO timestamp. */
const DATE_PATTERN = /^\d{4}-\d\d(-\d\d([T ]\d\d:\d\d[\d:.]*(Z|[+-]\d\d:?\d\d)?)?)?$/;
const MCP_TOOL = /^mcp__(.+?)__(.+)$/;

/** Kinds of private names, with how the numbered stand-in starts. */
const PREFIXES = {
  skills: "skill-",
  mcp: "mcp-server-",
  agents: "agent-",
  tools: "tool-",
  models: "model-",
  files: "file-",
  transcripts: "subagent-",
  // Names a sentence uses.
  projects: "Project ",
  roots: "Root ",
} as const;
type NameKind = keyof typeof PREFIXES;

/** The stand-ins handed out so far in one document. */
type Names = Record<NameKind, Map<string, string>> & { pricing?: PricingTable };

/**
 * Model names of one shared document. A bundle passes the same one to every file
 * in it, so `model-1` in a CSV is `model-1` in each session.
 */
export type ModelNames = Pick<Names, "models" | "pricing">;

/** @param ids models known beforehand, numbered in alphabetical order. */
export function modelNames(pricing?: PricingTable, ids: Iterable<string> = []): ModelNames {
  const names: ModelNames = { pricing, models: new Map() };
  for (const id of [...new Set(ids)].sort()) redactModel(id, names);
  return names;
}

function emptyNames(models: ModelNames = modelNames()): Names {
  return {
    skills: new Map(),
    mcp: new Map(),
    agents: new Map(),
    tools: new Map(),
    files: new Map(),
    transcripts: new Map(),
    projects: new Map(),
    roots: new Map(),
    ...models,
  };
}

function alias(names: Pick<Names, NameKind>, kind: NameKind, name: string): string {
  const map = names[kind];
  let v = map.get(name);
  if (v === undefined) {
    v = `${PREFIXES[kind]}${map.size + 1}`;
    map.set(name, v);
  }
  return v;
}

/** The id itself when it is public, else its `model-N`. */
export function redactModel(id: string, names: ModelNames): string {
  return isPublicModel(id, names.pricing) ? id : alias(names as Names, "models", id);
}

/** Both halves of `mcp__<server>__<tool>` are private; the shape stays, so it
 *  still reads as an MCP tool. */
function toolName(name: string, names: Names): string {
  if (BUILTIN_TOOLS.has(name)) return name;
  const server = MCP_TOOL.exec(name)?.[1];
  const tool = alias(names, "tools", name);
  return server === undefined ? tool : `mcp__${alias(names, "mcp", server)}__${tool}`;
}

type Rule = (value: string, names: Names) => string;
const keep: Rule = (value) => value;
const matching =
  (pattern: RegExp): Rule =>
  (value) =>
    pattern.test(value) ? value : REDACTED;
const oneOf =
  (known: ReadonlySet<string>): Rule =>
  (value) =>
    known.has(value) ? value : REDACTED;
const date = matching(DATE_PATTERN);
const version = matching(VERSION_PATTERN);
const agentName: Rule = (v, names) => (BUILTIN_AGENT_TYPES.has(v) ? v : alias(names, "agents", v));
const skillName: Rule = (v, names) => alias(names, "skills", v);

/** String keys (of session data) whose value is kept as it is: the session's id
 *  and words from fixed vocabularies in our own code. */
export const REDACT_VERBATIM_KEYS = ["sessionId", "kind", "status", "role", "quality"] as const;

/** What happens to a string, by its key. Strings in an array go by the array's key. */
const SESSION_RULES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ...REDACT_VERBATIM_KEYS.map((key) => [key, keep] as const),
  ["model", redactModel],
  ["models", redactModel],
  ["bestModel", redactModel],
  ["unknownWindow", redactModel],
  ["tool", toolName],
  ["label", (v, names) => (FIXED_LABELS.has(v) ? v : toolName(v, names))],
  ["subagentType", agentName],
  ["subagents", agentName],
  ["version", version],
  ["versions", version],
  ["timestamp", date],
  ["startTime", date],
  ["endTime", date],
  ["day", date],
  ["trigger", oneOf(KNOWN_COMPACT_TRIGGERS)],
  ["stopReason", oneOf(KNOWN_STOP_REASONS)],
  ["permissionMode", oneOf(KNOWN_PERMISSION_MODES)],
]);

/** Strings of a health report. Its sentences are ours (`SessionHealthFinding`). */
const HEALTH_RULES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ...["status", "code", "severity", "title", "evidence", "action"].map(
    (key) => [key, keep] as const,
  ),
  ["file", (v, names) => alias(names, "transcripts", v)],
]);

/** Records whose keys are names or enum values, by the record's key. */
const RECORD_RULES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ["models", redactModel],
  ["tools", toolName],
  ["toolErrors", toolName],
  ["toolCounts", toolName],
  ["retriesByTool", toolName],
  ["stopReasons", oneOf(KNOWN_STOP_REASONS)],
  ["permissionModes", oneOf(KNOWN_PERMISSION_MODES)],
  ["skills", skillName],
  ["skillErrors", skillName],
  ["skillTurnCosts", skillName],
  ["slashCommands", skillName],
]);

/** Several unknown enum values share the key `REDACTED`: their counts add up. */
function addTo(out: Record<string, unknown>, k: string, v: unknown): void {
  const prev = ownValue(out, k);
  out[k] = typeof prev === "number" && typeof v === "number" ? prev + v : v;
}

function scrub(value: unknown, key: string, names: Names, rules = SESSION_RULES): unknown {
  if (typeof value === "string") return rules.get(key)?.(value, names) ?? REDACTED;
  if (Array.isArray(value)) return value.map((v) => scrub(v, key, names, rules));
  if (!isPlainObject(value)) return value; // number | boolean | null | undefined
  if (REDACT_DROPPED_KEYS.has(key)) return {};
  const out = emptyRecord<unknown>();
  const keyRule = RECORD_RULES.get(key);
  for (const [k, v] of Object.entries(value)) {
    // The key of an entry in such a record is a name, never a field: a skill
    // called "commandHeads" must not have its value read by the field's rule.
    if (keyRule) addTo(out, keyRule(k, names), scrub(v, "", names, rules));
    else if (!OMITTED_KEYS.has(k)) out[k] = scrub(v, k, names, rules);
  }
  return out;
}

/**
 * The names in one session, numbered alphabetically. Found by a trial run of the
 * redaction itself, so a name cannot be known to one and missed by the other.
 * Deterministic, so two redactions of one session agree.
 */
function namesOf(analysis: SessionAnalysis, models: ModelNames): Names {
  const found = emptyNames(modelNames(models.pricing));
  scrub(analysis, "", found);
  const names = emptyNames(models);
  for (const kind of Object.keys(PREFIXES) as NameKind[])
    for (const name of [...found[kind].keys()].sort()) alias(names, kind, name);
  return names;
}

/** The parts of a session export that hold text. */
export interface SessionParts {
  analysis: SessionAnalysis;
  whatIf?: WhatIfRepricing;
  health?: SessionHealthReport;
  transcript?: readonly TranscriptItem[];
}

/**
 * Deep-cloned copy of `parts` safe to share, all with the same numbered names.
 * Numeric metrics, structure and timestamps survive; every free-text, path,
 * command, branch, title, prompt, summary and result field becomes `REDACTED`.
 * Arrays of redacted strings keep their length. The input is never mutated.
 */
export function redactSession<T extends SessionParts>(
  parts: T,
  models: ModelNames = modelNames(),
): T {
  const { health, ...rest } = parts;
  const names = namesOf(parts.analysis, models);
  const out = scrub(rest, "", names) as T;
  if (health) out.health = scrub(health, "", names, HEALTH_RULES) as SessionHealthReport;
  return out;
}

/** `redactSession` for the analysis alone. */
export function redactAnalysis(analysis: SessionAnalysis, models?: ModelNames): SessionAnalysis {
  return redactSession({ analysis }, models).analysis;
}

/** Rows of the index and of the portfolio rollups. */
const AGGREGATE_RULES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ...SESSION_RULES,
  // Histogram buckets ("2-5"), ours.
  ["label", keep],
  ["session_id", keep],
  ["start_time", date],
  ["end_time", date],
  ["firstDay", date],
  ["lastDay", date],
  ["month", date],
  ["prevMonth", date],
  ["week", date],
  ["mode", oneOf(KNOWN_PERMISSION_MODES)],
  ["reason", oneOf(KNOWN_STOP_REASONS)],
]);

/**
 * Same allowlist walk for a portfolio/project aggregate payload (stats rows):
 * numbers and dates survive, every other string (project paths, titles, command
 * heads, skill names) becomes `REDACTED`. Callers should still pick the
 * sections they emit — this is the safety net, not the selection.
 */
export function redactAggregate<T>(value: T, models?: ModelNames): T {
  return scrub(value, "", emptyNames(models), AGGREGATE_RULES) as T;
}

/** String keys of the weekly digest and its insight signals. */
const DIGEST_RULES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ["start", date],
  ["end", date],
  ["today", date],
  ["newestDay", date],
  ["week", date],
  // Fixed vocabularies in our own code.
  ["bucket", keep],
  ["severity", keep],
  ["code", keep],
  ["costBasis", keep],
  ["model", redactModel],
  ["models", redactModel],
  ["bestModel", redactModel],
  ["unknownWindow", redactModel],
  ["tool", toolName],
  ["version", version],
  ["file", (v, names) => alias(names, "files", v)],
  // '' is an alias group that spans several roots, not a name.
  ["claudeDir", (v, names) => (v === "" ? "" : alias(names, "roots", v))],
]);

/** The digest counterpart of `scrub`: every string is looked up by its key, and
 *  one with no rule becomes `REDACTED`. */
function scrubDigest(value: unknown, key: string, names: Names): unknown {
  if (typeof value === "string") return DIGEST_RULES.get(key)?.(value, names) ?? REDACTED;
  if (Array.isArray(value)) return value.map((v) => scrubDigest(v, key, names));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = scrubDigest(v, k, names);
  if (typeof value.projectId === "string") {
    // The alias is what every renderer shows; the id and the path only name it.
    const name = alias(names, "projects", value.projectId);
    out.projectId = name;
    out.projectAlias = name;
    if ("projectPath" in value) out.projectPath = null;
  }
  if (key === "skills" && typeof value.name === "string") out.name = skillName(value.name, names);
  if (key === "findings" && typeof value.subject === "string") {
    // A setup-audit finding: its texts quote names, its code says what it is.
    if (value.code === "unused-mcp-server") out.subject = alias(names, "mcp", value.subject);
    out.title = value.code;
  }
  return out;
}

/**
 * The shareable form of a weekly digest: spend, counts, dates and public
 * model names stay; projects, data directories, skills, tools, MCP servers and
 * files become pseudonyms that are stable within this one document.
 *
 * The findings are free text that quotes such names, so they are not edited:
 * the rules run again over redacted `signals`, which leaves nothing private for
 * any of them to quote, however their wording changes.
 */
export function redactDigest(
  digest: WeeklyDigest,
  signals: PortfolioSignals,
  pricing?: PricingTable,
): WeeklyDigest {
  const names = emptyNames(modelNames(pricing));
  // `knownLabels` names every indexed project and serves no purpose once the
  // names are unique by construction.
  const { insights: _insights, knownLabels: _known, ...period } = digest;
  const redacted = scrubDigest(period, "", names) as Omit<WeeklyDigest, "insights">;
  return {
    ...redacted,
    // What a finding points at (sessions, project ids) leads nowhere outside this
    // computer, and could only name things.
    insights: buildPortfolioDiagnostics(
      scrubDigest(signals, "", names) as PortfolioSignals,
      digest.costBasis,
    ).map(({ evidenceTargets: _targets, ...finding }) => finding),
    redacted: true,
  };
}

/** Cap a transcript at the shared item/body limits (never mutates the input). */
export function capTranscript(items: readonly TranscriptItem[]): TranscriptItem[] {
  return items
    .slice(0, TRANSCRIPT_MAX_ITEMS)
    .map((t) => ({ ...t, body: t.body.slice(0, TRANSCRIPT_MAX_BODY_CHARS) }));
}

export interface SessionJsonPayloadOptions {
  redact?: boolean;
  /** Names of private models when redacting (`modelNames`). */
  models?: ModelNames;
  includeTranscript?: boolean;
  /** Raw (uncapped) transcript; the builder caps and, when redacting, blanks it. */
  transcript?: readonly TranscriptItem[];
  /** Number of unparseable lines (`parsed.errors.length`). Always emitted. */
  parseErrors?: number;
  health?: SessionHealthReport;
  whatIf?: WhatIfRepricing;
  rank?: SessionCostRank | null;
  costBasis?: CostBasis;
}

/**
 * The exact JSON-able object every surface emits for one session, so CLI,
 * TUI and web exports are byte-identical for the same inputs.
 */
export function buildSessionJsonPayload(
  analysis: SessionAnalysis,
  opts: SessionJsonPayloadOptions = {},
): Record<string, unknown> {
  const parts: SessionParts = {
    analysis,
    whatIf: opts.whatIf,
    health: opts.health,
    ...(opts.includeTranscript && opts.transcript
      ? { transcript: capTranscript(opts.transcript) }
      : {}),
  };
  const shown = opts.redact === true ? redactSession(parts, opts.models) : parts;
  const payload: Record<string, unknown> = {
    ...shown.analysis,
    parseErrors: opts.parseErrors ?? 0,
    health: shown.health,
    whatIf: shown.whatIf,
    rank: opts.rank,
    costBasis: opts.costBasis,
  };
  if (shown.transcript && opts.transcript) {
    payload.transcript = shown.transcript;
    // A capped transcript must say so, or the file reads as the whole session.
    payload.transcriptTotal = opts.transcript.length;
    payload.transcriptTruncated =
      opts.transcript.length > TRANSCRIPT_MAX_ITEMS ||
      opts.transcript.some((t) => t.body.length > TRANSCRIPT_MAX_BODY_CHARS);
  }
  return payload;
}
