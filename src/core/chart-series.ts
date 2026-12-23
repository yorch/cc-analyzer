/**
 * Chart series derived from a detail-mode `SessionAnalysis` — the shared
 * numbers behind the session charts in both the TUI and the web SPA, so the
 * two renderers cannot drift. Bun-free on purpose (like `stats-types.ts`):
 * the web client imports these builders directly.
 *
 * All builders walk `analysis.turns`, so they return empty series for an
 * aggregate-mode analysis (the indexer path). API calls logged before the
 * first genuine prompt belong to no turn and are not charted — matching the
 * per-turn views, though session totals do include them.
 */

import type { Compaction, IdlePeriod, SessionAnalysis, SidechainBurst } from "./analyze.ts";
import { formatCount } from "./format-shared.ts";
import { cacheTokens, ioTokens, isEmptyCall, promptTokens } from "./pricing.ts";
import { emptyRecord, ownValue } from "./records.ts";

/**
 * A session's *own* compaction: not a subagent's (which compacted its own
 * context window) and not an inherited boundary (copied from the parent
 * session at a continuation-file start). The single rule shared by the
 * indexer's `compactions` column, the rollups, the chart markers, and both
 * frontends' labels — so counts can never disagree across surfaces.
 */
export const isOwnCompaction = (c: Compaction): boolean => !c.isSidechain && !c.inherited;

export interface CompactionBreakdown {
  /** The session's own main-chain compactions, in session order. */
  own: Compaction[];
  /** Own compactions per trigger ("auto" / "manual" / "unknown"). */
  triggers: Record<string, number>;
  /** Compactions inside subagent transcripts. */
  sidechain: number;
  /** Boundaries inherited from the parent session (continuation files). */
  inherited: number;
}

/**
 * Drop compaction records whose `uuid` was already seen. Copied session files
 * (and continuation edge cases) land the same boundary event in several rows;
 * the uuid is its stable identity, so cross-row rollups filter through one
 * shared `seen` set before summarizing. Uuid-less records (older files)
 * cannot dedupe and always pass.
 */
export function dedupeCompactions(compactions: Compaction[], seen: Set<string>): Compaction[] {
  return compactions.filter((c) => {
    if (!c.uuid) return true;
    if (seen.has(c.uuid)) return false;
    seen.add(c.uuid);
    return true;
  });
}

/** Percentage of a context window used, rounded to whole percent. */
export const pctOfLimit = (tokens: number, limit: number): number =>
  Math.round((tokens / limit) * 100);

/**
 * One part's share of a session total, as a 0..1 fraction — the ONE guarded
 * division behind every "18% of session" label. A $0 session is not a defect
 * (a cached-out run, an unpriced model, a session that only read), and every
 * one of these surfaces would otherwise print `NaN%`, so an empty total reads
 * as a 0 share rather than as an error.
 */
export const shareOf = (value: number, total: number): number => (total > 0 ? value / total : 0);

/**
 * Running share of `total` down a list of values — the cumulative column that
 * lets "these 5 turns are 61% of the spend" be read straight off a ranked
 * table, and the Pareto curve over a cost-ranked bar chart.
 *
 * The reading is only meaningful when the values are already in the order the
 * reader sees them (descending, for a Pareto), which is the caller's business:
 * this helper deliberately does not sort, because the render site owns both
 * the ordering and the decision to show a cumulative column at all.
 */
export function cumulativeShares(values: number[], total: number): number[] {
  let running = 0;
  return values.map((value) => {
    running += value;
    return shareOf(running, total);
  });
}

/** Split a session's compaction records the one canonical way. */
export function summarizeCompactions(compactions: Compaction[]): CompactionBreakdown {
  const own: Compaction[] = [];
  const triggers = emptyRecord<number>();
  let sidechain = 0;
  let inherited = 0;
  for (const c of compactions) {
    if (c.isSidechain) sidechain += 1;
    else if (c.inherited) inherited += 1;
    else {
      own.push(c);
      const trigger = c.trigger ?? "unknown";
      triggers[trigger] = (triggers[trigger] ?? 0) + 1;
    }
  }
  return { own, triggers, sidechain, inherited };
}

export interface ContextPoint {
  /** Epoch ms of the call, when timestamped. */
  ms?: number;
  turnIndex: number;
  model?: string;
  /** Prompt-side context of this call: input + cache read + cache write. */
  contextTokens: number;
  /** How much of that context was served from cache. */
  cachedTokens: number;
  outputTokens: number;
  cost: number;
}

