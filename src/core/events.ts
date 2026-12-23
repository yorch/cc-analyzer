import { z } from "zod";
import { singleLine } from "./terminal-text.ts";

/**
 * Tolerant Zod schemas for Claude Code session JSONL records.
 *
 * Every object schema is `loose` so unknown / future fields are preserved
 * rather than stripped — newer Claude Code versions must never break parsing.
 */

export const usageSchema = z.looseObject({
  input_tokens: z.number().default(0),
  output_tokens: z.number().default(0),
  cache_creation_input_tokens: z.number().optional(),
  cache_read_input_tokens: z.number().optional(),
  cache_creation: z
    .looseObject({
      ephemeral_5m_input_tokens: z.number().optional(),
      ephemeral_1h_input_tokens: z.number().optional(),
    })
    .optional(),
  server_tool_use: z
    .looseObject({
      web_search_requests: z.number().optional(),
      web_fetch_requests: z.number().optional(),
    })
    .optional(),
  /** "fast" when the request ran in fast mode, which bills a multiple. */
  speed: z.unknown().optional(),
});
export type Usage = z.infer<typeof usageSchema>;

const textBlockSchema = z.looseObject({
  type: z.literal("text"),
  text: z.string().default(""),
});
const thinkingBlockSchema = z.looseObject({
  type: z.literal("thinking"),
  thinking: z.string().default(""),
});
const toolUseBlockSchema = z.looseObject({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: z.unknown(),
});
const toolResultBlockSchema = z.looseObject({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  content: z.unknown(),
  is_error: z.boolean().optional(),
});
const unknownBlockSchema = z.looseObject({ type: z.string() });

export const contentBlockSchema = z.union([
  textBlockSchema,
  thinkingBlockSchema,
  toolUseBlockSchema,
  toolResultBlockSchema,
  unknownBlockSchema,
]);
export type ContentBlock = z.infer<typeof contentBlockSchema>;
export type ToolUseBlock = z.infer<typeof toolUseBlockSchema>;

const baseMeta = {
  uuid: z.string().optional(),
  parentUuid: z.string().nullable().optional(),
  sessionId: z.string().optional(),
  timestamp: z.string().optional(),
  cwd: z.string().optional(),
  gitBranch: z.string().optional(),
  version: z.string().optional(),
  isSidechain: z.boolean().optional(),
  userType: z.string().optional(),
  /** Subagent identity, written by Claude Code on every event in a
   * `<sessionId>/subagents/agent-<agentId>.jsonl` transcript. Exact, unlike the
   * prompt-matching that names bursts under the older inline layout. */
  agentId: z.string().optional(),
};

export const assistantEventSchema = z.looseObject({
  type: z.literal("assistant"),
  ...baseMeta,
  requestId: z.string().optional(),
  message: z.looseObject({
    id: z.string().optional(),
    role: z.literal("assistant").optional(),
    model: z.string().optional(),
    stop_reason: z.string().nullable().optional(),
    content: z.array(contentBlockSchema).default([]),
    usage: usageSchema.optional(),
  }),
});
export type AssistantEvent = z.infer<typeof assistantEventSchema>;

export const userEventSchema = z.looseObject({
  type: z.literal("user"),
  ...baseMeta,
  promptId: z.string().optional(),
  permissionMode: z.string().optional(),
  isMeta: z.boolean().optional(),
  /** True on the synthetic summary prompt written right after a compaction. */
  isCompactSummary: z.boolean().optional(),
  message: z.looseObject({
    role: z.literal("user").optional(),
    content: z.union([z.string(), z.array(contentBlockSchema)]),
  }),
});
export type UserEvent = z.infer<typeof userEventSchema>;

export const systemEventSchema = z.looseObject({
  type: z.literal("system"),
  ...baseMeta,
  subtype: z.string().optional(),
  level: z.string().optional(),
  toolUseID: z.string().optional(),
  /** Present on `subtype: "compact_boundary"` events (context compaction). */
  compactMetadata: z
    .looseObject({
      trigger: z.string().optional(),
      preTokens: z.number().optional(),
    })
    .optional(),
});
export type SystemEvent = z.infer<typeof systemEventSchema>;

