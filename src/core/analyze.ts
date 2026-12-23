import {
  type CacheRewrite,
  type CacheRewriteRun,
  CacheRewriteTracker,
  type CacheWaste,
  rewriteCost,
} from "./cache-rewrites.ts";
import {
  type AgentMeta,
  type AssistantEvent,
  type ContentBlock,
  contentBlocks,
  countOf,
  isCorrectionPrompt,
  isInterruptionEvent,
  isRealPrompt,
  isUsableAssistant,
  isUsableUser,
  nameOf,
  type ParseCoverage,
  promptTitle,
  type SessionEvent,
  slashCommandName,
  type ToolUseBlock,
  textOf,
  type Usage,
} from "./events.ts";
import {
  addCost,
  addTokens,
  type CostBreakdown,
  cacheTokens,
  ioTokens,
  isEmptyCall,
  type PricingGap,
  type PricingTable,
  priceCall,
  promptTokens,
  type TokenCounts,
  zeroCost,
  zeroTokens,
} from "./pricing.ts";
import { emptyRecord } from "./records.ts";
import { isPlausibleMs, localDayOfMs } from "./stats-types.ts";
import {
  capDetail,
  makeResultHint,
  resultToText,
  summarizeToolUse,
  type TurnStep,
  truncate,
} from "./steps.ts";
import { singleLine } from "./terminal-text.ts";

export interface ApiCall {
  uuid?: string;
  model?: string;
  timestamp?: string;
  isSidechain: boolean;
  /** Why the API response ended (e.g. end_turn, tool_use, max_tokens). */
  stopReason?: string;
  tokens: TokenCounts;
  cost: CostBreakdown;
  /** Set when this call paid again for a prefix that had already been cached. */
  cacheRewrite?: CacheRewrite;
  /** Ordered timeline of this inference: narration, thinking, tool operations. */
  steps: TurnStep[];
}

export interface Turn {
  index: number;
  prompt: string;
  promptId?: string;
  permissionMode?: string;
  startTime?: string;
  endTime?: string;
  models: string[];
  apiCalls: ApiCall[];
  /** Main-chain API calls only — a subagent burst is one main-loop step, so
   * turn-depth analytics count this, not apiCalls.length. */
  mainApiCalls: number;
  tokens: TokenCounts;
  cost: CostBreakdown;
  toolCounts: Record<string, number>;
  /** True when this turn carries a user interruption marker — the per-turn
   * position behind the `interruptionTurns` counter, same attribution rule. */
  interrupted?: boolean;
  /** True when this turn's prompt opened with a correction marker
   * (`isCorrectionPrompt`) — the per-turn position behind `correctionTurns`. */
  correction?: boolean;
  /** Retries (identical consecutive tool calls, any chain) issued in this turn. */
  retries: number;
  /** The part of `retries` that ran the same test command again. */
  testRetries: number;
  /** Failing test runs *issued* in this turn — attributed to the turn whose
   * tool_use ran the test, even when the result line lands after the next
   * prompt opened. Σ over turns can exceed nothing: it equals `testFailures`
   * for results that arrived; a never-resolved test call counts nowhere. */
  testFailures: number;
  /** Redundant `Read`s (third-plus read of a file on one chain) in this turn. */
  redundantReads: number;
}

/** Turn-scoped cost attributed to one skill (see `SessionAnalysis.skillTurnCosts`). */
export interface SkillTurnCost {
  /** Turns in which the skill was invoked at least once. */
  turns: number;
  /** Σ cost of those turns (every API call in them, subagents included). */
  cost: number;
}

export interface ModelUsage {
  apiCalls: number;
  tokens: TokenCounts;
  cost: CostBreakdown;
  /** Context-window size of the model (pricing `maxInputTokens`), when known —
   * lets the context-fill charts draw the limit line without a pricing table. */
  contextLimit?: number;
}

/**
 * One context compaction. Newer Claude Code versions log a
 * `system`/`compact_boundary` event carrying trigger + pre-compaction token
 * count; older versions only leave the synthetic summary prompt
 * (`isCompactSummary`), which yields a timestamp-only record.
 */
export interface Compaction {
  timestamp?: string;
  /** The boundary/summary event's uuid, when present. Continuation files copy
   * the parent's boundary verbatim (same uuid), and session files themselves
   * get copied around — rollups dedupe own compactions on this id so one
   * compaction never counts twice across rows. */
  uuid?: string;
  /** "auto" | "manual" when known (from compactMetadata). */
  trigger?: string;
  /** Context tokens just before the compaction, when known. */
  preTokens?: number;
  /** True when the compaction happened inside a subagent (sidechain)
   * transcript — it compacted that subagent's own context window, not the
   * main chain's, so it must not be marked on the main context chart. */
  isSidechain?: boolean;
  /** True when the record precedes any API call in the file. Continuation
   * files copy the parent session's final compact_boundary at their start, so
   * such a record describes the *parent's* compaction — portfolio rollups
   * must not count it again here. */
  inherited?: boolean;
}

/**
 * One subagent burst: every sidechain API call sharing one chain (see
 * `chainOf` — a chain roots at the first sidechain event whose parent is
 * main-chain/unknown, so nested Task spawns inside a subagent fold into the
 * spawning burst rather than starting their own).
 *
 * `subagentType` is **best-effort**: a burst's root user event carries the
 * Task prompt verbatim, so bursts are matched to main-chain `Task`/`Agent`
 * tool_uses by that prompt text (each spawn consumed once, in order); when no
 * prompt matches — older files, truncated prompts — and the session's spawn
 * count equals its burst count, spawns are zipped to bursts in start order.
 * Otherwise the type stays undefined rather than guessed.
 */
export interface SidechainBurst {
  /** Best-effort subagent type (Task `subagent_type`), when attributable —
   * except where `agentId` is set, which makes it exact. */
  subagentType?: string;
  /** The subagent's own id, when the session used the per-session
   * `subagents/` layout. Its presence is what makes `subagentType` exact. */
  agentId?: string;
  /** Nesting level from the declaring `.meta.json`: 1 for an agent the main
   * chain spawned, deeper for an agent spawned by another agent. */
  spawnDepth?: number;
  /** Index of the turn open when the burst's first call landed; undefined
   * before the first real prompt. */
  turnIndex?: number;
  apiCalls: number;
  cost: number;
  tokens: TokenCounts;
  startTime?: string;
  endTime?: string;
}

export interface SessionTotals {
  turns: number;
  apiCalls: number;
  toolCalls: number;
  tokens: TokenCounts;
  cost: CostBreakdown;
  webSearches: number;
  webFetches: number;
  /** API calls made on sidechains (subagents), and their cost. */
  sidechainApiCalls: number;
  sidechainCost: number;
  /** Wall-clock ms where consecutive events were ≤ ACTIVE_GAP_MS apart — the
   * agent (or the human) was actively working, as opposed to the session
   * sitting open. Always ≤ durationMs. */
  activeMs: number;
  /** The gaps `activeMs` excluded (each > ACTIVE_GAP_MS), in time order — so
   * "idle" on a chart is the same clock the active-time metric uses. */
  idlePeriods: IdlePeriod[];
}

/** One idle stretch: a gap > `ACTIVE_GAP_MS` between consecutive event
 * timestamps — the exact gaps `activeMs` excludes, so a session's idle
 * periods and its active time are complements of one clock. */
export interface IdlePeriod {
  /** Epoch ms of the last event before the gap. */
  startMs: number;
  durationMs: number;
}

/** One model's usage within one local clock hour, so a session's spend lands on
 * the days it was spent, not on the day the session started. */
export interface HourUsage {
  /** Local YYYY-MM-DD the calls were made; null when nothing in the session
   * carries a usable timestamp (the indexer then falls back to the file's). */
  day: string | null;
  /** Local hour, 0-23. */
  hour: number;
  /** Empty for calls that name no model. */
  model: string;
  apiCalls: number;
  tokens: TokenCounts;
  cost: CostBreakdown;
  sidechainApiCalls: number;
  sidechainCost: number;
  /** This hour's part of `CacheWaste`: rewrites when they happened, unread
   * writes (known only once the session is over) in proportion to its writes. */
  cacheWaste: number;
  /** Prompt-side tokens of the largest single call here (`promptTokens`): sums
   * and averages cannot show whether every prompt fits a context window. */
  maxPrompt: number;
}