export interface ContextMarker {
  /** Index of the first call after the compaction (may equal the series
   * length when the compaction closed the session). */
  pos: number;
  compaction: Compaction;
  /** The first timed call after the compaction. Not always `points[pos]`: the
   * drawn position may sit on an untimed call that predates it. */
  after?: ContextPoint;
  /** Context tokens the compaction reclaimed: `preTokens` minus the first
   * post-compaction call's context. Undefined when either side is unknown
   * (no preTokens on older files, or the compaction closed the session), and
   * clamped at 0 — a bigger post-compaction prompt is growth, not negative
   * reclamation. */
  reclaimed?: number;
}

export interface ContextSeries {
  points: ContextPoint[];
  /** Own compactions with a mappable position; sidechain/inherited ones and
   * timestamp-less ones stay in `analysis.compactions` but are not placed. */
  markers: ContextMarker[];
  peakTokens: number;
  /** Largest known context-window size across the charted models — the limit
   * line and the "% of window" denominator, single-sourced here for both
   * frontends. Undefined when pricing knew none of them, or when the peak
   * exceeds it by enough that the limit is evidently wrong for this session
   * (e.g. a 1M-context beta priced by the family heuristic's 200k entry). */
  contextLimit?: number;
}

/**
 * Context-window fill per main-chain API call — the sawtooth. Sidechain calls
 * run in their own context windows, so mixing them in would fake collapses;
 * they're excluded here and charted via the burn series instead. So are error
 * stubs (`isEmptyCall`), which would drop the line to zero and back.
 */
export function buildContextSeries(analysis: SessionAnalysis): ContextSeries {
  const points: ContextPoint[] = [];
  let peakTokens = 0;
  let contextLimit: number | undefined;
  for (const turn of analysis.turns) {
    for (const call of turn.apiCalls) {
      if (call.isSidechain || isEmptyCall(call.tokens)) continue;
      const t = call.tokens;
      const contextTokens = promptTokens(t);
      const ms = call.timestamp ? Date.parse(call.timestamp) : Number.NaN;
      const limit = call.model ? ownValue(analysis.models, call.model)?.contextLimit : undefined;
      points.push({
        ms: Number.isNaN(ms) ? undefined : ms,
        turnIndex: turn.index,
        model: call.model,
        contextTokens,
        cachedTokens: t.cacheReadTokens,
        outputTokens: t.outputTokens,
        cost: call.cost.total,
      });
      if (contextTokens > peakTokens) peakTokens = contextTokens;
      if (limit && (contextLimit === undefined || limit > contextLimit)) contextLimit = limit;
    }
  }
  // A peak meaningfully above the "limit" means the limit is wrong for this
  // session (a bigger-window variant priced by the family heuristic) — drop
  // it rather than render an impossible ">100% of window". Slight overshoot
  // is real: the overflowing call itself can exceed the window briefly.
  if (contextLimit !== undefined && peakTokens > contextLimit * 1.1) contextLimit = undefined;

  const markers: ContextMarker[] = [];
  if (points.length === 0) return { points, markers, peakTokens, contextLimit };
  // Own, timestamped compactions only (see isOwnCompaction), sorted by time so
  // one cursor pass over the (stream-ordered) points places every marker.
  const timed = summarizeCompactions(analysis.compactions)
    .own.map((compaction) => ({
      compaction,
      ms: compaction.timestamp ? Date.parse(compaction.timestamp) : Number.NaN,
    }))
    .filter((c) => !Number.isNaN(c.ms))
    .sort((a, b) => a.ms - b.ms);
  let cursor = 0;
  let floor = 0;
  for (const { compaction, ms } of timed) {
    // A call stamped in the same millisecond came first: its timestamp is when its
    // response was logged, and no response arrives within a millisecond.
    cursor = advanceToTime(points, cursor, ms + 1);
    const pos = markerPosition(points, cursor, floor);
    floor = pos;
    // Draw at the shifted `pos`, but measure from the timed anchor: `pos` may
    // sit on an untimed call that predates the compaction.
    const after = points[cursor];
    const reclaimed =
      compaction.preTokens !== undefined && after !== undefined
        ? Math.max(0, compaction.preTokens - after.contextTokens)
        : undefined;
    markers.push({
      pos,
      compaction,
      ...(after ? { after } : {}),
      ...(reclaimed !== undefined ? { reclaimed } : {}),
    });
  }
  return { points, markers, peakTokens, contextLimit };
}

