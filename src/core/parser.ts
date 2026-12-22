import {
  type ParseCoverage,
  type SessionEvent,
  schemaByType,
  unknownEventSchema,
} from "./events.ts";

export type { ParseCoverage } from "./events.ts";

export interface ParseError {
  /** 1-based line number in the source file. */
  line: number;
  raw: string;
  error: string;
  /** Which file the line came from. Set only by the tree readers, where line
   * numbers alone are ambiguous across a session's parent and subagent files;
   * the single-file readers leave it undefined. */
  path?: string;
}

export interface ParseResult {
  events: SessionEvent[];
  errors: ParseError[];
  /** What this parser understood of the file (see `ParseCoverage`). */
  coverage: ParseCoverage;
}

/** Outcome of parsing one line: an event, a recorded error, or neither (blank). */
interface LineOutcome {
  event?: SessionEvent;
  error?: ParseError;
  /** True when the line was kept only as a tolerant "unknown" event that may
   * hold data the metrics need (see `ParseCoverage.unknownEvents`). */
  unknown?: boolean;
  /** True for an unrecognized type that carries no message or usage. */
  bookkeeping?: boolean;
  /** False only for blank lines, which are not content. */
  counted?: boolean;
}

/** A zeroed coverage accumulator; `countLine` folds each outcome into it. */
function newCoverage(): ParseCoverage {
  return { lines: 0, parseErrors: 0, unknownEvents: 0, bookkeepingEvents: 0 };
}

/**
 * Fold one line's outcome into the coverage counters. Every entry point calls
 * exactly this, so the three paths can't disagree about what "covered" means.
 * A drifted known type is counted once, as an unknown event, not also as a
 * parse error: the event survived, so no content was dropped.
 */
function countLine(coverage: ParseCoverage, outcome: LineOutcome): void {
  if (!outcome.counted) return;
  coverage.lines += 1;
  if (outcome.bookkeeping) coverage.bookkeepingEvents += 1;
  else if (outcome.unknown) coverage.unknownEvents += 1;
  else if (outcome.error) coverage.parseErrors += 1;
}

/**
 * Parse one JSONL line into an event or a recorded error (1-based `line`).
 *
 * Tolerant by design: a line that is not valid JSON becomes an error and is
 * skipped; a line whose known-type schema fails validation falls back to a raw
 * "unknown" event so downstream counts stay consistent and nothing throws.
 * Shared by every entry point (`parseSessionText`, `parseSessionFile`,
 * `streamSessionEvents`) so their per-line behavior can't drift.
 */
function parseLineOutcome(raw: string, line: number): LineOutcome {
  if (raw.trim() === "") return {};

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    return { counted: true, error: { line, raw, error: `invalid JSON: ${String(err)}` } };
  }

  const type =
    typeof json === "object" && json !== null && "type" in json
      ? String((json as { type: unknown }).type)
      : undefined;

  const schema = type ? schemaByType[type] : undefined;
  if (schema) {
    const result = schema.safeParse(json);
    if (result.success) return { counted: true, event: result.data as SessionEvent };
    // Known type but shape drifted — record the drift, but still surface the
    // event (as a tolerant unknown, or raw if even that fails) so counts hold.
    // `json` here is always a non-null object (it carried a known `type`).
    const err: ParseError = {
      line,
      raw,
      error: `schema mismatch (${type}): ${result.error.message}`,
    };
    const fallback = unknownEventSchema.safeParse(json);
    return {
      counted: true,
      unknown: true,
      event: (fallback.success ? fallback.data : json) as SessionEvent,
      error: err,
    };
  }

  const fallback = unknownEventSchema.safeParse(json);
  if (fallback.success) {
    const carriesData = "message" in fallback.data || "usage" in fallback.data;
    return {
      counted: true,
      ...(carriesData ? { unknown: true } : { bookkeeping: true }),
      event: fallback.data as SessionEvent,
    };
  }
  // Valid JSON but not an object (`null`, a number, a string…): downstream
  // consumers assume property access is safe, so record it as an error.
  if (typeof json !== "object" || json === null) {
    return { counted: true, error: { line, raw, error: "not a JSON object" } };
  }
  return { counted: true, unknown: true, event: json as SessionEvent };
}