export const aiTitleEventSchema = z.looseObject({
  type: z.literal("ai-title"),
  sessionId: z.string().optional(),
  aiTitle: z.string().default(""),
});
export type AiTitleEvent = z.infer<typeof aiTitleEventSchema>;

/** The name the user gave the session (`/rename`); it outranks `ai-title`. */
export const customTitleEventSchema = z.looseObject({
  type: z.literal("custom-title"),
  sessionId: z.string().optional(),
  customTitle: z.string().default(""),
});

export const lastPromptEventSchema = z.looseObject({
  type: z.literal("last-prompt"),
  sessionId: z.string().optional(),
  leafUuid: z.string().optional(),
});

export const permissionModeEventSchema = z.looseObject({
  type: z.literal("permission-mode"),
  sessionId: z.string().optional(),
  permissionMode: z.string().optional(),
});

export const fileHistorySnapshotEventSchema = z.looseObject({
  type: z.literal("file-history-snapshot"),
  messageId: z.string().optional(),
  isSnapshotUpdate: z.boolean().optional(),
  snapshot: z.unknown().optional(),
});

export const attachmentEventSchema = z.looseObject({
  type: z.literal("attachment"),
  ...baseMeta,
  attachment: z.unknown().optional(),
});

export const unknownEventSchema = z.looseObject({ type: z.string() });
export type UnknownEvent = z.infer<typeof unknownEventSchema>;

/** Registry of known event schemas keyed by their `type` discriminator. */
export const schemaByType: Record<string, z.ZodType> = {
  assistant: assistantEventSchema,
  user: userEventSchema,
  system: systemEventSchema,
  "ai-title": aiTitleEventSchema,
  "custom-title": customTitleEventSchema,
  "last-prompt": lastPromptEventSchema,
  "permission-mode": permissionModeEventSchema,
  "file-history-snapshot": fileHistorySnapshotEventSchema,
  attachment: attachmentEventSchema,
};

export type SessionEvent =
  | AssistantEvent
  | UserEvent
  | SystemEvent
  | AiTitleEvent
  | UnknownEvent
  | Record<string, unknown>;

/**
 * How much of a session file this parser actually understood — the honesty
 * counter behind the whole product, since the JSONL format is undocumented and
 * moves between Claude Code releases.
 *
 * - `lines`: non-empty lines seen (blank lines are not content).
 * - `parseErrors`: lines that produced NO event — invalid JSON, or valid JSON
 *   that isn't an object. Their content is genuinely lost.
 * - `unknownEvents`: lines kept as a tolerant "unknown" event that may hold
 *   data the metrics need: a KNOWN `type` whose Zod schema no longer validates
 *   (schema drift), or an unrecognized `type` that carries a `message` or
 *   `usage`. One counter, because both are the same actionable signal ("this
 *   build doesn't fully understand this file").
 * - `bookkeepingEvents`: lines of an unrecognized `type` with neither. Claude
 *   Code keeps adding such records (`queue-operation`, `call-started`, …) and
 *   nothing here would read them, so they are counted but never treated as
 *   drift: an alarm that is always on would hide the real one.
 *
 * Lives here rather than in `parser.ts` so `analyze.ts` (and through it the web
 * SPA, which type-imports `SessionAnalysis`) can name the shape without pulling
 * the Bun-only file reader into the browser typecheck graph.
 */
export interface ParseCoverage {
  lines: number;
  parseErrors: number;
  unknownEvents: number;
  bookkeepingEvents: number;
}

/**
 * What a subagent transcript's sibling `.meta.json` declares about it.
 *
 * Lives here for the same reason as `ParseCoverage`: `analyze.ts` names it in
 * `AnalyzeOptions`, and the web SPA type-imports from `analyze.ts`, so the shape
 * must not come from `discover.ts` and drag `node:fs` into the browser
 * typecheck graph. `discover.ts` reads it and re-exports it.
 */