/**
 * How much runway is left, extrapolated linearly from the calls since the last
 * compaction (or the whole session when it never compacted): up to the level
 * where this session was compacted automatically before, else up to the full
 * window, which such a session never reaches. Undefined when the window size is unknown, the open segment has
 * fewer than three calls (no trend to read), or the context is flat/shrinking.
 * A projection, not a promise — one big paste or subagent digest breaks it.
 */
export interface HeadroomProjection {
  /** Net context growth per main-chain call over the open segment. */
  perCallTokens: number;
  /** Estimated calls until `limit` is reached at that pace. */
  callsToLimit: number;
  /** Context tokens the projection runs up to. */
  limit: number;
  /** Is `limit` the observed automatic-compaction level, not the window? */
  toCompaction: boolean;
}

/** The context size this session's automatic compactions happened at (their
 * median), when any recorded one. */
function autoCompactLevel(markers: ContextMarker[]): number | undefined {
  const levels = markers
    .filter((m) => m.compaction.trigger === "auto" && (m.compaction.preTokens ?? 0) > 0)
    .map((m) => m.compaction.preTokens as number)
    .sort((a, b) => a - b);
  return levels[Math.floor(levels.length / 2)];
}

/** What a projection counts down to: "~12 calls to …". */
export const headroomTarget = (h: HeadroomProjection, count = formatCount): string =>
  h.toCompaction ? `automatic compaction at ~${count(h.limit)}` : "window";

export function projectHeadroom(ctx: ContextSeries): HeadroomProjection | undefined {
  const { points, markers, contextLimit } = ctx;
  if (!contextLimit) return undefined;
  // Index math, not slice — the open segment can be the whole (large) series.
  const start = markers[markers.length - 1]?.pos ?? 0;
  const len = points.length - start;
  const first = points[start];
  const last = points[points.length - 1];
  if (len < 3 || !first || !last) return undefined;
  const perCallTokens = (last.contextTokens - first.contextTokens) / (len - 1);
  if (perCallTokens <= 0) return undefined;
  const level = autoCompactLevel(markers);
  // Past the level already, it no longer says when the next one comes.
  const toCompaction = level !== undefined && level < contextLimit && level > last.contextTokens;
  const limit = toCompaction ? level : contextLimit;
  return {
    perCallTokens,
    callsToLimit: Math.max(0, Math.ceil((limit - last.contextTokens) / perCallTokens)),
    limit,
    toCompaction,
  };
}

/**
 * One main-chain API call's contribution to context growth: how much bigger
 * the *next* call's prompt was than this call's prompt plus its own output —
 * i.e. the payload that entered the context between the two, attributable to
 * the steps this call issued.
 */
export interface ContextGrowthEntry {
  turnIndex: number;
  /** Position of the issuing call within its turn's `apiCalls` — the join key
   * every render site already has (they all iterate that array). */
  callIndex: number;
  /** Tokens that entered the context after this call. Always > 0: a flat or
   * shrinking prompt means nothing entered, which is not an observation. */
  deltaTokens: number;
  /** Share of everything this series attributes (0..1). */
  share: number;
  /** Labels of the operation steps this call issued — what plausibly carried
   * the payload ("Read", "Bash"). Narration and thinking are not operations
   * and are excluded, matching `TurnPoint.kindCounts`. */
  steps: string[];
}

export interface ContextGrowthSeries {
  /** Positive deltas in session order. */
  entries: ContextGrowthEntry[];
  /** Σ of the deltas — the denominator behind every `share`. */
  totalTokens: number;
  /** Call pairs skipped because a compaction landed between them. A compaction
   * resets the window, so the "growth" across it is a demolition, not a
   * payload; surfacing the count keeps the omission visible instead of silent. */
  skippedAcrossCompactions: number;
}

/**
 * An entry at or above this share of the session's attributed growth is worth
 * pointing at. A tenth is deliberately low: the interesting finding is usually
 * "one `Read` is 40% of everything that entered the context", and a threshold
 * tuned to catch only that would stay silent on the equally actionable case of
 * five tool results at 12% each.
 */
export const CONTEXT_GROWTH_FLAG_SHARE = 0.1;

/** So is one this big whatever its share: a tenth of a 200K window in one step,
 * which a long session would otherwise hide at 2% of its total growth. */
export const CONTEXT_GROWTH_FLAG_TOKENS = 20_000;

/** The one "is this a large context addition" predicate. */
export const isLargeGrowth = (e: ContextGrowthEntry): boolean =>
  e.share >= CONTEXT_GROWTH_FLAG_SHARE || e.deltaTokens >= CONTEXT_GROWTH_FLAG_TOKENS;