/** Parse the in-memory text of a session JSONL file into typed events. */
export function parseSessionText(text: string): ParseResult {
  const events: SessionEvent[] = [];
  const errors: ParseError[] = [];
  const coverage = newCoverage();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const outcome = parseLineOutcome(lines[i] ?? "", i + 1);
    countLine(coverage, outcome);
    if (outcome.event) events.push(outcome.event);
    if (outcome.error) errors.push(outcome.error);
  }
  return { events, errors, coverage };
}

/**
 * Yield the raw lines of a file, streaming its bytes.
 *
 * Sessions can reach hundreds of MB; streaming avoids holding the whole file as
 * a single string *and* its `split("\n")` array in memory at once. Fragments of
 * a line that spans chunks are accumulated in an array and joined once (when the
 * newline arrives), so a single huge record stays O(n) rather than
 * re-concatenating a growing buffer. Only file I/O (e.g. a missing file) throws.
 */
async function* readLines(path: string): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let pending: string[] = [];

  for await (const chunk of Bun.file(path).stream()) {
    const text = decoder.decode(chunk, { stream: true });
    let start = 0;
    let nl = text.indexOf("\n", start);
    while (nl !== -1) {
      // `segment` runs up to (not including) the newline; a trailing "\r" on
      // CRLF files is fine, JSON.parse ignores it.
      const segment = text.slice(start, nl);
      if (pending.length === 0) {
        yield segment; // common case: the whole line arrived in this chunk
      } else {
        pending.push(segment);
        yield pending.join("");
        pending = [];
      }
      start = nl + 1;
      nl = text.indexOf("\n", start);
    }
    if (start < text.length) pending.push(text.slice(start));
  }
  const tail = decoder.decode(); // flush any multi-byte remainder
  if (tail.length > 0) pending.push(tail);
  if (pending.length > 0) yield pending.join("");
}

/**
 * Stream a session's events without materializing the full array — the memory
 * win for bulk consumers (the indexer) over multi-hundred-MB sessions. Parse
 * errors are dropped unless an `onError` sink is provided. Blank lines yield
 * nothing but still advance the line counter, so error line numbers match
 * `parseSessionText`/`parseSessionFile`.
 *
 * Coverage is the generator's **return value**, not an out-parameter: it is the
 * only carrier that is impossible to forget to wire up and stays O(1) in
 * memory, so the streaming path keeps its constant-memory property.
 * `analyzeSessionStream` drives the iterator by hand precisely to capture it
 * (a `for await` loop discards a generator's return value).
 */
export async function* streamSessionEvents(
  path: string,
  onError?: (error: ParseError) => void,
  into?: ParseCoverage,
): AsyncGenerator<SessionEvent, ParseCoverage> {
  // `into` lets a caller keep the lines counted so far when the read throws
  // midway (a generator that throws returns nothing).
  const coverage = into ?? newCoverage();
  let line = 0;
  for await (const raw of readLines(path)) {
    const outcome = parseLineOutcome(raw, ++line);
    countLine(coverage, outcome);
    if (outcome.error && onError) onError(outcome.error);
    if (outcome.event) yield outcome.event;
  }
  return coverage;
}

/**
 * A session's files.
 *
 * The two roles are named rather than positional because they are read
 * differently: a `parent` that cannot be read throws (a missing session file is
 * load-bearing news — the web API turns it into a stale-index 404), while an
 * unreadable `subagent` degrades to a recorded parse error. Naming them also
 * lets a session exist with **no parent at all** — the main transcript deleted,
 * its subagent transcripts left behind — which a plain `string[]` could only
 * express by convention.
 *
 * Merge ties resolve toward the parent, so a main-chain event sharing a
 * timestamp with a subagent event still comes first.
 */
export interface SessionTree {
  /** The parent transcript, absent when only subagent transcripts survive. */
  parent?: string;
  subagents: readonly string[];
}

/** The ordering key of one event, or undefined when it carries no timestamp. */
function timestampOf(event: SessionEvent): string | undefined {
  const ts = (event as { timestamp?: unknown }).timestamp;
  return typeof ts === "string" ? ts : undefined;
}

/** Wrap an error sink so every error it receives names the file it came from. */
function stampPath(path: string, onError?: (error: ParseError) => void) {
  return onError ? (error: ParseError) => onError({ ...error, path }) : undefined;
}

/**
 * Above this many subagent transcripts the merge opens each file only when its
 * first event is due, instead of all at once: a session with a thousand agents
 * would otherwise exceed the process's open-file limit and silently lose the
 * files past it. Below it, the extra read per file buys nothing.
 */