export interface AgentMeta {
  /** The Task `subagent_type` — authoritative, unlike burst prompt-matching. */
  agentType?: string;
  /** 1 for an agent the main chain spawned, deeper for nested spawns. */
  spawnDepth?: number;
}

/**
 * The usable blocks of a message's `content`. A schema-drifted event survives
 * parsing with whatever shape it had, so every consumer reads blocks through
 * here: a string or missing content yields none, and a `null` or scalar entry
 * is skipped instead of being dereferenced.
 */
export function contentBlocks(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) return [];
  return content.filter((b): b is ContentBlock => typeof b === "object" && b !== null);
}

/** A field that should hold text, or "" when it drifted to another type. */
export const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** Above any count one API response can report; more is a corrupt line. */
const MAX_CALL_COUNT = 1e9;

/**
 * A counter one call reports (tokens, web searches), or 0 when it is not a
 * usable one: another type, negative, not finite, or too large to be real. Every
 * total is a sum of these, so one corrupt line must not turn them all into
 * NaN, Infinity or a negative cost.
 */
export const countOf = (value: unknown): number =>
  typeof value === "number" && value >= 0 && value <= MAX_CALL_COUNT ? value : 0;

/**
 * A field used as a name or an id, or undefined when it drifted to another type.
 * Unpaired surrogates become U+FFFD here, as they do in SQLite: otherwise two
 * names that differ here are one name in the index.
 */
export const nameOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value.toWellFormed() : undefined;

/** The text a user event opens with: its string content or first text block. */
function leadingText(e: UserEvent): string {
  const content = (e as { message?: { content?: unknown } }).message?.content;
  if (typeof content === "string") return content.trimStart();
  const first = contentBlocks(content).find((b) => b.type === "text") as { text?: unknown };
  return textOf(first?.text).trimStart();
}

/**
 * Built-in slash commands that act on Claude Code itself and send the model
 * nothing. Prompt-type commands (`/review`, `/init`, skills, custom commands)
 * are deliberately absent: a name missing from this list opens a turn, so a new
 * built-in is overcounted rather than a real request being swallowed.
 */
const LOCAL_COMMANDS: ReadonlySet<string> = new Set(
  (
    "add-dir agents allowed-tools app bashes branch bug btw checkpoint chrome clear color compact " +
    "config context continue copy cost desktop diff doctor effort exit export extra-usage fast " +
    "feedback focus help hooks ide install-github-app install-slack-app keybindings login logout " +
    "marketplace mcp memory mobile model new output-style passes permissions plugin plugins " +
    "privacy-settings quit rc release-notes reload-plugins remote-control remote-env rename reset " +
    "resume rewind sandbox settings skills stats status stickers tasks terminal-setup theme tui " +
    "upgrade usage vim voice"
  ).split(" "),
);

const COMMAND_NAME = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/;

/** The slash command a user event records (`/deploy` → `deploy`), if any. */
export function slashCommandName(e: UserEvent): string | undefined {
  const text = leadingText(e);
  if (!text.startsWith("<command-name>") && !text.startsWith("<command-message>")) return undefined;
  return COMMAND_NAME.exec(text)?.[1];
}

/** `origin.kind` values Claude Code stamps on user records nobody typed. Other
 * unfamiliar kinds are not evidence of that, so they still open a turn. */
const MACHINE_ORIGINS: ReadonlySet<string> = new Set(["task-notification", "peer"]);

/**
 * What a user-role record nobody addressed to the model is, or undefined for
 * anything else. Claude Code writes these with no `isMeta` flag: the echo of a
 * local-only command (`/exit`, `!ls`), that command's captured output, and
 * background-task notifications. The value doubles as the transcript label.
 */