/** The session's biggest additions, largest first. By size alone: a small
 * session's biggest step is a large share of very little. */
export function largestGrowth(growth: ContextGrowthSeries, limit: number): ContextGrowthEntry[] {
  return growth.entries
    .filter((e) => e.deltaTokens >= CONTEXT_GROWTH_FLAG_TOKENS)
    .sort((a, b) => b.deltaTokens - a.deltaTokens)
    .slice(0, limit);
}

/**
 * Attribute context growth to the calls that caused it.
 *
 * Main-chain call N+1's prompt side is, near enough, call N's prompt side plus
 * call N's output plus whatever tool results landed between them, so
 *
 *     delta = promptTokens(N+1) − promptTokens(N) − outputTokens(N)
 *
 * is the payload that entered the context, and it belongs to the steps call N
 * issued. That is what turns a context chart into the sentence a reader wants:
 * "this `Read` added 47k tokens to the context".
 *
 * Three deliberate limits:
 * - **Main chain only.** Sidechains run in their own context windows, the same
 *   rule `buildContextSeries` follows; mixing them in would fake both growth
 *   and collapse.
 * - **Compactions break the chain.** A boundary between two calls resets the
 *   window, so the pair is skipped (and counted) rather than reported as a
 *   large negative or, worse, clamped to a meaningless zero.
 * - **No dollar figure.** `Δtokens × remaining calls × cache-read rate` looks
 *   like the obvious next step and is not: cache TTL expiry and later
 *   compactions both break the multiplication. A token delta is an
 *   observation; a carried-cost dollar would be a fragile model. See
 *   `CONTEXT_GROWTH_CAVEAT`, which every render site prints verbatim.
 */
export function buildContextGrowth(analysis: SessionAnalysis): ContextGrowthSeries {
  // The session's own, timestamped compactions — the same set the context
  // chart marks, so "where the window reset" means one thing across surfaces.
  const boundaries = summarizeCompactions(analysis.compactions)
    .own.map((c) => (c.timestamp ? Date.parse(c.timestamp) : Number.NaN))
    .filter((ms) => !Number.isNaN(ms))
    .sort((a, b) => a - b);

  interface Issued {
    turnIndex: number;
    callIndex: number;
    promptTokens: number;
    outputTokens: number;
    steps: string[];
    ms?: number;
  }

  // Shares need the final total, so deltas accumulate first and the shares
  // are derived in one pass at the end.
  const raw: Omit<ContextGrowthEntry, "share">[] = [];
  let previous: Issued | undefined;
  let totalTokens = 0;
  let skippedAcrossCompactions = 0;

  for (const turn of analysis.turns) {
    for (const [callIndex, call] of turn.apiCalls.entries()) {
      if (call.isSidechain || isEmptyCall(call.tokens)) continue;
      const parsed = call.timestamp ? Date.parse(call.timestamp) : Number.NaN;
      const current: Issued = {
        turnIndex: turn.index,
        callIndex,
        promptTokens: promptTokens(call.tokens),
        outputTokens: call.tokens.outputTokens,
        steps: call.steps
          .filter((step) => step.kind !== "note" && step.kind !== "thinking")
          .map((step) => step.label),
        ...(Number.isNaN(parsed) ? {} : { ms: parsed }),
      };
      const prev = previous;
      previous = current;
      if (!prev) continue;
      const from = prev.ms;
      const to = current.ms;
      // Untimed calls cannot be placed against a boundary; treating that as
      // "no compaction" is the safe default — the delta is still real, and a
      // spurious skip would hide a genuine contributor.
      if (
        from !== undefined &&
        to !== undefined &&
        // Same tie rule as the chart's markers: a call in the boundary's own
        // millisecond came before it.
        boundaries.some((ms) => ms >= from && ms < to)
      ) {
        skippedAcrossCompactions += 1;
        continue;
      }
      const deltaTokens = current.promptTokens - prev.promptTokens - prev.outputTokens;
      if (deltaTokens <= 0) continue;
      totalTokens += deltaTokens;
      raw.push({
        turnIndex: prev.turnIndex,
        callIndex: prev.callIndex,
        deltaTokens,
        steps: prev.steps,
      });
    }
  }

  return {
    entries: raw.map((e) => ({ ...e, share: shareOf(e.deltaTokens, totalTokens) })),
    totalTokens,
    skippedAcrossCompactions,
  };
}