const LAZY_OPEN_FILES = 64;
/** How much of a file `firstTimestamp` reads. */
const PEEK_BYTES = 64 * 1024;

/**
 * The first timestamp in the head of a JSONL file, or undefined when there is
 * none there. Such a file is opened up front like any small session's, which is
 * also how an unreadable one gets its error recorded.
 */
async function firstTimestamp(path: string): Promise<string | undefined> {
  try {
    const head = await Bun.file(path).slice(0, PEEK_BYTES).text();
    for (const line of head.split("\n")) {
      const event = parseLineOutcome(line, 0).event;
      const ts = event && timestampOf(event);
      if (ts !== undefined) return ts;
    }
  } catch {
    // Unreadable: leave it to `advance`, which records the failure.
  }
  return undefined;
}

/** One file's cursor in the k-way merge. */
interface Cursor {
  path: string;
  /** Not opened yet: `key` is the file's first timestamp, `event` is unset. */
  unopened?: boolean;
  onError?: (error: ParseError) => void;
  /** Whether an unreadable file degrades (subagents) or throws (the parent). */
  tolerant: boolean;
  iter: AsyncGenerator<SessionEvent, ParseCoverage>;
  /** The event waiting to be emitted, or undefined once the file is drained. */
  event?: SessionEvent;
  /** Ordering key: this event's timestamp, or the last one seen in this file.
   * Carrying the previous value forward keeps an untimestamped event adjacent
   * to the event it followed rather than sorting it to the front. */
  key: string;
  coverage?: ParseCoverage;
  /** Live counters for this file, surviving a mid-stream read failure. */
  partial: ParseCoverage;
}

/**
 * Pull the next event into a cursor, capturing coverage when it drains.
 *
 * A **subagent** file that cannot be read at all (permissions, deleted between
 * the scan and the read) drains its cursor and is recorded as one parse error
 * rather than throwing: one bad transcript must not cost the reader the whole
 * session, and it is a file discovery chose, not one the user named.
 *
 * The **parent** stays intolerant, because "this file is gone" is real,
 * load-bearing information there: the web API turns it into a 404 telling the
 * user their index is stale, and the CLI reports it against the path they
 * typed. Swallowing it would serve an empty analysis as though the session
 * were simply uneventful.
 */
async function advance(cursor: Cursor): Promise<void> {
  cursor.unopened = false;
  let next: IteratorResult<SessionEvent, ParseCoverage>;
  try {
    next = await cursor.iter.next();
  } catch (err) {
    if (!cursor.tolerant) throw err;
    cursor.event = undefined;
    // Keep what was counted before the failure; add the unreadable remainder.
    cursor.coverage = {
      lines: cursor.partial.lines + 1,
      parseErrors: cursor.partial.parseErrors + 1,
      unknownEvents: cursor.partial.unknownEvents,
      bookkeepingEvents: cursor.partial.bookkeepingEvents,
    };
    cursor.onError?.({
      line: 0,
      raw: "",
      error: `unreadable file: ${String(err)}`,
      path: cursor.path,
    });
    return;
  }
  if (next.done) {
    cursor.event = undefined;
    cursor.coverage = next.value;
    return;
  }
  cursor.event = next.value;
  const ts = timestampOf(next.value);
  if (ts !== undefined) cursor.key = ts;
}

/**
 * Stream a whole session — its parent transcript merged with its subagent
 * transcripts — as one timestamp-ordered event stream.
 *
 * Claude Code writes subagent work to `<sessionId>/subagents/agent-*.jsonl`
 * rather than inline in the parent file, but those events still carry the
 * parent's `sessionId` and `isSidechain: true`. Merging them here is what lets
 * every existing sidechain metric keep working untouched.
 *
 * The merge is by timestamp, not by concatenation, because a subagent call must
 * land in the turn that was open when it happened; appending files instead would
 * push every subagent call into the final turn and skew per-turn cost,
 * `turnDepths`, and `skillTurnCosts`.
 *
 * Memory stays O(files) — one buffered event each — so the indexer's
 * constant-memory path survives. Past `LAZY_OPEN_FILES` subagents, open files
 * are bounded by how many agents overlap in time rather than by their number. Events keep their within-file order regardless
 * of whether a file's own timestamps are monotonic. Coverage is summed across
 * every file and returned the same way `streamSessionEvents` returns it.
 *
 * A tree with no `parent` is read from its subagent transcripts alone: the
 * session's main transcript was deleted and only its subagent work survives,
 * which is real spend that would otherwise be invisible.
 */