export interface SessionAnalysis {
  sessionId?: string;
  /** The user's name for the session, else Claude Code's, else the start of the
   * first prompt (`promptTitle`): always private text. */
  title?: string;
  projectPath?: string;
  gitBranches: string[];
  versions: string[];
  startTime?: string;
  endTime?: string;
  durationMs?: number;
  totals: SessionTotals;
  /** Per-turn timeline. Empty when analysis ran in aggregate-only mode. */
  turns: Turn[];
  models: Record<string, ModelUsage>;
  /**
   * The same usage as `totals`, split by the local hour each call was made and
   * by model; summed, it equals `totals`. A call without a usable timestamp goes
   * to the hour of the event before it, or to the session's first dated one.
   * Available in aggregate mode.
   */
  usageByHour: HourUsage[];
  /** What the prompt cache cost without paying back. Available in aggregate mode. */
  cacheWaste: CacheWaste;
  /** Calls that could not be priced exactly, per model and speed: what was
   * estimated, and what counts as $0 because no price is known. Empty when
   * every call was priced from its own model's published rates. */
  pricingGaps: PricingGap[];
  tools: Record<string, number>;
  /** Per-tool count of tool_uses whose result was an error. */
  toolErrors: Record<string, number>;
  /** Per-skill invocation count (a `Skill` tool_use with a resolvable name). */
  skills: Record<string, number>;
  /** Per-skill count of `Skill` invocations whose result was an error. */
  skillErrors: Record<string, number>;
  /**
   * Turn-scoped cost attribution per skill: for each skill, how many turns
   * invoked it and the total cost of those turns — every API call made in the
   * turn, sidechains included, because a subagent burst belongs to the turn
   * that spawned it. Attribution keys off the `Skill` tool_use (the
   * invocation), not its later tool_result.
   *
   * This is tighter than the session-scoped rollup (which charges a skill the
   * whole session), but it is still **correlational, not causal**: a turn
   * invoking N distinct skills counts its FULL cost toward each of them, so
   * summing across skills can exceed the session's cost. Turns are attributed
   * only from the first real prompt onward; anything before it belongs to no
   * turn. Empty when the session invoked no skills. Available in aggregate mode.
   */
  skillTurnCosts: Record<string, SkillTurnCost>;
  /**
   * Prompt-type slash commands the user typed (`/deploy` → `deploy`), by count.
   * Running a skill this way leaves no `Skill` tool_use, so these are not
   * `skills` invocations and carry no cost; the setup audit reads them only as
   * proof of use. Local-only commands (`/exit`) are not recorded. Available in
   * aggregate mode.
   */
  slashCommands: Record<string, number>;
  subagents: string[];
  /**
   * Per-burst sidechain spend (see `SidechainBurst`), ordered by start time
   * (timestamp-less bursts keep stream order, last). **Detail mode only** —
   * always empty in aggregate mode, so the indexer's streaming path never
   * pays for the per-chain accumulators it would immediately discard. Not
   * flattened into the index.
   */
  sidechainBursts: SidechainBurst[];
  filesTouched: string[];
  /** Count of API calls per stop_reason (end_turn, tool_use, max_tokens, …). */
  stopReasons: Record<string, number>;
  /** Count of turns per permission mode ("default" when the event carries none). */
  permissionModes: Record<string, number>;
  /** Bash invocations per command family (git, bun, npm, …). */
  bashCommands: Record<string, number>;
  /** Bash invocations per command family whose result was an error. */
  bashErrors: Record<string, number>;
  /** Raw normalized command heads per shell segment (see `commandHead`) and
   * the subset whose result errored — what the index stores for query-time
   * classification. */
  commandHeads: Record<string, number>;
  commandHeadErrors: Record<string, number>;
  /** Bash invocations that look like a test run, and how many of those failed. */
  testRuns: number;
  testFailures: number;
  /** Consecutive tool calls with identical tool + input (churn / wasted loops). */
  retries: number;
  retriesByTool: Record<string, number>;
  /** The part of `retries` that ran the same test command again: the same event
   * as a failing-test streak when the runs fail, so a surface naming both says so. */
  testRetries: number;
  /**
   * Longest run of consecutive *failing* test invocations on one chain — the
   * edit→test→fail loop signal. A test invocation is a Bash call satisfying
   * `isTestCommand()`; "failing" means its tool_result was an error. A passing
   * test run resets the streak; non-test tool calls between the failures do
   * NOT (the loop is edit→test→fail→edit→test→fail — the edits sit between the
   * failures). Chains are independent (a parallel subagent gets its own
   * cursor), and every cursor resets at each new turn, like retry detection.
   * Unlike raw command heads, this bakes the `isTestCommand()` classification
   * into the index and needs a reindex to evolve — accepted, the same
   * trade-off `testRuns` already makes. Available in aggregate mode.
   */
  testFailStreak: number;
  /**
   * File edits (`Write`, `Edit`, …) made between the runs of that longest streak.
   * What tells an edit-test loop from the same tests being run again unchanged.
   * On the main chain a subagent's edits count too; an edit made through the
   * shell is not seen. Ties go to the streak with more edits.
   */
  testStreakEdits: number;
  /**
   * Redundant `Read` invocations: per chain, reads of the same `file_path`
   * beyond the SECOND — re-reading a file once is often legitimate (it changed
   * after an edit), so redundancy starts at the third read
   * (Σ per chain+file of max(0, reads − 2)). Reads with different
   * `offset`/`limit` params still count as reads of the file — a deliberate
   * simplification, since they are usually re-pagination of the same content.
   * Not reset per turn (re-reading across turns is exactly the cost pattern),
   * but chains stay isolated. Available in aggregate mode.
   */
  redundantReads: number;
  /** Files some chain read ≥ 3 times, ordered by total session-wide reads
   * (most re-read first), capped at 20 entries. */
  rereadFiles: string[];
  /** Session-wide read count of each file in `rereadFiles`, across chains. */
  rereadCounts: Record<string, number>;
  /**
   * Turns whose events include a machine-written user interruption marker
   * (`isInterruptionMarker`: "[Request interrupted by user]" /
   * "…for tool use]") — the user hit Esc on a response or a pending tool call.
   * Counted once per turn, however many markers the turn carries. Main chain
   * only: an interruption inside a subagent transcript belongs to that
   * subagent's burst, not to the user's dialogue. The marker rides on the
   * message text or, when the interrupt cancelled a pending tool call, inside
   * a `tool_result` block — that second shape is *not* a real prompt, so it
   * marks the turn already open instead of opening one. A plain marker message
   * IS a real prompt under `isRealPrompt` (turn segmentation is unchanged), so
   * it typically opens — and is counted against — its own short turn; a marker
   * seen before any real prompt belongs to no turn and is not counted, the
   * same rule `turnDepths` applies. Available in aggregate mode.
   */
  interruptionTurns: number;
  /**
   * REAL user prompts (per `isRealPrompt`) that open with a correction marker
   * (`isCorrectionPrompt`: "no, …", "that's not what I meant", "undo that",
   * "still broken", …) — the user redoing the previous turn. A conservative
   * English-only keyword heuristic; false negatives are expected and fine.
   * Independent of `interruptionTurns` — a turn can be interrupted *and* the
   * next prompt can be a correction, and the two counters deliberately do not
   * dedupe against each other (they measure different acts: cutting a response
   * off vs. re-asking). Share = correctionTurns / totals.turns, since
   * `totals.turns` counts exactly the real prompts. Available in aggregate mode.
   */
  correctionTurns: number;
  /** Total characters across every turn's prompt (survives aggregate mode). */
  promptChars: number;
  /** Main-chain API calls per turn, in order — the turn-depth series. Available
   * even in aggregate mode, where `turns` is empty. */
  turnDepths: number[];
  /**
   * Prompt-side tokens (input + cache-read + both cache-write TTLs) of the
   * session's FIRST main-chain API call — a heuristic for the fixed context
   * overhead every session pays before the user's own work adds anything:
   * system prompt + CLAUDE.md + MCP tool schemas. Sidechains run in their own
   * context windows, so subagent calls are skipped; the value is taken from
   * the de-duplicated call, so a streamed response's continuation lines can't
   * shift it. Undefined when the session made no main-chain API call.
   *
   * It is a baseline, not a measurement: a continuation session (which starts
   * from an inherited compaction summary) or a session opened with a huge
   * paste inflates it, so read it as a floor per project, not per session.
   * Available in aggregate mode.
   */
  firstPromptTokens?: number;
  /** Context compactions, in session order. Available in aggregate mode too. */
  compactions: Compaction[];
  /**
   * How much of the session file this build of the parser understood (lines
   * seen, lines lost to invalid JSON, lines kept only as tolerant "unknown"
   * events). The analyzer cannot derive this on its own — parse errors never
   * reach it — so it is handed in by whoever did the parsing, and is
   * `undefined` when the caller didn't supply it. Available in aggregate mode.
   */
  parseCoverage?: ParseCoverage;
}

export interface AnalyzeOptions {
  /**
   * Build the per-turn timeline (turns + steps + ApiCall objects). Default true.
   * When false, only the aggregate fields are computed — the memory win for the
   * indexer, which never reads `turns` (it uses `promptChars`/`turnDepths`).
   */
  detail?: boolean;
  /**
   * Parse coverage for these events, from the parse layer (`ParseResult.coverage`
   * on the array paths; `streamSessionEvents`' return value on the streaming
   * one, which `analyzeSessionStream` captures for itself). Passed in rather
   * than derived because the analyzer never sees the lines that failed to parse.
   */
  coverage?: ParseCoverage;
  /**
   * Cross-file usage de-dup seam (the indexer). Called once per de-duplicated
   * API call with the call's stable identity (`message.id`, falling back to the
   * composite usage key); return false when another already-indexed file
   * counted this call — a continuation/copied session file repeats prior
   * entries verbatim — and the call's usage, cost, and API-call count are
   * skipped exactly like a streamed continuation line (steps and tool activity
   * still count). Absent (every interactive surface): every call counts, so a
   * single session's own view always shows its full transcript's cost.
   */
  claimUsage?: (key: string) => boolean;
  /**
   * `agentId` → what that subagent's `.meta.json` declared, from
   * `SessionInfo.agentMeta`. Passed in rather than read here so the analyzer
   * stays filesystem-free and streaming; discovery owns the I/O.
   *
   * When a burst's agent is in this map its `subagentType` is exact and the
   * prompt-matching fallback is skipped entirely.
   */
  agentMeta?: Map<string, AgentMeta>;
}

const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Gaps between consecutive events longer than this count as idle, not work. */
export const ACTIVE_GAP_MS = 5 * 60_000;

/** Open quotes / parentheses while scanning shell text; the last one governs. */
type ShellNesting = ("'" | '"' | "`" | "(" | "{")[];

const shellQuoted = (nesting: ShellNesting): boolean => {
  const top = nesting[nesting.length - 1];
  return top === "'" || top === '"';
};

/** Step over one lexical unit at `i`, updating `nesting`; returns the next index. */
function shellStep(s: string, i: number, nesting: ShellNesting): number {
  const top = nesting[nesting.length - 1];
  const c = s[i];
  if (top === "'") {
    if (c === "'") nesting.pop();
    return i + 1;
  }
  if (c === "\\") return i + 2;
  if (c === "$" && (s[i + 1] === "(" || s[i + 1] === "{")) {
    nesting.push(s[i + 1] as "(" | "{");
    return i + 2;
  }
  if (c === "`" || c === '"') {
    if (top === c) nesting.pop();
    else nesting.push(c);
    return i + 1;
  }
  if (top === '"') return i + 1;
  if (c === "'") nesting.push(c);
  else if (c === "(") nesting.push(c);
  else if ((c === ")" && top === "(") || (c === "}" && top === "{")) nesting.pop();
  return i + 1;
}