/** One call's cache split (derived from the context series' points). */
export interface CachePoint {
  ms?: number;
  turnIndex: number;
  /** Prompt-side tokens served from cache. */
  cached: number;
  /** Prompt-side tokens NOT served from cache (input + both cache writes). */
  fresh: number;
  /** cached / (cached + fresh), whole percent; 0 for an empty prompt side. */
  hitPct: number;
}

export interface CacheSeries {
  points: CachePoint[];
  /** Token-weighted cache hit rate across the whole session, whole percent. */
  hitPct: number;
  /** Calls whose prompt side had tokens but read nothing from cache — cold
   * starts (session open, cache expiry after an idle gap). */
  coldCalls: number;
}

/**
 * Cache efficiency per main-chain API call — where "most of the money hides".
 * Derived from `buildContextSeries`' points so the two charts describe the
 * same calls in the same order.
 */
export function buildCacheSeries(ctx: ContextSeries): CacheSeries {
  let cachedSum = 0;
  let contextSum = 0;
  let coldCalls = 0;
  const points = ctx.points.map((p) => {
    const fresh = p.contextTokens - p.cachedTokens;
    cachedSum += p.cachedTokens;
    contextSum += p.contextTokens;
    if (p.contextTokens > 0 && p.cachedTokens === 0) coldCalls += 1;
    return {
      ms: p.ms,
      turnIndex: p.turnIndex,
      cached: p.cachedTokens,
      fresh,
      // The one shared rounding policy for "percent of a token total".
      hitPct: p.contextTokens > 0 ? pctOfLimit(p.cachedTokens, p.contextTokens) : 0,
    };
  });
  return {
    points,
    hitPct: contextSum > 0 ? pctOfLimit(cachedSum, contextSum) : 0,
    coldCalls,
  };
}

/** The session's main-chain cache hit rate, for a headline: the number its cache
 * chart shows. Undefined without a main-chain call. */
export function cacheHitPct(analysis: SessionAnalysis): number | undefined {
  const ctx = buildContextSeries(analysis);
  return ctx.points.length > 0 ? buildCacheSeries(ctx).hitPct : undefined;
}

export interface BurnPoint {
  ms?: number;
  /** Cumulative cost across all calls up to and including this one. */
  cost: number;
  /** Cumulative sidechain (subagent) cost. */
  sidechainCost: number;
  /** This call's own cost (the delta). */
  callCost: number;
  isSidechain: boolean;
}

/**
 * Cumulative cost over every API call (main + sidechain), ordered by
 * timestamp so interleaved subagent bursts land where they happened;
 * a timestamp-less call inherits its predecessor's timestamp, keeping it
 * anchored at its stored position instead of sorting on a bogus key.
 */
export function buildBurnSeries(analysis: SessionAnalysis): BurnPoint[] {
  const calls = analysis.turns.flatMap((turn) => turn.apiCalls);
  let lastMs = Number.NEGATIVE_INFINITY;
  const timed = calls.map((call, i) => {
    const parsed = call.timestamp ? Date.parse(call.timestamp) : Number.NaN;
    const ms = Number.isNaN(parsed) ? undefined : parsed;
    if (ms !== undefined) lastMs = ms;
    return { call, i, ms, sortMs: ms ?? lastMs };
  });
  // Explicit comparisons: two -Infinity sort keys (leading untimed calls)
  // must tie cleanly on stored order, and Infinity − Infinity is NaN.
  timed.sort((a, b) => (a.sortMs < b.sortMs ? -1 : a.sortMs > b.sortMs ? 1 : a.i - b.i));

  let cost = 0;
  let sidechainCost = 0;
  return timed.map(({ call, ms }) => {
    cost += call.cost.total;
    if (call.isSidechain) sidechainCost += call.cost.total;
    return {
      ms,
      cost,
      sidechainCost,
      callCost: call.cost.total,
      isSidechain: call.isSidechain,
    };
  });
}

/** One of the analyzer's idle periods, mapped onto the burn-series call axis. */
export interface BurnGap {
  /** Index of the first call at-or-after the gap's end (may equal the series
   * length when the session went idle after its last call). */
  pos: number;
  durationMs: number;
}

/**
 * Index of the first TIMED point at or after `ms` (points.length when none),
 * scanning from `from`. Untimed points carry no time evidence, so they never
 * decide where the scan stops.
 */
function advanceToTime(points: { ms?: number }[], from: number, ms: number): number {
  let i = from;
  while (i < points.length) {
    const pms = points[i]?.ms;
    if (pms !== undefined && pms >= ms) break;
    i++;
  }
  return i;
}