export async function* streamSessionTree(
  tree: SessionTree,
  onError?: (error: ParseError) => void,
): AsyncGenerator<SessionEvent, ParseCoverage> {
  const coverage = newCoverage();

  const cursors: Cursor[] = [
    // The parent leads so merge ties resolve toward the main chain, and is the
    // one file whose unreadability is worth failing over.
    ...(tree.parent === undefined ? [] : [{ path: tree.parent, tolerant: false }]),
    ...tree.subagents.map((path) => ({ path, tolerant: true })),
  ].map(({ path, tolerant }): Cursor => {
    const partial = newCoverage();
    return {
      path,
      onError,
      tolerant,
      partial,
      iter: streamSessionEvents(path, stampPath(path, onError), partial),
      key: "",
    };
  });
  if (cursors.length === 0) return coverage;

  // Closing this generator early (an aborted analysis) must close every child.
  // Without the `finally`, `.return()` stops here and the child generators stay
  // suspended forever — plain generator semantics, verified: zero children run
  // their cleanup. `analyzeSessionStream` calls `.return()` precisely so a
  // failing analysis releases its readers, and the single-file path already
  // honors that (its `for await` closes `readLines`); this makes the tree path
  // honor the same contract. Bun's file streams do not appear to hold a
  // descriptor open across this, so it is a correctness/hygiene fix rather than
  // a fix for an observed leak.
  try {
    if (tree.subagents.length > LAZY_OPEN_FILES) {
      for (let i = 0; i < cursors.length; i += LAZY_OPEN_FILES) {
        await Promise.all(
          cursors.slice(i, i + LAZY_OPEN_FILES).map(async (cursor) => {
            const first = cursor.tolerant ? await firstTimestamp(cursor.path) : undefined;
            if (first === undefined) return advance(cursor);
            cursor.key = first;
            cursor.unopened = true;
          }),
        );
      }
    } else {
      await Promise.all(cursors.map(advance));
    }

    for (;;) {
      // Linear scan rather than a heap: a session has a handful of subagent
      // files, so the constant factor beats the bookkeeping. Ties resolve to the
      // earliest path, which puts the parent's events first.
      let pick: Cursor | undefined;
      for (const cursor of cursors) {
        if (!cursor.event && !cursor.unopened) continue;
        if (!pick || cursor.key < pick.key) pick = cursor;
      }
      if (!pick) break;
      if (pick.unopened) {
        await advance(pick);
        continue;
      }
      if (!pick.event) break;
      const event = pick.event;
      await advance(pick);
      yield event;
    }
  } finally {
    await Promise.all(cursors.map((c) => c.iter.return?.(coverage)));
  }

  for (const cursor of cursors) {
    if (!cursor.coverage) continue;
    coverage.lines += cursor.coverage.lines;
    coverage.parseErrors += cursor.coverage.parseErrors;
    coverage.unknownEvents += cursor.coverage.unknownEvents;
    coverage.bookkeepingEvents += cursor.coverage.bookkeepingEvents;
  }
  return coverage;
}

/**
 * Array counterpart of `streamSessionTree` for the interactive consumers (CLI
 * `analyze`/`doctor`, the web API, the TUI) that render a full transcript.
 */
export async function parseSessionTree(tree: SessionTree): Promise<ParseResult> {
  const events: SessionEvent[] = [];
  const errors: ParseError[] = [];
  const iter = streamSessionTree(tree, (error) => errors.push(error));
  let next = await iter.next();
  while (!next.done) {
    events.push(next.value);
    next = await iter.next();
  }
  return { events, errors, coverage: next.value };
}

/** Read and parse a session JSONL file from disk, streaming it line by line. */
export async function parseSessionFile(path: string): Promise<ParseResult> {
  const events: SessionEvent[] = [];
  const errors: ParseError[] = [];
  const coverage = newCoverage();
  let line = 0;
  for await (const raw of readLines(path)) {
    const outcome = parseLineOutcome(raw, ++line);
    countLine(coverage, outcome);
    if (outcome.event) events.push(outcome.event);
    if (outcome.error) errors.push(outcome.error);
  }
  return { events, errors, coverage };
}