/** Keywords and transparent wrappers a command can sit behind. */
const SHELL_PREFIX = new RegExp(
  [
    "(?:if|then|elif|else|while|until|do|\\{|\\}|!)(?:\\s+|$)",
    "(?:time|nohup|command|exec|env)\\s+(?=[^\\s\\d-])",
    "nice\\s+(?:-n\\s*-?\\d+\\s+|-\\d+\\s+)?",
    "g?timeout\\s+(?:-[ks]\\s+[^\\s-]\\S*\\s+|-\\S+\\s+)*\\d+(?:\\.\\d+)?[smhd]?\\s+",
    "[\\w-]+\\s*\\(\\)\\s*(?:\\{\\s*|$)", // a function header
  ]
    .map((p) => `^${p}`)
    .join("|"),
);

/** Nothing but keywords so far: a `(` here opens a subshell, not an argument. */
const ONLY_KEYWORDS = /^\s*(?:(?:if|then|elif|else|while|until|do|time|\{|\}|!)\s*)*$/;

/** Segments that are shell syntax, not a command: loop/case headers, closers. */
const SHELL_SYNTAX = /^(?:for|case|select|function|done|fi|esac)(?:\s|$)/;

const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;

/** The command inside one raw segment, or "" when it holds none: assignments,
 * keywords, and wrappers such as `timeout 60` are peeled off the front. */
function shellCommand(segment: string): string {
  let rest = segment.trim();
  for (;;) {
    if (SHELL_SYNTAX.test(rest)) return "";
    const assignment = rest.match(ASSIGNMENT);
    if (assignment) {
      const nesting: ShellNesting = [];
      let i = assignment[0].length;
      while (i < rest.length && (nesting.length > 0 || !/\s/.test(rest[i] as string))) {
        i = shellStep(rest, i, nesting);
      }
      rest = rest.slice(i).trimStart();
      continue;
    }
    const prefix = rest.match(SHELL_PREFIX);
    if (!prefix) return rest;
    rest = rest.slice(prefix[0].length);
  }
}

/** `<<EOF`, `<<-'EOF'`, `<<"EOF"`: a heredoc redirection and its delimiter. */
const HEREDOC = /<<-?\s*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/y;

/** Index just past a heredoc's terminator line, or undefined when it has none. */
function heredocEnd(s: string, from: number, delimiter: string): number | undefined {
  let start = from;
  while (start < s.length) {
    const nl = s.indexOf("\n", start);
    const end = nl === -1 ? s.length : nl;
    if (s.slice(start, end).trim() === delimiter) return Math.min(end + 1, s.length);
    start = end + 1;
  }
  return undefined;
}

/**
 * The one (heuristic) command-line segmentation behind the shell metrics: the
 * individual commands of a Bash call. Splits on `&&`, `||`, `|`, `;`, `&`, and
 * newlines **outside** quotes and substitutions, and drops what is not a
 * command — heredoc bodies, comments, shell keywords, bare assignments. It is a
 * tokenizer, not a shell parser: commands inside `$(…)` are not counted.
 */