/**
 * Where a marker anchored at timed index `at` is drawn: an untimed run
 * directly before that point sits between the last earlier timed point and
 * it, so the marker goes before the run rather than being pushed past points
 * that may belong after it. Never moves left of `floor` (the previous
 * marker), so markers stay ordered.
 */
function markerPosition(points: { ms?: number }[], at: number, floor: number): number {
  let pos = at;
  while (pos > floor && points[pos - 1]?.ms === undefined) pos--;
  return pos;
}

/**
 * The analyzer's `idlePeriods` placed on a burn series — where "6h wall,
 * 40min active" hides. The periods come from `analyze.ts` (gaps between ALL
 * event timestamps, > `ACTIVE_GAP_MS`), so a chart's "idle" total is exactly
 * `durationMs − activeMs` and can never contradict the active-time vitals —
 * a long-running tool whose result event lands mid-gap is active, not idle.
 */
export function buildGapMarkers(points: BurnPoint[], idlePeriods: IdlePeriod[]): BurnGap[] {
  // One cursor pass: points are time-ordered (buildBurnSeries sorts) and so
  // are the idle periods.
  let cursor = 0;
  let floor = 0;
  return idlePeriods.map((idle) => {
    cursor = advanceToTime(points, cursor, idle.startMs + idle.durationMs);
    const pos = markerPosition(points, cursor, floor);
    floor = pos;
    return { pos, durationMs: idle.durationMs };
  });
}

/**
 * A turn's attention signals, as short labels — the ONE definition of "this
 * turn is worth flagging", shared by the web tooltips/marks, the TUI ▲ row,
 * and anything else that renders per-turn churn. A turn is flagged iff this
 * returns a non-empty array.
 */
export function turnFlags(t: TurnPoint): string[] {
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const flags: string[] = [];
  if (t.interrupted) flags.push("interrupted");
  if (t.correction) flags.push("correction prompt");
  // Running a failing test again is already named by "failing tests".
  const retries = t.retries - Math.min(t.testRetries, t.testFailures);
  if (retries > 0) flags.push(plural(retries, "retry", "retries"));
  if (t.testFailures > 0) flags.push(plural(t.testFailures, "failing test", "failing tests"));
  if (t.redundantReads > 0)
    flags.push(plural(t.redundantReads, "redundant read", "redundant reads"));
  // A failing test run is also a call that returned an error; it is named above.
  const errors = t.toolErrors - t.testFailures;
  const other = t.testFailures > 0 ? "other " : "";
  if (errors > 0) flags.push(plural(errors, `${other}tool error`, `${other}tool errors`));
  return flags;
}

export type TurnCostShapeKind = "subagent" | "cache-churn" | "generation" | "long-context";

/** What a turn's cost is *made of* — see `turnCostShape`. */
export interface TurnCostShape {
  kind: TurnCostShapeKind;
  /** Two words, for a table column. */
  label: string;
  /** One sentence naming the evidence behind the label. */
  detail: string;
}

// Thresholds. Each is a share of the turn's own cost, so they are scale-free:
// a $0.02 turn and a $4 turn are classified by the same rule. Written as
// named constants because the rationale is the load-bearing part, exactly as
// `portfolio-diagnostics.ts` does for its rules.
//
// A clear majority, not a bare one (0.5). The four token categories split the
// bill four ways, so a sidechain share above 0.5 is already "more than all
// main-chain work put together"; 0.6 keeps the label off turns where the main
// chain did comparable work and the burst merely tipped the total.
const SHAPE_SIDECHAIN_SHARE = 0.6;
// Cache writes cost ~1.25x the input rate and, in a healthy turn, happen once:
// the prefix is written and every later call reads it back cheaply. A majority
// of the bill going to writes means the prefix kept changing under the turn —
// each call paid to re-establish a cache the next one invalidated.
const SHAPE_CACHE_WRITE_SHARE = 0.5;
// Output is the priciest category per token (5x input on Anthropic's tiers)
// but a turn emits far fewer output tokens than it re-reads context tokens, so
// output is normally a thin slice. A third of the bill means the model was
// genuinely writing at length — a large file, a long plan — not looping.
const SHAPE_OUTPUT_SHARE = 0.35;
// Cache-read dominance on its own is the *healthy* shape and says nothing, so
// this rule needs the second half: many round trips over the same big context.
// Six is where "a couple of tool calls" stops being a fair description — the
// same prompt has now been re-read at least six times, which is exactly what
// makes a large context expensive even when every read hits cache.
const SHAPE_CACHE_READ_SHARE = 0.5;
const SHAPE_LONG_CONTEXT_CALLS = 6;