export function machineRecordLabel(e: UserEvent): string | undefined {
  const text = leadingText(e);
  const origin = (e as { origin?: { kind?: unknown } | null }).origin?.kind;
  if (text.startsWith("<task-notification>") || text.startsWith("[SYSTEM NOTIFICATION")) {
    return "Task notification";
  }
  if (typeof origin === "string" && MACHINE_ORIGINS.has(origin)) {
    return origin === "peer" ? "Agent message" : "Task notification";
  }
  if (/^<(?:local-command|bash)-std(?:out|err)>/.test(text)) return "Command output";
  if (text.startsWith("<bash-input>")) return "Local command";
  // Prompt-type commands lead with <command-message>, so a custom command that
  // reuses a built-in's name is still recognized as a prompt.
  if (text.startsWith("<command-name>") && LOCAL_COMMANDS.has(slashCommandName(e) ?? "")) {
    return "Local command";
  }
  return undefined;
}

/**
 * A user event starts a new turn only if it is a genuine prompt. Shared by the
 * analyzer and the transcript builder so turn boundaries never diverge between
 * them (a *turn* = one genuine prompt plus its assistant/tool loop).
 *
 * Not a genuine prompt when:
 * - it's a sidechain (subagent) task prompt — belongs to the enclosing turn;
 * - it's system-injected (`isMeta`: caveats, reminders);
 * - it's a local command, its output, or a task notification
 *   (`machineRecordLabel`): work a notification triggers belongs to the turn
 *   already open, while prompt-type slash commands do open one;
 * - it's the machine-written post-compaction summary (`isCompactSummary`) —
 *   the interrupted turn continues after it, the user typed nothing;
 * - it carries only `tool_result` blocks (a loop continuation).
 *
 * Note: `promptId` is present on tool_result carriers too, so it can't be the
 * discriminator.
 */
export function isRealPrompt(e: UserEvent): boolean {
  if (e.isSidechain === true) return false;
  if (e.isMeta === true) return false;
  if (e.isCompactSummary === true) return false;
  if (machineRecordLabel(e) !== undefined) return false;
  const content = (e as { message?: { content?: unknown } }).message?.content;
  if (typeof content === "string") return true;
  // A schema-drifted event kept as a tolerant unknown can carry any shape.
  if (!Array.isArray(content)) return false;
  return (
    content.some((b) => typeof b === "string") ||
    contentBlocks(content).some((b) => b.type !== "tool_result")
  );
}

/** Longest title taken from a prompt, in characters. */
const PROMPT_TITLE_CHARS = 80;
/** How much of a prompt is looked at for one: prompts can be megabytes. */
const PROMPT_TITLE_WINDOW = 4000;
/** A block Claude Code or an editor put in front of what the user typed. */
const LEADING_TAG = /^\s*<([a-z][\w-]*)>[\s\S]*?<\/\1>/;

/**
 * A short, one-line name for a session made from a prompt, for sessions Claude
 * Code never titled. It is prompt text: redaction must treat it as such (every
 * redactor blanks `title`). Undefined when the event is no real prompt or holds
 * no text (an image, an interruption marker).
 */
export function promptTitle(e: UserEvent): string | undefined {
  if (!isRealPrompt(e) || isInterruptionEvent(e)) return undefined;
  const content = e.message.content;
  const texts =
    typeof content === "string"
      ? [content]
      : contentBlocks(content).map((b) =>
          b.type === "text" ? textOf((b as { text?: unknown }).text) : "",
        );
  const command = slashCommandName(e);
  if (command !== undefined) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(texts.join("\n"))?.[1] ?? "";
    return shortTitle(`/${command} ${args}`);
  }
  for (const raw of texts) {
    let text = raw;
    while (LEADING_TAG.test(text)) text = text.replace(LEADING_TAG, "");
    const title = shortTitle(text);
    if (title) return title;
  }
  // Nothing but tags: markup the user pasted still names the session.
  return shortTitle(texts.join(" ")) || undefined;
}