function shellSegments(command: string): string[] {
  const segments: string[] = [];
  const nesting: ShellNesting = [];
  let heredocs: string[] = [];
  const unterminated = new Set<string>();
  let subshells = 0;
  let current = "";
  const flush = () => {
    const found = shellCommand(current);
    if (found !== "") segments.push(found);
    current = "";
  };
  let i = 0;
  while (i < command.length) {
    const c = command[i] as string;
    const next = command[i + 1];
    if (!shellQuoted(nesting)) {
      if (c === "\\" && (next === "\n" || next === "\r")) {
        current += " "; // line continuation
        i += next === "\r" ? 3 : 2;
        continue;
      }
      if (c === "#" && (i === 0 || /[\s;&|(]/.test(command[i - 1] as string))) {
        const nl = command.indexOf("\n", i);
        i = nl === -1 ? command.length : nl;
        continue;
      }
      if (command.startsWith("<<<", i)) {
        current += "<<<";
        i += 3;
        continue;
      }
      if (c === "<" && next === "<") {
        HEREDOC.lastIndex = i;
        const m = HEREDOC.exec(command);
        if (m) {
          heredocs.push((m[1] ?? m[2] ?? m[3]) as string);
          current += m[0];
          i += m[0].length;
          continue;
        }
      }
      if (c === "\n") {
        i += 1;
        for (const delimiter of heredocs) {
          if (unterminated.has(delimiter)) continue; // don't rescan the rest again
          const end = heredocEnd(command, i, delimiter);
          if (end === undefined) unterminated.add(delimiter);
          else i = end;
        }
        heredocs = [];
        if (nesting.length === 0) flush();
        else current += " ";
        continue;
      }
    }
    if (nesting.length === 0) {
      // `2>&1`, `&>file` and `>|file` are redirections, not separators.
      const redirect = command[i - 1] === ">" || command[i - 1] === "<" || next === ">";
      if (c === ";" || (c === "|" && command[i - 1] !== ">") || (c === "&" && !redirect)) {
        flush();
        i += 1;
        continue;
      }
      if (c === "(" && ONLY_KEYWORDS.test(current)) {
        current = "";
        subshells += 1;
        i += 1;
        continue;
      }
      if (c === ")") {
        // Closes a subshell, or ends a `case` pattern (which is no command).
        if (subshells > 0) {
          subshells -= 1;
          flush();
        } else current = "";
        i += 1;
        continue;
      }
    }
    const end = shellStep(command, i, nesting);
    current += command.slice(i, end);
    i = end;
  }
  flush();
  return segments;
}

/** The program a command starts with: unquoted basename, lowercased. */
function shellProgram(first: string): string {
  if (/^\d*[<>]/.test(first)) return "";
  const base = (
    first
      .replace(/^["']|["']$/g, "")
      .split("/")
      .pop() ?? ""
  ).toLowerCase();
  return /[\p{L}\p{N}]/u.test(base) ? base : ""; // `[`, `:`, a stray bracket
}

/**
 * The program a shell command line resolves to: leading env assignments are
 * skipped, leading `cd`/`pushd` segments attribute to the command that
 * follows, and paths reduce to their basename (`/usr/bin/git` → `git`).
 */
export function commandFamily(command: string): string | undefined {
  let fallback: string | undefined;
  for (const segment of shellSegments(command)) {
    const base = shellProgram(segment.split(/\s+/, 1)[0] ?? "");
    if (!base) continue;
    if (base === "cd" || base === "pushd") {
      fallback ??= base;
      continue;
    }
    return base;
  }
  return fallback;
}

/** Launchers that run the tool named after them (`npx vitest`, `uv run pytest`,
 * `python -m pytest`). Kept in the head, since they are what was typed. */
const TOOL_RUNNER =
  /^(?:(?:npx|bunx)\s+(?:-\S+\s+)*|(?:npm|pnpm|yarn|bun)\s+(?:exec|dlx|x)\s+(?:-\S+\s+)*|yarn\s+(?=(?:jest|vitest)\b)|(?:uv|poetry|pipenv|pdm|hatch)\s+run\s+(?:-\S+\s+)*|bundle\s+exec\s+|(?:python|py)[\d.]*\s+-m\s+)+/;

/**
 * Normalized head of one shell segment: the basename+lowercased program plus
 * up to two following tokens ("npm run test", "git commit -m"); a launcher
 * prefix (`TOOL_RUNNER`) does not use up that allowance. This is the
 * raw signal stored in the index (schema v6), so command classification —
 * families, test-runner detection — happens at query time in `stats.ts` and
 * can evolve without a reindex. `cd`/`pushd` segments are navigation noise
 * and record nothing. An assignment argument (`export TOKEN=…`) keeps only its
 * name: heads are printed by `stats`, and the value may be a secret.
 */
export function commandHead(segment: string): string | undefined {
  const tokens = segment.trim().split(/\s+/);
  const base = shellProgram(tokens[0] ?? "");
  if (!base || base === "cd" || base === "pushd") return undefined;
  const args = tokens.slice(1, 12).map((t) => t.replace(/^(["']?[A-Za-z_]\w*=).*$/, "$1"));
  const line = [base, ...args].join(" ");
  const runner = TOOL_RUNNER.exec(line)?.[0] ?? "";
  const kept = (runner === "" ? 0 : runner.trim().split(" ").length) + 3;
  return line.split(" ").slice(0, kept).join(" ").slice(0, 60);
}

// Anchored at the start of a command so a runner name appearing in an
// argument (`grep -rn "go test" src/`, `cat jest.config.js`) doesn't match.
const TEST_RUNNER =
  /^(?:(?:bun|npm|pnpm|yarn|deno)\s+(?:run\s+)?test\b|pytest\b|jest\b|vitest\b|go\s+test\b|cargo\s+test\b|mvn\s+test\b|gradlew?\s+test\b|make\s+test\b|rspec\b|phpunit\b|ctest\b)/;

/** Heuristic: does this shell command run a test suite? Judged on each
 * segment's `commandHead`, so the live answer and the query-time one over a
 * stored head (itself a valid input here) cannot disagree. */
export function isTestCommand(command: string): boolean {
  return shellSegments(command).some((segment) => {
    const head = commandHead(segment);
    return head !== undefined && TEST_RUNNER.test(head.replace(TOOL_RUNNER, ""));
  });
}

/** Extract the four priced token categories from a usage block. */
export function usageToTokens(usage?: Usage): TokenCounts {
  if (!usage || typeof usage !== "object") return zeroTokens();
  const cc = typeof usage.cache_creation === "object" ? usage.cache_creation : undefined;
  const c5 = cc?.ephemeral_5m_input_tokens;
  const c1 = cc?.ephemeral_1h_input_tokens;
  let write5m = 0;
  let write1h = 0;
  if (c5 !== undefined || c1 !== undefined) {
    write5m = countOf(c5);
    write1h = countOf(c1);
  } else {
    write5m = countOf(usage.cache_creation_input_tokens);
  }
  return {
    inputTokens: countOf(usage.input_tokens),
    outputTokens: countOf(usage.output_tokens),
    cacheWrite5mTokens: write5m,
    cacheWrite1hTokens: write1h,
    cacheReadTokens: countOf(usage.cache_read_input_tokens),
  };
}

const isAssistant = isUsableAssistant;
const isUser = isUsableUser;

function promptPreview(content: unknown): string {
  if (typeof content === "string") return content;
  const text = contentBlocks(content)
    .map((b) => (b.type === "text" ? textOf((b as { text?: unknown }).text) : ""))
    .join(" ")
    .trim();
  return text;
}

/** Normalize a prompt for the burst↔spawn join: whitespace collapsed, capped
 * (both sides of the match run through this, so a cosmetic reflow can't
 * break the join and MB-scale prompts don't become map keys). */
const spawnKey = (prompt: string): string => prompt.replace(/\s+/g, " ").trim().slice(0, 200);

function stringField(input: unknown, key: string): string | undefined {
  if (typeof input === "object" && input !== null && key in input) {
    const v = (input as Record<string, unknown>)[key];
    return typeof v === "string" ? v : undefined;
  }
  return undefined;
}

/** A tool_use awaiting its (later-arriving) tool_result. */
interface PendingTool {
  toolName: string;
  /** Chain the tool_use ran on ("" = main) — for the per-chain fail streak. */
  chain: string;
  skillName?: string;
  /** Bash command family, if this was a Bash call — for deferred `bashErrors`. */
  bashFamily?: string;
  /** Whether this Bash call looked like a test run — for deferred `testFailures`. */
  isTest?: boolean;
  /** File edits seen on the chain when this test was issued. */
  editsBefore?: number;
  /** `turnCount` when the call was issued — a late result must not seed the
   * next turn's fail streak (works in aggregate mode, unlike `turn`). */
  turnNo: number;
  /** Raw command heads of this Bash call — for deferred `commandHeadErrors`. */
  heads?: string[];
  /** The step to patch when the result arrives — only in detail mode. */
  step?: TurnStep;
  /** The turn whose tool_use issued this call (detail mode) — so a deferred
   * test failure is charged to the turn that ran the test, not whichever turn
   * happens to be open when the result line arrives. */
  turn?: Turn;
}

/** Cursor tracking the previous tool call on a chain, for retry/churn detection. */
interface ToolCursor {
  name: string;
  input: unknown;
  json?: string;
}

/** An `HourUsage` being filled; the extra field is what `finish()` needs to
 * tell the rewritten part of its writes from the rest. */
interface OpenHourUsage extends HourUsage {
  rewriteWriteCost: number;
}

/**
 * Streaming accumulator behind both `analyzeSession` (array) and
 * `analyzeSessionStream`. A single forward pass: tool_uses register in
 * `pending` and are resolved when their `tool_result` arrives later, so error
 * attribution and step results work without a second pass over the events.
 */
class SessionAnalyzer {
  private readonly turns: Turn[] = [];
  private readonly gitBranches = new Set<string>();
  private readonly versions = new Set<string>();
  private readonly models: Record<string, ModelUsage> = emptyRecord();
  private readonly pricingGaps = new Map<string, PricingGap>();
  private readonly tools: Record<string, number> = emptyRecord();
  private readonly toolErrors: Record<string, number> = emptyRecord();
  private readonly skills: Record<string, number> = emptyRecord();
  private readonly skillErrors: Record<string, number> = emptyRecord();
  private readonly slashCommands: Record<string, number> = emptyRecord();
  private readonly skillTurnCosts: Record<string, SkillTurnCost> = emptyRecord();
  private readonly subagents = new Set<string>();
  private readonly filesTouched = new Set<string>();
  private readonly stopReasons: Record<string, number> = emptyRecord();
  private readonly permissionModes: Record<string, number> = emptyRecord();
  private readonly bashCommands: Record<string, number> = emptyRecord();
  private readonly bashErrors: Record<string, number> = emptyRecord();
  private readonly commandHeads: Record<string, number> = emptyRecord();
  private readonly commandHeadErrors: Record<string, number> = emptyRecord();
  private readonly retriesByTool: Record<string, number> = emptyRecord();
  private readonly turnDepths: number[] = [];
  private readonly compactions: Compaction[] = [];
  private readonly usageHours = new Map<string, OpenHourUsage>();
  /** Latest event with a usable timestamp, in stream order. */
  private lastMs: number | undefined;
  private readonly cacheTracker = new CacheRewriteTracker();
  private readonly cacheWaste: CacheWaste = {
    rewrites: 0,
    rewriteTokens: 0,
    rewriteCost: 0,
    idleRewrites: 0,
    idleRewriteTokens: 0,
    idleRewriteCost: 0,
    switchRewrites: 0,
    switchRewriteTokens: 0,
    switchRewriteCost: 0,
    unreadCost: 0,
  };
  /** The open run of rewrites that no expired cache explains, per chain. */
  private readonly rewriteRuns = new Map<string, CacheRewriteRun>();
  // A compact_boundary is immediately followed by its isCompactSummary prompt;
  // pairing them (per chain kind, since subagents compact too) keeps one
  // compaction from being recorded twice. Cleared on the next assistant line,
  // so a summary-only file (older versions) still records. Holds the pending
  // boundary's sidechain-ness; undefined = no boundary pending.
  private pendingBoundarySidechain: boolean | undefined;
  private title?: string;
  private customTitle?: string;
  private promptTitle?: string;
  private sessionId?: string;
  private projectPath?: string;
  private startTime?: string;
  private endTime?: string;
  private webSearches = 0;
  private webFetches = 0;
  private toolCallCount = 0;
  private apiCallCount = 0;
  // API calls *seen* in this file, including cross-file duplicates the claim
  // callback refused. Structural checks (is a compact boundary inherited?)
  // read this, never `apiCallCount`: whether another file claimed a call must
  // not change what this file's transcript says happened.
  private seenApiCalls = 0;
  private turnCount = 0;
  private testRuns = 0;
  private testFailures = 0;
  private retries = 0;
  private testRetries = 0;
  private sidechainApiCalls = 0;
  private sidechainCost = 0;
  private promptChars = 0;
  // Correction/interruption turns (see the SessionAnalysis field docs). The
  // flag marks the OPEN turn as interrupted and is folded into the counter at
  // the turn boundary, so a turn with several markers counts once.
  private interruptionTurns = 0;
  private correctionTurns = 0;
  private currentTurnInterrupted = false;
  // Prompt-side tokens of the first main-chain call (see `firstPromptTokens`);
  // `undefined` until one that reported tokens is seen.
  private firstPromptTokens: number | undefined;
  private totalTokens = zeroTokens();
  private totalCost = zeroCost();
  private current?: Turn;

  // Turn depth: main-chain calls in the open turn, finalized to `turnDepths` at
  // each turn boundary (so it works even in aggregate mode, where `turns` is
  // never built).
  private hasTurn = false;
  private currentDepth = 0;

  // Turn-scoped skill attribution, tracked the same way (no materialized turn
  // needed): the open turn's total cost — every call in it, sidechain bursts
  // included — and the distinct skills it invoked, folded into
  // `skillTurnCosts` at each turn boundary.
  private currentTurnCost = 0;
  private readonly currentTurnSkills = new Set<string>();

  // Test-fail streaks (edit→test→fail loops): one running streak per chain,
  // bumped when a test invocation's result errors, zeroed when one passes —
  // non-test calls in between leave it alone (the loop's edits sit between the
  // failures). Reset at each new turn, like the retry cursors below.
  private testFailStreak = 0;
  private testStreakEdits = 0;
  /** `editsFrom`: file edits seen on the chain when the streak's first run started. */
  private readonly testStreakByChain = new Map<string, { runs: number; editsFrom: number }>();
  private readonly editsByChain = new Map<string, number>();

  // Redundant reads: per chain+file read counts (never reset — re-reading
  // across turns is the cost pattern), plus session-wide per-file totals to
  // order `rereadFiles` by. Bounded by the number of distinct files read.
  private readonly readsByChainFile = new Map<string, number>();
  private readonly readsByFile = new Map<string, number>();
  private readonly rereadFiles = new Set<string>();
  private redundantReads = 0;

  // Sidechain bursts: per-chain spend accumulators, plus the two sides of the
  // best-effort name match — main-chain Task/Agent spawns (their prompt +
  // subagent_type, consumed in order at finish()) and each chain's root user
  // prompt (a Task subagent's first sidechain event repeats the spawn prompt
  // verbatim). Keys are normalized (whitespace-collapsed, capped) so cosmetic
  // reformatting can't break the join.
  private readonly burstByChain = new Map<string, SidechainBurst>();
  private readonly taskSpawns: { prompt: string; type: string }[] = [];
  private readonly chainRootPrompt = new Map<string, string>();

  // One retry cursor per chain, reset at each new turn: a user-requested
  // re-run or an interleaved call from a *different* subagent must not read
  // as churn, while a subagent repeating its own call must. Inputs are
  // serialized lazily (only when tool names match) — Write/Edit inputs can be
  // MB-scale.
  private readonly prevToolByChain = new Map<string, ToolCursor>();
  // Chain identity: "" is the main chain; a sidechain event belongs to its
  // parent's chain, or roots a new one when its parent is main-chain/unknown
  // (the spawn point). Events are appended parent-before-child, so the single
  // forward pass resolves every chain; only sidechain uuids are stored.
  private readonly chainOfUuid = new Map<string, string>();

  // Every parsed event timestamp (ms); sorted once at the end for active time,
  // so interleaved out-of-order sidechain lines can't skew the sum.
  private readonly eventMs: number[] = [];

  // Streamed responses log one `assistant` line per content block, each
  // repeating the same message id and full usage. `seenUsage` de-dups so usage
  // is counted once — it holds both the composite `mid:requestId` key and the
  // bare message id, so a replay of the same response under a new requestId
  // (sidechain logs do this to parent messages) still reads as a repeat;
  // `callsByKey` (detail only) merges continuation steps into
  // the originating ApiCall; `stoppedKeys` records which calls already had a
  // stop_reason counted (it can arrive on any line of the call).
  private readonly seenUsage = new Set<string>();
  private readonly callsByKey = new Map<string, ApiCall>();
  /** First non-empty requestId seen per message id, to spot replayed lines. */
  private readonly requestIdByMid = new Map<string, string>();
  private readonly stoppedKeys = new Set<string>();
  private readonly pending = new Map<string, PendingTool>();

  // Handed in from the parse layer (the analyzer never sees unparseable lines).
  private parseCoverage: ParseCoverage | undefined;

  constructor(
    private readonly pricing: PricingTable,
    private readonly detail: boolean,
    private readonly claimUsage?: (key: string) => boolean,
    private readonly agentMeta?: Map<string, AgentMeta>,
  ) {}

  /** Record the parse coverage of the events this analyzer is being fed. */
  setParseCoverage(coverage: ParseCoverage | undefined): void {
    this.parseCoverage = coverage;
  }

  private touchTime(ts?: string): void {
    if (!ts || typeof ts !== "string") return;
    // An unparseable timestamp would poison start/end (and durationMs = NaN).
    const ms = Date.parse(ts);
    // So would one outside any plausible date.
    if (!isPlausibleMs(ms)) return;
    if (!this.startTime || ts < this.startTime) this.startTime = ts;
    if (!this.endTime || ts > this.endTime) this.endTime = ts;
    if (this.detail && this.current) {
      if (!this.current.startTime || ts < this.current.startTime) this.current.startTime = ts;
      if (!this.current.endTime || ts > this.current.endTime) this.current.endTime = ts;
    }
    this.eventMs.push(ms);
    this.lastMs = ms;
  }

  /**
   * Resolve (and register) an event's chain id ("" = main chain).
   *
   * `agentId` wins when present: the per-session `subagents/` layout stamps it
   * on every event of a subagent transcript, which is exact identity and needs
   * no `parentUuid` walk. It also gives a nested spawn its *own* burst rather
   * than folding it into its spawner's — the layout writes it as its own file,
   * and `spawnDepth` records where it sits. The `parentUuid` walk below remains
   * for the older inline layout, where folding is the only correct answer.
   */
  private chainOf(e: {
    uuid?: string;
    parentUuid?: string | null;
    isSidechain?: boolean;
    agentId?: string;
  }): string {
    if (e.isSidechain !== true) return "";
    if (e.agentId) {
      const chain = `agent:${e.agentId}`;
      if (e.uuid) this.chainOfUuid.set(e.uuid, chain);
      return chain;
    }
    const parentChain = e.parentUuid ? this.chainOfUuid.get(e.parentUuid) : undefined;
    const chain = parentChain || e.uuid || "sidechain";
    if (e.uuid) this.chainOfUuid.set(e.uuid, chain);
    return chain;
  }

  /** The `agentId` a chain id encodes, for chains keyed by one. */
  private static agentIdOfChain(chain: string): string | undefined {
    return chain.startsWith("agent:") ? chain.slice("agent:".length) : undefined;
  }

  private usageKey(e: AssistantEvent): string | undefined {
    const mid = nameOf(e.message.id);
    const requestId = nameOf(e.requestId);
    if (mid && requestId) return `${mid}:${requestId}`;
    return mid ?? requestId;
  }

  /** Count a call's stop_reason once — on whichever line first carries one.
   * Callers key by message id when they have one, so a replayed line under a
   * new requestId can't count the same response's stop reason twice. */
  private countStopReason(reason: string, key: string | undefined): void {
    if (key !== undefined) {
      if (this.stoppedKeys.has(key)) return;
      this.stoppedKeys.add(key);
    }
    this.stopReasons[reason] = (this.stopReasons[reason] ?? 0) + 1;
  }

  /**
   * Finalize the open turn: record its depth, fold its interruption flag, and
   * charge its full cost to every skill invoked in it, then reset the per-turn
   * state. Called at both turn boundaries — the next real prompt, and
   * `finish()` — from one place, so the two can never drift apart. With no turn
   * open (`hasTurn` false, i.e. before the first real prompt) nothing is
   * recorded: those events belong to no turn, never to the turn that follows,
   * so their cost is dropped rather than folded forward.
   */
  private closeOpenTurn(): void {
    if (this.hasTurn) {
      this.turnDepths.push(this.currentDepth);
      if (this.currentTurnInterrupted) this.interruptionTurns += 1;
      for (const name of this.currentTurnSkills) {
        const acc = this.skillTurnCosts[name] ?? { turns: 0, cost: 0 };
        acc.turns += 1;
        acc.cost += this.currentTurnCost;
        this.skillTurnCosts[name] = acc;
      }
    }
    this.currentTurnInterrupted = false;
    this.currentTurnSkills.clear();
    this.currentTurnCost = 0;
  }

  /** Attach a tool_result to its pending tool_use: count errors, patch the step. */
  private resolveResult(id: string, isError: boolean, rawContent: unknown): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (isError) {
      this.toolErrors[p.toolName] = (this.toolErrors[p.toolName] ?? 0) + 1;
      if (p.skillName) this.skillErrors[p.skillName] = (this.skillErrors[p.skillName] ?? 0) + 1;
      if (p.bashFamily) this.bashErrors[p.bashFamily] = (this.bashErrors[p.bashFamily] ?? 0) + 1;
      if (p.isTest) {
        this.testFailures += 1;
        // Charged to the issuing turn (recorded at tool_use time), because a
        // result can land after the next prompt already opened a new turn.
        if (p.turn) p.turn.testFailures += 1;
      }
      for (const head of p.heads ?? []) {
        this.commandHeadErrors[head] = (this.commandHeadErrors[head] ?? 0) + 1;
      }
    }
    // Test-fail streak: a failing test run extends its chain's streak, a
    // passing one breaks it; non-test results never touch it.
    if (p.isTest && p.turnNo === this.turnCount) {
      if (isError) {
        const editsNow = p.editsBefore ?? 0;
        const streak = this.testStreakByChain.get(p.chain) ?? { runs: 0, editsFrom: editsNow };
        streak.runs += 1;
        this.testStreakByChain.set(p.chain, streak);
        const edits = Math.max(0, editsNow - streak.editsFrom);
        if (streak.runs > this.testFailStreak) {
          this.testFailStreak = streak.runs;
          this.testStreakEdits = edits;
        } else if (streak.runs === this.testFailStreak) {
          this.testStreakEdits = Math.max(this.testStreakEdits, edits);
        }
      } else {
        this.testStreakByChain.delete(p.chain);
      }
    }
    if (this.detail && p.step) {
      const text = resultToText(rawContent);
      const capped = capDetail(text);
      p.step.status = isError ? "error" : "ok";
      p.step.resultHint = makeResultHint(isError, text);
      p.step.detail = {
        input: p.step.detail?.input,
        result: capped.text,
        truncated: (p.step.detail?.truncated ?? false) || capped.truncated,
      };
    }
  }

  push(event: SessionEvent): void {
    // `unknown`: a drifted line is kept with whatever types it had.
    const meta = event as {
      sessionId?: unknown;
      cwd?: unknown;
      gitBranch?: unknown;
      version?: unknown;
      type?: string;
      aiTitle?: unknown;
      customTitle?: unknown;
    };
    // Resolve (and register) every event's chain — sidechains thread through
    // user tool_result events too, not just assistant lines.
    const chain = this.chainOf(
      event as { uuid?: string; parentUuid?: string | null; isSidechain?: boolean },
    );
    this.sessionId ||= nameOf(meta.sessionId);
    this.projectPath ||= nameOf(meta.cwd);
    const branch = nameOf(meta.gitBranch);
    if (branch) this.gitBranches.add(branch);
    const version = nameOf(meta.version);
    if (version) this.versions.add(version);
    if (meta.type === "ai-title") this.title = nameOf(meta.aiTitle) || this.title;
    if (meta.type === "custom-title") {
      this.customTitle = nameOf(meta.customTitle) || this.customTitle;
    }

    if (meta.type === "system") {
      const sys = event as {
        subtype?: string;
        timestamp?: string;
        uuid?: string;
        compactMetadata?: { trigger?: string; preTokens?: number };
      };
      const preTokens = sys.compactMetadata?.preTokens;
      // Clearing old tool results leaves its own marker; the context is replaced
      // just the same, but it is not a compaction the user would recognize.
      if (sys.subtype === "microcompact_boundary") this.cacheTracker.reset(chain);
      if (sys.subtype === "compact_boundary") {
        this.cacheTracker.reset(chain);
        const side = (event as { isSidechain?: boolean }).isSidechain === true;
        this.compactions.push({
          timestamp: sys.timestamp,
          uuid: sys.uuid,
          trigger: sys.compactMetadata?.trigger,
          preTokens: typeof preTokens === "number" ? countOf(preTokens) : undefined,
          ...(side ? { isSidechain: true } : {}),
          ...(this.seenApiCalls === 0 ? { inherited: true } : {}),
        });
        this.pendingBoundarySidechain = side;
      }
    }

    const { uuid, parentUuid, isCompactSummary } = event as {
      uuid?: string;
      parentUuid?: string | null;
      isCompactSummary?: unknown;
    };
    if (isCompactSummary === true) this.cacheTracker.reset(chain);
    // Assistant lines are placed once their call is known (`pushAssistant`).
    if (!isAssistant(event)) this.cacheTracker.follow(chain, uuid, parentUuid);

    if (isUser(event)) {
      if (event.isCompactSummary === true) {
        // Only record when no boundary event announced this compaction —
        // older Claude Code versions write just the summary prompt.
        const side = event.isSidechain === true;
        if (this.pendingBoundarySidechain === side) this.pendingBoundarySidechain = undefined;
        else
          this.compactions.push({
            timestamp: event.timestamp,
            uuid: event.uuid,
            ...(side ? { isSidechain: true } : {}),
            ...(this.seenApiCalls === 0 ? { inherited: true } : {}),
          });
      }
      // Resolve any tool_result blocks first (a user event may carry them
      // whether or not it is also a genuine prompt).
      const content = event.message.content;
      // A Task subagent's first sidechain event repeats the spawn prompt
      // verbatim; `chain === event.uuid` means this event just rooted its
      // chain (see chainOf), so record that prompt for burst naming.
      // Detail mode only, like the burst accumulators it feeds.
      if (this.detail && event.isSidechain === true && event.uuid && chain === event.uuid) {
        this.chainRootPrompt.set(chain, spawnKey(promptPreview(content)));
      }
      for (const block of contentBlocks(content)) {
        const b = block as ContentBlock & {
          tool_use_id?: string;
          is_error?: boolean;
          content?: unknown;
        };
        if (b.type === "tool_result" && b.tool_use_id) {
          this.resolveResult(b.tool_use_id, b.is_error === true, b.content);
        }
      }
      if (isRealPrompt(event)) {
        this.promptTitle ??= promptTitle(event);
        const command = slashCommandName(event);
        if (command) this.slashCommands[command] = (this.slashCommands[command] ?? 0) + 1;
        const prompt = promptPreview(content);
        this.promptChars += prompt.length;
        // A real prompt that opens with a correction marker: the previous
        // turn's work is being redone. English-only keyword heuristic (see
        // `isCorrectionPrompt`) — undercounting is by design.
        const correction = isCorrectionPrompt(prompt);
        if (correction) this.correctionTurns += 1;
        // Finalize the previous turn before opening this one.
        this.closeOpenTurn();
        this.hasTurn = true;
        this.currentDepth = 0;
        this.turnCount += 1;
        const mode = event.permissionMode ?? "default";
        this.permissionModes[mode] = (this.permissionModes[mode] ?? 0) + 1;
        // A new turn is a fresh start: repeating the previous turn's last call
        // (e.g. the user asked to run it again) is not churn, and a failing
        // streak the user stepped into does not span the intervention.
        this.prevToolByChain.clear();
        this.testStreakByChain.clear();
        if (this.detail) {
          this.current = {
            index: this.turns.length,
            prompt,
            promptId: event.promptId,
            permissionMode: event.permissionMode,
            models: [],
            apiCalls: [],
            mainApiCalls: 0,
            tokens: zeroTokens(),
            cost: zeroCost(),
            toolCounts: emptyRecord(),
            retries: 0,
            testRetries: 0,
            testFailures: 0,
            redundantReads: 0,
          };
          if (correction) this.current.correction = true;
          this.turns.push(this.current);
        }
      }
      // Interruption markers are literal machine-written user messages. Main
      // chain only — a subagent's interruption belongs to its burst. The
      // marker message is itself a real prompt (turn segmentation unchanged),
      // so it usually marks the short turn it just opened above; one seen
      // before any real prompt belongs to no turn and is dropped.
      if (event.isSidechain !== true && this.hasTurn && isInterruptionEvent(event)) {
        this.currentTurnInterrupted = true;
        if (this.current) this.current.interrupted = true;
      }
      this.touchTime(event.timestamp);
      return;
    }

    if (isAssistant(event)) {
      this.pushAssistant(event, chain);
      return;
    }

    this.touchTime((event as { timestamp?: string }).timestamp);
  }

  private pushAssistant(event: AssistantEvent, chain: string): void {
    // The boundary→summary pair is adjacent on its own chain; an assistant
    // line on that chain kind closes it. An interleaved line from the *other*
    // kind (e.g. a subagent streaming while the main chain compacts) must not
    // clear it, or the still-coming summary would record a second compaction.
    if (this.pendingBoundarySidechain === (event.isSidechain === true)) {
      this.pendingBoundarySidechain = undefined;
    }
    this.touchTime(event.timestamp);
    const key = this.usageKey(event);
    const mid = nameOf(event.message.id);
    this.cacheTracker.follow(chain, event.uuid, event.parentUuid, mid ?? key);
    // A repeat of the composite key is a streamed continuation line; a repeat
    // of the message id alone is the same API call re-logged under a different
    // requestId (sidechain logs replay parent messages that way) — message ids
    // are unique per API response, so either repeat means "already counted".
    const isContinuation =
      (key !== undefined && this.seenUsage.has(key)) ||
      (mid !== undefined && this.seenUsage.has(mid));

    // Every content block appears on exactly one line, so tool counting +
    // pending registration run for every assistant line (including
    // continuations); only usage counting is gated on the first line.
    const steps: TurnStep[] = [];
    // A line replaying an already-seen message id under a *different*,
    // non-empty requestId is a re-log of the same response (sidechain logs
    // replay parent messages) — its tool blocks were already counted. Streamed
    // continuations (same/absent requestId) still count their own blocks.
    let isReplay = false;
    if (typeof mid === "string" && event.requestId) {
      const first = this.requestIdByMid.get(mid);
      if (first === undefined) this.requestIdByMid.set(mid, event.requestId);
      else if (first !== event.requestId) isReplay = true;
    }
    const blocks = isReplay ? [] : contentBlocks(event.message.content);
    for (const block of blocks) {
      const b = block as { type: string; text?: unknown; thinking?: unknown };
      if (b.type === "text") {
        if (!this.detail) continue;
        const text = textOf(b.text);
        if (text.trim() === "") continue;
        const capped = capDetail(text);
        steps.push({
          kind: "note",
          label: "Assistant",
          summary: truncate(text, 200),
          detail: { result: capped.text, truncated: capped.truncated },
        });
        continue;
      }
      if (b.type === "thinking") {
        if (!this.detail) continue;
        const think = textOf(b.thinking);
        const capped = capDetail(think);
        steps.push({
          kind: "thinking",
          label: "thinking",
          summary: think.trim() === "" ? "(hidden)" : truncate(think, 160),
          detail: { result: capped.text, truncated: capped.truncated },
        });
        continue;
      }
      if (b.type !== "tool_use") continue;

      const tu = block as ToolUseBlock;
      if (typeof tu.name !== "string") continue; // drifted: nothing to count it as
      this.toolCallCount += 1;
      this.tools[tu.name] = (this.tools[tu.name] ?? 0) + 1;
      if (this.detail && this.current) {
        this.current.toolCounts[tu.name] = (this.current.toolCounts[tu.name] ?? 0) + 1;
      }

      // Churn: a tool call identical to the immediately preceding one on the
      // same chain (same tool, same input) is a retry — the loop re-did work.
      const prevTool = this.prevToolByChain.get(chain);
      const cursor: ToolCursor = { name: tu.name, input: tu.input };
      if (prevTool && prevTool.name === tu.name) {
        prevTool.json ??= JSON.stringify(prevTool.input ?? null);
        cursor.json = JSON.stringify(tu.input ?? null);
        if (cursor.json === prevTool.json) {
          this.retries += 1;
          this.retriesByTool[tu.name] = (this.retriesByTool[tu.name] ?? 0) + 1;
          if (this.current) this.current.retries += 1;
          const cmd = tu.name === "Bash" ? stringField(tu.input, "command") : undefined;
          if (cmd && isTestCommand(cmd)) {
            this.testRetries += 1;
            if (this.current) this.current.testRetries += 1;
          }
        }
      }
      this.prevToolByChain.set(chain, cursor);

      let skillName: string | undefined;
      if (tu.name === "Skill") {
        skillName = stringField(tu.input, "skill") ?? stringField(tu.input, "command");
        if (skillName) {
          this.skills[skillName] = (this.skills[skillName] ?? 0) + 1;
          // Attribution is per turn, so repeat invocations in one turn collapse.
          this.currentTurnSkills.add(skillName);
        }
      } else if (tu.name === "Task" || tu.name === "Agent") {
        const t = stringField(tu.input, "subagent_type");
        if (t) {
          this.subagents.add(t);
          // Main-chain spawns only: a nested Task inside a subagent spawns
          // onto its parent's chain (see chainOf), so it never roots a burst
          // and must not consume a name in the finish() join. Detail mode
          // only, like the burst accumulators the join runs over.
          const spawnPrompt = this.detail ? stringField(tu.input, "prompt") : undefined;
          if (event.isSidechain !== true && spawnPrompt) {
            this.taskSpawns.push({ prompt: spawnKey(spawnPrompt), type: t });
          }
        }
      }
      if (FILE_TOOLS.has(tu.name)) {
        // NotebookEdit names its target differently from the other edit tools.
        const fp = stringField(tu.input, "file_path") ?? stringField(tu.input, "notebook_path");
        if (fp) this.filesTouched.add(fp);
        this.editsByChain.set(chain, (this.editsByChain.get(chain) ?? 0) + 1);
        if (chain !== "") this.editsByChain.set("", (this.editsByChain.get("") ?? 0) + 1);
      }

      // Redundant reads: keyed by chain + file_path only, so a re-read with a
      // different offset/limit still counts (usually re-pagination of the same
      // content — a deliberate simplification). The third read of a file on
      // one chain is the first redundant one.
      if (tu.name === "Read") {
        const fp = stringField(tu.input, "file_path");
        if (fp) {
          const key = `${chain}\u0000${fp}`;
          const reads = (this.readsByChainFile.get(key) ?? 0) + 1;
          this.readsByChainFile.set(key, reads);
          this.readsByFile.set(fp, (this.readsByFile.get(fp) ?? 0) + 1);
          if (reads >= 3) {
            this.redundantReads += 1;
            this.rereadFiles.add(fp);
            if (this.current) this.current.redundantReads += 1;
          }
        }
      }

      // Bash command families + test runs + raw command heads (counted now;
      // error/failure attribution deferred to the tool_result via `pending`).
      let bashFamily: string | undefined;
      let isTest = false;
      let heads: string[] | undefined = [];
      if (tu.name === "Bash") {
        const cmd = stringField(tu.input, "command");
        if (cmd) {
          bashFamily = commandFamily(cmd);
          if (bashFamily) this.bashCommands[bashFamily] = (this.bashCommands[bashFamily] ?? 0) + 1;
          if (isTestCommand(cmd)) {
            isTest = true;
            this.testRuns += 1;
          }
          for (const segment of shellSegments(cmd)) {
            const head = commandHead(segment);
            if (!head) continue;
            this.commandHeads[head] = (this.commandHeads[head] ?? 0) + 1;
            heads.push(head);
          }
        }
      }

      if (heads.length === 0) heads = undefined;

      let step: TurnStep | undefined;
      if (this.detail) {
        const { kind, label, summary } = summarizeToolUse(tu.name, tu.input);
        const inputCapped = capDetail(JSON.stringify(tu.input ?? null, null, 2));
        step = {
          kind,
          tool: tu.name,
          label,
          summary,
          toolUseId: tu.id,
          detail: { input: inputCapped.text, truncated: inputCapped.truncated },
        };
        steps.push(step);
      }
      this.pending.set(tu.id, {
        toolName: tu.name,
        chain,
        skillName,
        bashFamily,
        isTest,
        ...(isTest ? { editsBefore: this.editsByChain.get(chain) ?? 0 } : {}),
        turnNo: this.turnCount,
        heads,
        step,
        turn: this.current,
      });
    }

    // A continuation line of an already-counted API call: keep its steps on the
    // originating ApiCall, but never re-count its usage or re-price it. Its
    // stop_reason may still be the one that closed the response.
    if (isContinuation) {
      if (this.detail && key !== undefined) {
        const call = this.callsByKey.get(key);
        if (call) {
          call.steps.push(...steps);
          const reason = event.message.stop_reason;
          if (reason && !call.stopReason) call.stopReason = reason;
        }
      }
      const reason = event.message.stop_reason;
      if (reason) this.countStopReason(reason, mid ?? key);
      return;
    }
    if (key !== undefined) this.seenUsage.add(key);
    if (mid !== undefined) this.seenUsage.add(mid);

    this.seenApiCalls += 1;
    // Turn depth counts every main-chain call in the open turn, including one
    // whose usage a cross-file claim refuses (it still happened in this turn).
    if (event.isSidechain !== true && this.hasTurn) this.currentDepth += 1;

    const usage = event.message.usage;
    const tokens = usageToTokens(usage);
    // Context-tax baseline: the first main-chain call's prompt side. Read before
    // the claim check, because a claim another file holds must not move the
    // baseline to a mid-session call; and never from an error stub, whose 0
    // tokens measure nothing.
    if (
      event.isSidechain !== true &&
      this.firstPromptTokens === undefined &&
      !isEmptyCall(tokens)
    ) {
      this.firstPromptTokens = promptTokens(tokens);
    }

    const model = nameOf(event.message.model);
    const fast = usage?.speed === "fast";
    // Followed before the claim check: a call another file counts still left its
    // prefix in the cache for the calls this file counts.
    const at = event.timestamp ? Date.parse(event.timestamp) : Number.NaN;
    const rewrite = this.cacheTracker.observe(
      chain,
      `${model}|${fast}`,
      tokens,
      isPlausibleMs(at) ? at : undefined,
      event.uuid,
      mid ?? key,
    );

    // Cross-file de-dup: when the indexer's claim callback refuses this call's
    // identity (another indexed file already counted it — continuation files
    // copy their parent's entries verbatim), skip its usage and cost exactly
    // like a continuation line. The keys were added above, so the call's later
    // streamed lines take the continuation path without re-asking.
    if (this.claimUsage) {
      const claimKey = mid ?? key;
      if (claimKey !== undefined && !this.claimUsage(claimKey)) {
        const reason = event.message.stop_reason;
        if (reason) this.countStopReason(reason, mid ?? key);
        return;
      }
    }

    // First (or only) line of this API call: count and price its usage once.
    const stu =
      usage && typeof usage.server_tool_use === "object" ? usage.server_tool_use : undefined;
    this.webSearches += countOf(stu?.web_search_requests);
    this.webFetches += countOf(stu?.web_fetch_requests);

    // Priced per call, on the de-duplicated line: the long-prompt tier and fast
    // mode are both properties of one request, never of an aggregate.
    const { cost, quality, resolved, rates } = priceCall(this.pricing, model, tokens, fast);
    if (quality !== "exact") this.addPricingGap(model ?? "(unknown)", quality, fast, cost, tokens);

    const stopReason = event.message.stop_reason ?? undefined;
    if (stopReason) this.countStopReason(stopReason, mid ?? key);

    this.apiCallCount += 1;
    const isSidechain = event.isSidechain === true;
    if (isSidechain) {
      this.sidechainApiCalls += 1;
      this.sidechainCost += cost.total;
      // Burst accounting: one accumulator per chain, on the de-duplicated
      // call (continuation lines returned above, so usage counts once here
      // exactly like the session totals). Detail mode only: the indexer's
      // aggregate path never reads bursts, so it must not pay for the
      // per-chain maps or the finish() join.
      if (this.detail) {
        let burst = this.burstByChain.get(chain);
        if (!burst) {
          burst = { apiCalls: 0, cost: 0, tokens: zeroTokens() };
          const turnIndex = this.current?.index;
          if (turnIndex !== undefined) burst.turnIndex = turnIndex;
          this.burstByChain.set(chain, burst);
        }
        burst.apiCalls += 1;
        burst.cost += cost.total;
        burst.tokens = addTokens(burst.tokens, tokens);
        const ts = event.timestamp;
        if (ts) {
          if (!burst.startTime || ts < burst.startTime) burst.startTime = ts;
          if (!burst.endTime || ts > burst.endTime) burst.endTime = ts;
        }
      }
    }
    this.totalTokens = addTokens(this.totalTokens, tokens);
    this.totalCost = addCost(this.totalCost, cost);
    const hour = this.usageHour(model ?? "");
    hour.apiCalls += 1;
    hour.tokens = addTokens(hour.tokens, tokens);
    hour.cost = addCost(hour.cost, cost);
    hour.maxPrompt = Math.max(hour.maxPrompt, promptTokens(tokens));
    if (isSidechain) {
      hour.sidechainApiCalls += 1;
      hour.sidechainCost += cost.total;
    }
    let cacheRewrite: CacheRewrite | undefined;
    if (rewrite) {
      const { written, premium } = rewriteCost(rewrite.tokens, tokens, cost.cacheWrite, rates);
      cacheRewrite = { ...rewrite, cost: premium };
      hour.cacheWaste += premium;
      hour.rewriteWriteCost += written;
    }
    this.addRewrite(chain, cacheRewrite, cost.cacheWrite);
    // Every call in the open turn — main chain and the subagents it spawned —
    // counts toward the skills that turn invoked.
    this.currentTurnCost += cost.total;
    if (model) {
      let mu = this.models[model];
      if (!mu) {
        mu = { apiCalls: 0, tokens: zeroTokens(), cost: zeroCost() };
        const limit = resolved?.pricing.maxInputTokens;
        if (limit) mu.contextLimit = limit;
        this.models[model] = mu;
      }
      mu.apiCalls += 1;
      mu.tokens = addTokens(mu.tokens, tokens);
      mu.cost = addCost(mu.cost, cost);
    }

    if (this.detail) {
      const apiCall: ApiCall = {
        uuid: event.uuid,
        model,
        timestamp: event.timestamp,
        isSidechain,
        stopReason,
        tokens,
        cost,
        ...(cacheRewrite ? { cacheRewrite } : {}),
        steps,
      };
      if (key !== undefined) this.callsByKey.set(key, apiCall);
      if (this.current) {
        this.current.apiCalls.push(apiCall);
        if (!isSidechain) this.current.mainApiCalls += 1;
        this.current.tokens = addTokens(this.current.tokens, tokens);
        this.current.cost = addCost(this.current.cost, cost);
        if (model && !this.current.models.includes(model)) this.current.models.push(model);
      }
    }
  }

  /** The open bucket for a call of `model` made now. */
  private usageHour(model: string): OpenHourUsage {
    const ms = this.lastMs;
    const day = ms === undefined ? null : localDayOfMs(ms);
    const hour = ms === undefined ? 0 : new Date(ms).getHours();
    const key = `${day}|${hour}|${model}`;
    let usage = this.usageHours.get(key);
    if (!usage) {
      usage = {
        day,
        hour,
        model,
        apiCalls: 0,
        tokens: zeroTokens(),
        cost: zeroCost(),
        sidechainApiCalls: 0,
        sidechainCost: 0,
        cacheWaste: 0,
        maxPrompt: 0,
        rewriteWriteCost: 0,
      };
      this.usageHours.set(key, usage);
    }
    return usage;
  }

  /** Fold one call into the session's cache waste and its chain's open run. */
  private addRewrite(chain: string, rewrite: CacheRewrite | undefined, writeCost: number): void {
    if (!rewrite || rewrite.idle || rewrite.switched) this.rewriteRuns.delete(chain);
    if (!rewrite) return;
    const w = this.cacheWaste;
    w.rewrites += 1;
    w.rewriteTokens += rewrite.tokens;
    w.rewriteCost += rewrite.cost;
    if (rewrite.idle) {
      w.idleRewrites += 1;
      w.idleRewriteTokens += rewrite.tokens;
      w.idleRewriteCost += rewrite.cost;
      return;
    }
    if (rewrite.switched) {
      w.switchRewrites += 1;
      w.switchRewriteTokens += rewrite.tokens;
      w.switchRewriteCost += rewrite.cost;
      return;
    }
    let run = this.rewriteRuns.get(chain);
    if (!run) {
      run = { calls: 0, tokens: 0, cost: 0, writeCost: 0 };
      if (this.hasTurn) run.turnIndex = this.turnCount - 1;
      this.rewriteRuns.set(chain, run);
    }
    run.calls += 1;
    run.tokens += rewrite.tokens;
    run.cost += rewrite.cost;
    run.writeCost += writeCost;
    // Tokens too, so an unpriced model still has a worst run.
    const worst = w.worstRun;
    if (!worst || run.cost > worst.cost || (run.cost === worst.cost && run.tokens > worst.tokens)) {
      w.worstRun = run;
    }
  }

  /**
   * Close the hour buckets: calls made before any dated event move to the
   * session's first dated hour, and the writes nothing read back are spread over
   * the buckets by what each wrote. Rewritten tokens are left out of that second
   * part, so no token is charged as both.
   */
  private finishUsage(): HourUsage[] {
    const first = this.eventMs[0];
    const undated = [...this.usageHours.entries()].filter(([, u]) => u.day === null);
    if (first !== undefined && undated.length > 0) {
      for (const [key] of undated) this.usageHours.delete(key);
      this.lastMs = first;
      for (const [, u] of undated) {
        const into = this.usageHour(u.model);
        into.apiCalls += u.apiCalls;
        into.tokens = addTokens(into.tokens, u.tokens);
        into.cost = addCost(into.cost, u.cost);
        into.sidechainApiCalls += u.sidechainApiCalls;
        into.sidechainCost += u.sidechainCost;
        into.cacheWaste += u.cacheWaste;
        into.maxPrompt = Math.max(into.maxPrompt, u.maxPrompt);
        into.rewriteWriteCost += u.rewriteWriteCost;
      }
    }
    const t = this.totalTokens;
    const fresh = t.cacheWrite5mTokens + t.cacheWrite1hTokens - this.cacheWaste.rewriteTokens;
    const unread = fresh > 0 ? Math.max(0, 1 - t.cacheReadTokens / fresh) : 0;
    return [...this.usageHours.values()].map(({ rewriteWriteCost, ...usage }) => {
      const cost = Math.max(0, usage.cost.cacheWrite - rewriteWriteCost) * unread;
      this.cacheWaste.unreadCost += cost;
      return { ...usage, cacheWaste: usage.cacheWaste + cost };
    });
  }

  /**
   * Assemble `sidechainBursts`: chains ordered by first-call time (timestamp-
   * less bursts keep stream order, after the timed ones), then named by
   * matching each burst's root prompt against the main-chain Task spawns —
   * each spawn consumed at most once, in spawn order, so two same-prompt
   * spawns of different types resolve in order rather than colliding. When
   * nothing matched by prompt but the counts line up exactly, fall back to
   * zipping spawns to bursts in order; otherwise leave types undefined.
   */
  private buildSidechainBursts(): SidechainBurst[] {
    const entries = [...this.burstByChain.entries()];
    entries.sort(([, a], [, b]) =>
      a.startTime && b.startTime
        ? a.startTime < b.startTime
          ? -1
          : a.startTime > b.startTime
            ? 1
            : 0
        : a.startTime
          ? -1
          : b.startTime
            ? 1
            : 0,
    );
    // O(bursts + spawns): spawn types queue up per normalized prompt, and
    // each burst shifts from its prompt's queue — same-prompt spawns of
    // different types still resolve in spawn order.
    const spawnQueues = new Map<string, string[]>();
    for (const s of this.taskSpawns) {
      const queue = spawnQueues.get(s.prompt);
      if (queue) queue.push(s.type);
      else spawnQueues.set(s.prompt, [s.type]);
    }
    // Exact attribution first: a chain keyed by `agentId` came from the
    // per-session `subagents/` layout, whose `.meta.json` names the agent
    // outright. Those bursts never enter the prompt-matching below — and they
    // are excluded from its counts, so a session mixing attributed and
    // unattributed bursts can't trip the count-zip fallback.
    const unattributed: typeof entries = [];
    for (const entry of entries) {
      const [chain, burst] = entry;
      const agentId = SessionAnalyzer.agentIdOfChain(chain);
      if (agentId === undefined) {
        unattributed.push(entry);
        continue;
      }
      burst.agentId = agentId;
      const meta = this.agentMeta?.get(agentId);
      if (meta?.agentType !== undefined) burst.subagentType = meta.agentType;
      if (meta?.spawnDepth !== undefined) burst.spawnDepth = meta.spawnDepth;
      // An agent with no readable meta keeps its exact identity but no type,
      // which reads as "unnamed" rather than as a guess.
    }

    let matched = 0;
    for (const [chain, burst] of unattributed) {
      const root = this.chainRootPrompt.get(chain);
      if (!root) continue;
      const type = spawnQueues.get(root)?.shift();
      if (type !== undefined) {
        burst.subagentType = type;
        matched += 1;
      }
    }
    if (
      matched === 0 &&
      unattributed.length > 0 &&
      this.taskSpawns.length === unattributed.length
    ) {
      unattributed.forEach(([, burst], i) => {
        const spawn = this.taskSpawns[i];
        if (spawn) burst.subagentType = spawn.type;
      });
    }
    return entries.map(([, burst]) => burst);
  }

  private addPricingGap(
    model: string,
    quality: PricingGap["quality"],
    fast: boolean,
    cost: CostBreakdown,
    tokens: TokenCounts,
  ): void {
    const key = `${model}|${fast}`;
    let gap = this.pricingGaps.get(key);
    if (!gap) {
      gap = { model, quality, ...(fast ? { fast } : {}), cost: 0, tokens: 0 };
      this.pricingGaps.set(key, gap);
    }
    gap.cost += cost.total;
    gap.tokens += ioTokens(tokens) + cacheTokens(tokens);
  }

  finish(): SessionAnalysis {
    // The session end is the last turn boundary.
    this.closeOpenTurn();

    // Active time: sum gaps between consecutive timestamps ≤ ACTIVE_GAP_MS
    // (longer gaps are the session sitting idle). Sorting first makes the sum
    // exact under any event interleaving and keeps activeMs ≤ durationMs.
    this.eventMs.sort((a, b) => a - b);
    let activeMs = 0;
    const idlePeriods: IdlePeriod[] = [];
    for (let i = 1; i < this.eventMs.length; i++) {
      const prev = this.eventMs[i - 1] as number;
      const gap = (this.eventMs[i] as number) - prev;
      if (gap <= ACTIVE_GAP_MS) activeMs += gap;
      else idlePeriods.push({ startMs: prev, durationMs: gap });
    }

    const usageByHour = this.finishUsage(); // `eventMs` is sorted now

    // Most re-read first (by total session-wide reads), so the first entry is
    // the file to name in diagnostics; ties break alphabetically.
    const rereadFiles = [...this.rereadFiles]
      .sort(
        (a, b) =>
          (this.readsByFile.get(b) ?? 0) - (this.readsByFile.get(a) ?? 0) || (a < b ? -1 : 1),
      )
      .slice(0, 20);

    const totals: SessionTotals = {
      // Counted over every API call — including calls before the first prompt —
      // so totals always agree with `models`.
      turns: this.turnCount,
      apiCalls: this.apiCallCount,
      toolCalls: this.toolCallCount,
      tokens: this.totalTokens,
      cost: this.totalCost,
      webSearches: this.webSearches,
      webFetches: this.webFetches,
      sidechainApiCalls: this.sidechainApiCalls,
      sidechainCost: this.sidechainCost,
      activeMs,
      idlePeriods,
    };
    return {
      sessionId: this.sessionId,
      // One clean line, as every surface shows it: a search for the words on
      // screen must find it.
      title:
        singleLine(this.customTitle ?? this.title ?? this.promptTitle ?? "").trim() || undefined,
      projectPath: this.projectPath,
      gitBranches: [...this.gitBranches],
      versions: [...this.versions],
      startTime: this.startTime,
      endTime: this.endTime,
      durationMs:
        this.startTime && this.endTime
          ? new Date(this.endTime).getTime() - new Date(this.startTime).getTime()
          : undefined,
      totals,
      turns: this.turns,
      models: this.models,
      usageByHour,
      cacheWaste: this.cacheWaste,
      pricingGaps: [...this.pricingGaps.values()],
      tools: this.tools,
      toolErrors: this.toolErrors,
      skills: this.skills,
      skillErrors: this.skillErrors,
      skillTurnCosts: this.skillTurnCosts,
      slashCommands: this.slashCommands,
      subagents: [...this.subagents],
      sidechainBursts: this.buildSidechainBursts(),
      filesTouched: [...this.filesTouched],
      stopReasons: this.stopReasons,
      permissionModes: this.permissionModes,
      bashCommands: this.bashCommands,
      bashErrors: this.bashErrors,
      commandHeads: this.commandHeads,
      commandHeadErrors: this.commandHeadErrors,
      testRuns: this.testRuns,
      testFailures: this.testFailures,
      retries: this.retries,
      retriesByTool: this.retriesByTool,
      testRetries: this.testRetries,
      testFailStreak: this.testFailStreak,
      testStreakEdits: this.testStreakEdits,
      redundantReads: this.redundantReads,
      rereadFiles,
      rereadCounts: Object.fromEntries(
        rereadFiles.map((file) => [file, this.readsByFile.get(file) ?? 0]),
      ),
      interruptionTurns: this.interruptionTurns,
      correctionTurns: this.correctionTurns,
      promptChars: this.promptChars,
      turnDepths: this.turnDepths,
      firstPromptTokens: this.firstPromptTokens,
      compactions: this.compactions,
      parseCoverage: this.parseCoverage,
    };
  }
}

/**
 * Analyze a session's events into per-turn and aggregate metrics.
 *
 * `opts` is optional and additive (existing two-argument callers are
 * unaffected): pass `coverage` — `ParseResult.coverage` from the parse that
 * produced these events — to carry parse coverage into the analysis.
 */
export function analyzeSession(
  events: SessionEvent[],
  pricing: PricingTable,
  opts: AnalyzeOptions = {},
): SessionAnalysis {
  const analyzer = new SessionAnalyzer(
    pricing,
    opts.detail ?? true,
    opts.claimUsage,
    opts.agentMeta,
  );
  analyzer.setParseCoverage(opts.coverage);
  for (const event of events) analyzer.push(event);
  return analyzer.finish();
}

/** Is this a generator's `ParseCoverage` return value (see below)? */
function isParseCoverage(value: unknown): value is ParseCoverage {
  return typeof value === "object" && value !== null && "lines" in value && "parseErrors" in value;
}

/**
 * Analyze a session from a stream of events, without materializing the full
 * event array — the memory win for bulk consumers over large sessions. With
 * `detail: false` the per-turn timeline is skipped entirely (aggregates only);
 * `promptChars` and `turnDepths` still carry the turn-derived aggregates the
 * indexer needs.
 *
 * The iterator is driven by hand rather than with `for await` so that a
 * generator's **return value** survives: `streamSessionEvents` returns its
 * `ParseCoverage` that way, so the streaming path picks up coverage with no
 * wiring at the call site (an explicit `opts.coverage` still wins). Any other
 * iterable — a plain array turned async, a test helper — returns nothing, which
 * `isParseCoverage` rejects, and the analysis simply carries no coverage.
 */
export async function analyzeSessionStream(
  events: AsyncIterable<SessionEvent>,
  pricing: PricingTable,
  opts: AnalyzeOptions = {},
): Promise<SessionAnalysis> {
  const analyzer = new SessionAnalyzer(
    pricing,
    opts.detail ?? true,
    opts.claimUsage,
    opts.agentMeta,
  );
  analyzer.setParseCoverage(opts.coverage);
  const it = events[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await it.next();
      if (next.done) {
        // `AsyncIterable`'s return type is `any` by default (so every iterable
        // is accepted); guard the value rather than trusting it.
        if (!opts.coverage && isParseCoverage(next.value)) analyzer.setParseCoverage(next.value);
        break;
      }
      analyzer.push(next.value);
    }
  } catch (err) {
    // `for await` closes the iterator when the body throws; do the same so a
    // failing analysis can't leave the file stream open.
    await it.return?.();
    throw err;
  }
  return analyzer.finish();
}