/**
 * WHY this turn was expensive, as one named shape — the cost-composition
 * counterpart to `turnFlags`, and like it the single definition every render
 * site shares (web Turns rows and the per-turn bar tooltip, the CLI turns
 * table, the TUI turns detail) so the reading cannot drift between surfaces.
 *
 * A pure function of `TurnPoint`, and deliberately returns `undefined` rather
 * than a "mixed" bucket when no component dominates: most turns have no shape
 * worth naming, and inventing a label for them would bury the ones that do.
 * Rules are checked most-specific-first, so a subagent burst is named as one
 * even though its own cost is also cache-heavy.
 */
export function turnCostShape(t: TurnPoint): TurnCostShape | undefined {
  if (t.cost <= 0) return undefined;
  const share = (part: number) => part / t.cost;
  if (share(t.costSidechain) >= SHAPE_SIDECHAIN_SHARE) {
    return {
      kind: "subagent",
      label: "subagent",
      detail: `subagent burst — ${Math.round(share(t.costSidechain) * 100)}% of this turn's cost ran in subagents`,
    };
  }
  // Writing new content is the healthy shape however often it happens; churn
  // needs a call that wrote again what was already cached.
  if (share(t.costCacheWrite) >= SHAPE_CACHE_WRITE_SHARE && t.cacheRewrites > 0) {
    return {
      kind: "cache-churn",
      label: "cache churn",
      detail: `context churn — the cache was rewritten ${t.cacheRewrites} time${
        t.cacheRewrites === 1 ? "" : "s"
      } in this turn`,
    };
  }
  if (share(t.costOutput) >= SHAPE_OUTPUT_SHARE) {
    return {
      kind: "generation",
      label: "generation",
      detail: `long generation — ${Math.round(share(t.costOutput) * 100)}% of this turn's cost is output tokens`,
    };
  }
  if (share(t.costCacheRead) >= SHAPE_CACHE_READ_SHARE && t.apiCalls >= SHAPE_LONG_CONTEXT_CALLS) {
    return {
      kind: "long-context",
      label: "long context",
      detail: `long context, many round trips — ${t.apiCalls} calls re-reading a large cached prompt`,
    };
  }
  return undefined;
}

/** One subagent type's summed burst spend (see `groupSidechainBursts`). */
export interface SubagentTypeRow {
  /** Best-effort type, with unmatched bursts folded into "(unmatched)". */
  type: string;
  bursts: number;
  apiCalls: number;
  cost: number;
}

/** Fold bursts into a per-type rollup, ranked by cost — the one grouping rule
 * (label, fold, ordering) for every "what did the `finder` subagent cost this
 * session" surface. */
export function groupSidechainBursts(bursts: SidechainBurst[]): SubagentTypeRow[] {
  const byType = new Map<string, SubagentTypeRow>();
  for (const burst of bursts) {
    const type = burst.subagentType ?? "(unmatched)";
    const row = byType.get(type) ?? { type, bursts: 0, apiCalls: 0, cost: 0 };
    row.bursts += 1;
    row.apiCalls += burst.apiCalls;
    row.cost += burst.cost;
    byType.set(type, row);
  }
  return [...byType.values()].sort((a, b) => b.cost - a.cost || b.apiCalls - a.apiCalls);
}

/**
 * How a burst list's `subagentType`s were arrived at — the note every render
 * site prints verbatim under a burst table.
 *
 * Which one applies is a property of the data, not of the surface: the
 * per-session `subagents/` layout names an agent outright, while the older
 * inline layout can only match spawn prompts. A session can hold both, and
 * claiming "best-effort" over exactly-named rows (or the reverse) would
 * misdescribe the numbers, so the note is derived rather than hardcoded.
 * Returns undefined when nothing is named and there is nothing to caveat.
 */
export function burstAttributionNote(bursts: SidechainBurst[]): string | undefined {
  if (bursts.length === 0) return undefined;
  const named = bursts.filter((b) => b.subagentType !== undefined);
  // Nothing named is the case that most needs explaining, not the one to stay
  // silent about: about a quarter of subagent transcripts ship no `.meta.json`
  // (Claude Code's own compaction agents among them), and a table of
  // "(unmatched)" rows with no note reads as a defect rather than as absent
  // metadata.
  if (named.length === 0) {
    return bursts.every((b) => b.agentId !== undefined)
      ? "These subagents ship no type metadata, so they are shown unnamed rather than guessed."
      : "Types are matched best-effort from spawn prompts; none of these could be matched.";
  }
  const exact = named.filter((b) => b.agentId !== undefined).length;
  if (exact === named.length) return "Types are read from each subagent's own metadata.";
  if (exact === 0) return "Types are matched best-effort from spawn prompts.";
  return "Types are read from subagent metadata where available, else matched best-effort from spawn prompts.";
}