const titleCharacters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** One clean line of at most `PROMPT_TITLE_CHARS`, cut at a word when it can be. */
function shortTitle(text: string): string {
  const line = singleLine(text.trimStart().slice(0, PROMPT_TITLE_WINDOW))
    // Invisible formatting (direction overrides, zero-width) has no place in a name.
    // Not the two joiners (200C, 200D): they hold emoji and Persian or Indic words
    // together. At either end they join nothing.
    .replace(/[\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[ \u200c\u200d]+|[ \u200c\u200d]+$/g, "");
  if ([...line].length <= PROMPT_TITLE_CHARS) return line.toWellFormed();
  let cut = "";
  let length = 0;
  // By what a reader sees as one character, so a joined emoji is kept or dropped whole.
  for (const { segment } of titleCharacters.segment(line)) {
    length += [...segment].length;
    if (length >= PROMPT_TITLE_CHARS) break;
    cut += segment;
  }
  const space = cut.lastIndexOf(" ");
  return `${(space > PROMPT_TITLE_CHARS / 2 ? cut.slice(0, space) : cut).toWellFormed()}…`;
}

/** Narrow a tolerant event to a structurally usable assistant event: `message`
 * must be an object (drifted lines keep `type: "assistant"` without one). */
export function isUsableAssistant(e: SessionEvent): e is AssistantEvent {
  if ((e as { type?: string }).type !== "assistant") return false;
  const m = (e as { message?: unknown }).message;
  return typeof m === "object" && m !== null && !Array.isArray(m);
}

/** Narrow a tolerant event to a structurally usable user event: `message` an
 * object whose `content` is a string or array. */
export function isUsableUser(e: SessionEvent): e is UserEvent {
  if ((e as { type?: string }).type !== "user") return false;
  const m = (e as { message?: unknown }).message;
  if (typeof m !== "object" || m === null || Array.isArray(m)) return false;
  const c = (m as { content?: unknown }).content;
  return typeof c === "string" || Array.isArray(c);
}

/**
 * Is this user-message text the machine-written interruption marker?
 *
 * When the user interrupts a response mid-flight (Esc), Claude Code writes a
 * literal user message — observed verbatim in real transcripts as
 * `[Request interrupted by user]`, or `[Request interrupted by user for tool
 * use]` when a pending tool call was cancelled. Matched by prefix (after
 * trimming) so trailing whitespace or a future suffix variant still counts;
 * the bracketed prefix is distinctive enough that a human prompt will not
 * start with it.
 */
export function isInterruptionMarker(text: string): boolean {
  return text.trimStart().startsWith("[Request interrupted by user");
}

/** Does this user event carry a machine-written interruption marker? */
export function isInterruptionEvent(event: UserEvent): boolean {
  return hasInterruptionContent((event as { message?: { content?: unknown } }).message?.content);
}

function hasInterruptionContent(content: UserEvent["message"]["content"] | unknown): boolean {
  if (typeof content === "string") return isInterruptionMarker(content);
  if (!Array.isArray(content)) return false;
  return content.some((item) => {
    if (typeof item === "string") return isInterruptionMarker(item);
    const block = item as { type?: string; text?: unknown; content?: unknown };
    if (block?.type === "text") return isInterruptionMarker(textOf(block.text));
    if (block?.type === "tool_result") return hasInterruptionContent(block.content);
    return false;
  });
}

/** Only this leading window of a prompt is scanned for correction markers —
 * a phrase buried deep in a long prompt is context, not how the prompt opens. */
const CORRECTION_WINDOW = 120;

/* ——— Correction markers —————————————————————————————————————————————————
 * ⚠ These two lists ARE the `correction_turns` index column: `isCorrectionPrompt`
 * runs at index time and only the verdict is stored, exactly like
 * `isTestCommand()` behind `test_fail_streak`. Editing a pattern therefore
 * changes what already-indexed rows would have said — bump `SCHEMA_VERSION` in
 * `db.ts` so the index is rebuilt, or the two heuristics coexist in one table.
 * The pinning test in `test/core/events.test.ts` fails on any edit here and
 * repeats that instruction.
 *
 * Two tiers, because the phrases differ in how much they mean on their own.
 */

/**
 * Tier 1 — outcome and miscommunication phrases. These state that the previous
 * turn went wrong, and they say so specifically enough that position inside the
 * opening window doesn't change the meaning ("hold on — that's not what I
 * meant"). Matched anywhere in the window.
 */
const CORRECTION_OUTCOME_PATTERNS: readonly RegExp[] = [
  /\bthat'?s not what i\b/,
  /\bnot what i (?:meant|asked|wanted)\b/,
  /\bi didn'?t mean\b/,
  /\byou misunderstood\b/,
  /\bstill (?:broken|failing|doesn'?t|not working)\b/,
  /\b(?:didn'?t|doesn'?t) work\b/,
  /\bsame error\b/,
];

/**
 * Tier 2 — imperative and ambiguous phrases. Every one of these is also
 * ordinary product language in the middle of a feature request ("add a back
 * button so users can go back to the list view", "if the request fails, try
 * again with exponential backoff", "show a banner when the network is not
 * working"). They only count as corrections when the prompt *opens* with them,
 * so they are anchored with `^` — leading whitespace is already trimmed off.
 */
const CORRECTION_OPENING_PATTERNS: readonly RegExp[] = [
  // Leading rejection. "no"/"nope" only when punctuation follows ("no, the
  // other file"), so "no tests needed" never matches — and the ASCII hyphen is
  // deliberately NOT in the class, or "No-op the migration" and "no-cache
  // headers" would read as rejections.
  /^(?:no|nope)\s*[,.!;:—]/,
  /^(?:not that|wrong)\b/,
  // Explicit undo/redo — the verbs still need an object ("undo that"), so
  // "undo stack implementation" never matches even at a prompt start.
  /^(?:please )?(?:undo|revert) (?:that|this|it|the last)\b/,
  /^(?:please )?roll (?:that |this |it )?back\b/,
  /^go back to\b/,
  /^i meant\b/,
  // Non-working outcome, in its ambiguous bare form.
  /^(?:it'?s |it |that'?s |that )?not working\b/,
  // Re-ask — the user repeats what they already asked for.
  /^(?:please )?try (?:that |it |this )?again\b/,
  /^(?:please )?do it again\b/,
  /^as i said\b/,
  /^like i asked\b/,
];

/**
 * Every correction pattern's source, outcome tier first — the exact heuristic
 * baked into the index. Exported only so the pinning test can hash it; see the
 * warning above before changing anything it covers.
 */
export const CORRECTION_PATTERN_SOURCE: readonly string[] = [
  ...CORRECTION_OUTCOME_PATTERNS,
  ...CORRECTION_OPENING_PATTERNS,
].map(String);

/**
 * Does this REAL user prompt open by correcting the previous turn?
 *
 * A conservative, **English-only keyword heuristic** — biased and imperfect by
 * construction. It only inspects the first `CORRECTION_WINDOW` characters
 * (lowercased) and anchors every marker to a phrase start: outcome phrases may
 * sit anywhere in that window, ambiguous imperative ones only at the very
 * start of the prompt (see the two pattern lists). Slash commands and
 * machine-looking prompts (starting with `<`, `/`, or `[` — XML payloads,
 * commands, bracketed markers like the interruption message) never match.
 * Non-English corrections are missed entirely, and plenty of English ones
 * will be too: prefer missing corrections to inventing them, because the
 * downstream diagnostics accuse prompts of causing rework.
 */
export function isCorrectionPrompt(text: string): boolean {
  const trimmed = text.trimStart();
  const first = trimmed[0];
  if (first === "<" || first === "/" || first === "[") return false;
  const head = trimmed.slice(0, CORRECTION_WINDOW).toLowerCase();
  return (
    CORRECTION_OUTCOME_PATTERNS.some((re) => re.test(head)) ||
    CORRECTION_OPENING_PATTERNS.some((re) => re.test(head))
  );
}