export interface TurnPoint {
  index: number;
  cost: number;
  /** The four priced cost categories, for the stacked composition bars. */
  costInput: number;
  costOutput: number;
  costCacheWrite: number;
  costCacheRead: number;
  /** The part of `cost` that ran on sidechains (subagent calls). The four
   * categories above split the turn's bill by token type; this splits the same
   * bill by *who spent it*, which is what lets `turnCostShape` name a subagent
   * burst without reaching back into `Turn.apiCalls`. */
  costSidechain: number;
  ioTokens: number;
  cacheTokens: number;
  apiCalls: number;
  /** Calls in this turn that wrote an already cached prefix again
   * (`ApiCall.cacheRewrite`), never the ones that cached new content. */
  cacheRewrites: number;
  mainApiCalls: number;
  /** Wall-clock span of the turn, when both ends are timestamped. */
  wallMs?: number;
  /** Operation steps per kind (run/read/edit/search/…) — narration and
   * thinking steps are not operations and are excluded. */
  kindCounts: Record<string, number>;
  /** Operation steps whose tool_result was an error. */
  toolErrors: number;
  /** Per-turn positions of the session-level signals (see `Turn`). */
  interrupted: boolean;
  correction: boolean;
  retries: number;
  testRetries: number;
  testFailures: number;
  redundantReads: number;
  /** Short prompt preview for tooltips/labels. */
  prompt: string;
}

/** Per-turn cost/token/call series (bar-chart shaped). */
export function buildTurnSeries(analysis: SessionAnalysis): TurnPoint[] {
  return analysis.turns.map((turn) => {
    const kindCounts: Record<string, number> = {};
    let toolErrors = 0;
    let costSidechain = 0;
    let cacheRewrites = 0;
    for (const call of turn.apiCalls) {
      if (call.isSidechain) costSidechain += call.cost.total;
      if (call.cacheRewrite) cacheRewrites += 1;
      for (const step of call.steps) {
        if (step.kind === "note" || step.kind === "thinking") continue;
        kindCounts[step.kind] = (kindCounts[step.kind] ?? 0) + 1;
        if (step.status === "error") toolErrors += 1;
      }
    }
    const startMs = turn.startTime ? Date.parse(turn.startTime) : Number.NaN;
    const endMs = turn.endTime ? Date.parse(turn.endTime) : Number.NaN;
    const wallMs = Number.isNaN(startMs) || Number.isNaN(endMs) ? undefined : endMs - startMs;
    return {
      index: turn.index,
      cost: turn.cost.total,
      costInput: turn.cost.input,
      costOutput: turn.cost.output,
      costCacheWrite: turn.cost.cacheWrite,
      costCacheRead: turn.cost.cacheRead,
      costSidechain,
      ioTokens: ioTokens(turn.tokens),
      cacheTokens: cacheTokens(turn.tokens),
      apiCalls: turn.apiCalls.length,
      cacheRewrites,
      mainApiCalls: turn.mainApiCalls,
      ...(wallMs !== undefined ? { wallMs } : {}),
      kindCounts,
      toolErrors,
      interrupted: turn.interrupted === true,
      correction: turn.correction === true,
      retries: turn.retries,
      testRetries: turn.testRetries,
      testFailures: turn.testFailures,
      redundantReads: turn.redundantReads,
      prompt: turn.prompt.slice(0, 120),
    };
  });
}

/** One model's share of the session (for the in-session model-mix bars). */
export interface SessionModelRow {
  model: string;
  apiCalls: number;
  cost: number;
  /** Share of the summed per-model cost (0..1; 0 when nothing cost anything). */
  share: number;
}

/** The session's models ranked by cost — interesting exactly when a session
 * mixed models (an Opus main chain with Haiku subagents). */
export function modelMixRows(analysis: SessionAnalysis): SessionModelRow[] {
  const rows = Object.entries(analysis.models).map(([model, m]) => ({
    model,
    apiCalls: m.apiCalls,
    cost: m.cost.total,
  }));
  const total = rows.reduce((s, r) => s + r.cost, 0);
  return rows
    .map((r) => ({ ...r, share: total > 0 ? r.cost / total : 0 }))
    .sort((a, b) => b.cost - a.cost || b.apiCalls - a.apiCalls);
}
