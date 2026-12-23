import { describe, expect, test } from "bun:test";
import { analyzeSession } from "../../src/core/analyze.ts";
import {
  buildBurnSeries,
  buildCacheSeries,
  buildContextGrowth,
  buildContextSeries,
  buildGapMarkers,
  buildTurnSeries,
  cacheHitPct,
  cumulativeShares,
  dedupeCompactions,
  headroomTarget,
  isLargeGrowth,
  isOwnCompaction,
  largestGrowth,
  modelMixRows,
  pctOfLimit,
  projectHeadroom,
  shareOf,
  summarizeCompactions,
  type TurnPoint,
  turnCostShape,
  turnFlags,
} from "../../src/core/chart-series.ts";
import type { SessionEvent } from "../../src/core/events.ts";
import { assistantEvent, clock, promptEvent } from "../helpers/events.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";

const day = clock(2026, 7, 1, 10);
const ts = (s: number) => day(0, s);

const assistant = (
  id: string,
  second: number,
  usage: Record<string, number>,
  opts: { sidechain?: boolean } = {},
): SessionEvent =>
  assistantEvent({
    uuid: id,
    timestamp: ts(second),
    isSidechain: opts.sidechain === true,
    stopReason: "end_turn",
    usage,
  });

const prompt = (id: string, second: number, text: string): SessionEvent =>
  promptEvent(id, ts(second), text);

/** Two turns; call b runs on a sidechain; a compaction lands between c and d. */
const events: SessionEvent[] = [
  prompt("u1", 0, "first"),
  assistant("a", 5, { input_tokens: 100, output_tokens: 10 }),
  assistant("b", 6, { input_tokens: 999, output_tokens: 5 }, { sidechain: true }),
  assistant("c", 10, { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 200 }),
  {
    type: "system",
    subtype: "compact_boundary",
    timestamp: ts(12),
    compactMetadata: { trigger: "auto", preTokens: 260 },
  } as unknown as SessionEvent,
  prompt("u2", 14, "second"),
  assistant("d", 15, { input_tokens: 30, output_tokens: 10, cache_creation_input_tokens: 40 }),
];

const analysis = analyzeSession(events, pricing);

describe("buildContextSeries", () => {
  test("charts main-chain calls only, with prompt-side context tokens", () => {
    const s = buildContextSeries(analysis);
    // a, c, d — the sidechain call b runs in its own context window.
    expect(s.points).toHaveLength(3);
    expect(s.points.map((p) => p.contextTokens)).toEqual([100, 250, 70]);
    expect(s.points.map((p) => p.turnIndex)).toEqual([0, 0, 1]);
    expect(s.points[1]?.cachedTokens).toBe(200);
    expect(s.peakTokens).toBe(250);
  });

  test("maps compactions onto the first call at-or-after their timestamp", () => {
    const s = buildContextSeries(analysis);
    expect(s.markers).toHaveLength(1);
    expect(s.markers[0]?.pos).toBe(2); // call d is the first post-compaction call
    expect(s.markers[0]?.compaction.trigger).toBe("auto");
    expect(s.markers[0]?.compaction.preTokens).toBe(260);
  });

  test("a compaction after the last call maps to the series length", () => {
    const tail = analyzeSession(
      [
        prompt("u1", 0, "only"),
        assistant("a", 5, { input_tokens: 10, output_tokens: 1 }),
        {
          type: "system",
          subtype: "compact_boundary",
          timestamp: ts(30),
          compactMetadata: { trigger: "manual", preTokens: 11 },
        } as unknown as SessionEvent,
      ],
      pricing,
    );
    const s = buildContextSeries(tail);
    expect(s.markers[0]?.pos).toBe(1);
  });

  test("a subagent compaction is counted but never marked on the main chart", () => {
    const withSide = {
      ...analysis,
      compactions: [{ timestamp: ts(12), trigger: "auto", isSidechain: true }],
    };
    const s = buildContextSeries(withSide);
    expect(s.points).toHaveLength(3);
    expect(s.markers).toEqual([]);
  });

  test("empty for an aggregate-only analysis", () => {
    const s = buildContextSeries({ ...analysis, turns: [] });
    expect(s.points).toEqual([]);
    expect(s.markers).toEqual([]);
  });
});

describe("summarizeCompactions", () => {
  test("splits own/sidechain/inherited and buckets triggers, unknown included", () => {
    const b = summarizeCompactions([
      { timestamp: ts(1), trigger: "auto" },
      { timestamp: ts(2), trigger: "manual" },
      { timestamp: ts(3) }, // legacy summary-only record: trigger unknown
      { timestamp: ts(4), trigger: "auto", isSidechain: true },
      { timestamp: ts(5), inherited: true },
    ]);
    expect(b.own).toHaveLength(3);
    expect(b.triggers).toEqual({ auto: 1, manual: 1, unknown: 1 });
    expect(b.sidechain).toBe(1);
    expect(b.inherited).toBe(1);
    expect([...b.own, { isSidechain: true }, { inherited: true }].filter(isOwnCompaction)).toEqual(
      b.own,
    );
  });
});

describe("buildBurnSeries", () => {
  test("accumulates every call in timestamp order, splitting sidechain spend", () => {
    const s = buildBurnSeries(analysis);
    expect(s).toHaveLength(4);
    // Timestamp order interleaves the sidechain call between a and c.
    expect(s.map((p) => p.isSidechain)).toEqual([false, true, false, false]);
    const last = s[s.length - 1];
    expect(last?.cost).toBeCloseTo(analysis.totals.cost.total, 10);
    expect(last?.sidechainCost).toBeCloseTo(analysis.totals.sidechainCost, 10);
    // Cumulative cost is monotone.
    for (let i = 1; i < s.length; i++) {
      expect((s[i]?.cost ?? 0) >= (s[i - 1]?.cost ?? 0)).toBe(true);
    }
  });

  test("a timestamp-less call keeps its stored position", () => {
    // Middle call loses its timestamp (tolerant parser keeps such events):
    // it must stay anchored after its predecessor, not jump to the front.
    const noTs = analyzeSession(
      [
        prompt("u1", 0, "p"),
        assistant("a", 5, { input_tokens: 1, output_tokens: 1 }),
        {
          ...(assistant("b", 6, { input_tokens: 2, output_tokens: 2 }) as Record<string, unknown>),
          timestamp: undefined,
        } as unknown as SessionEvent,
        assistant("c", 10, { input_tokens: 3, output_tokens: 3 }),
      ],
      pricing,
    );
    const s = buildBurnSeries(noTs);
    // Order stays a, b, c — the untimed b sits between a and c (per-call
    // costs rise with token counts, so order is observable through them).
    expect(s.map((p) => p.ms !== undefined)).toEqual([true, false, true]);
    expect((s[0]?.callCost ?? 0) < (s[1]?.callCost ?? 0)).toBe(true);
    expect((s[1]?.callCost ?? 0) < (s[2]?.callCost ?? 0)).toBe(true);
  });
});

describe("buildTurnSeries", () => {
  test("one bar-shaped point per turn", () => {
    const s = buildTurnSeries(analysis);
    expect(s).toHaveLength(2);
    expect(s[0]?.apiCalls).toBe(3); // a, sidechain b, c
    expect(s[0]?.mainApiCalls).toBe(2);
    expect(s[0]?.prompt).toBe("first");
    expect(s[1]?.cost).toBeCloseTo(analysis.turns[1]?.cost.total ?? -1, 10);
  });
});

describe("dedupeCompactions / pctOfLimit", () => {
  test("dedupes across a shared seen-set; uuid-less records always pass", () => {
    const seen = new Set<string>();
    const rowA = dedupeCompactions(
      [{ uuid: "x", trigger: "auto" }, { uuid: "y", isSidechain: true }, { trigger: "manual" }],
      seen,
    );
    expect(rowA).toHaveLength(3);
    // A copied row: both uuid'd records (own AND sidechain) drop, uuid-less stays.
    const rowB = dedupeCompactions(
      [{ uuid: "x", trigger: "auto" }, { uuid: "y", isSidechain: true }, { trigger: "manual" }],
      seen,
    );
    expect(rowB).toEqual([{ trigger: "manual" }]);
  });

  test("pctOfLimit rounds to whole percent", () => {
    expect(pctOfLimit(158_100, 200_000)).toBe(79);
    expect(pctOfLimit(210_000, 200_000)).toBe(105);
  });
});

describe("buildContextSeries · context limit sanity", () => {
  test("drops a limit the peak wildly exceeds (wrong-window heuristic match)", () => {
    // flatPricing says 200k, but this session peaked at 750k prompt-side —
    // a bigger-window variant priced by the family heuristic. No limit line.
    const big = analyzeSession(
      [prompt("u1", 0, "p"), assistant("a", 5, { input_tokens: 750_000, output_tokens: 10 })],
      pricing,
    );
    const s = buildContextSeries(big);
    expect(s.peakTokens).toBe(750_000);
    expect(s.contextLimit).toBeUndefined();
  });

  test("keeps the limit under slight overshoot (the overflowing call itself)", () => {
    const slight = analyzeSession(
      [prompt("u1", 0, "p"), assistant("a", 5, { input_tokens: 205_000, output_tokens: 10 })],
      pricing,
    );
    expect(buildContextSeries(slight).contextLimit).toBe(200_000);
  });
});

describe("compaction reclaim annotation", () => {
  test("reclaimed = preTokens minus the first post-compaction call's context", () => {
    const s = buildContextSeries(analysis);
    // preTokens 260, call d's context is 70 → 190 reclaimed.
    expect(s.markers[0]?.reclaimed).toBe(190);
  });

  test("measures from the timed anchor even when the marker is drawn before an untimed call", () => {
    const untimed = assistantEvent({
      uuid: "x",
      timestamp: ts(8),
      stopReason: "end_turn",
      usage: { input_tokens: 240, output_tokens: 1 },
    });
    delete (untimed as { timestamp?: string }).timestamp;
    const a = analyzeSession(
      [
        prompt("u1", 0, "p"),
        assistant("a", 5, { input_tokens: 100, output_tokens: 10 }),
        untimed,
        {
          type: "system",
          subtype: "compact_boundary",
          timestamp: ts(12),
          compactMetadata: { trigger: "auto", preTokens: 260 },
        } as unknown as SessionEvent,
        prompt("u2", 14, "q"),
        assistant("d", 15, { input_tokens: 70, output_tokens: 10 }),
      ],
      pricing,
    );
    const s = buildContextSeries(a);
    expect(s.points.map((p) => p.contextTokens)).toEqual([100, 240, 70]);
    expect(s.markers[0]?.pos).toBe(1); // drawn before the untimed call
    expect(s.markers[0]?.reclaimed).toBe(190); // 260 - d's 70, not 260 - 240
  });

  test("undefined when the compaction closed the session (no call after)", () => {
    const tail = analyzeSession(
      [
        prompt("u1", 0, "only"),
        assistant("a", 5, { input_tokens: 10, output_tokens: 1 }),
        {
          type: "system",
          subtype: "compact_boundary",
          timestamp: ts(30),
          compactMetadata: { trigger: "manual", preTokens: 11 },
        } as unknown as SessionEvent,
      ],
      pricing,
    );
    expect(buildContextSeries(tail).markers[0]?.reclaimed).toBeUndefined();
  });
});

describe("buildCacheSeries", () => {
  test("splits cached vs fresh per call and weights the session hit rate", () => {
    const s = buildCacheSeries(buildContextSeries(analysis));
    expect(s.points).toHaveLength(3);
    expect(s.points.map((p) => p.cached)).toEqual([0, 200, 0]);
    expect(s.points.map((p) => p.fresh)).toEqual([100, 50, 70]);
    expect(s.points[1]?.hitPct).toBe(80);
    // Token-weighted: 200 cached of 420 context.
    expect(s.hitPct).toBe(48);
    expect(s.coldCalls).toBe(2);
  });
});

describe("cacheHitPct", () => {
  test("is the cache chart's number, and absent without a main-chain call", () => {
    const a = analyzeSession(events, pricing);
    expect(cacheHitPct(a)).toBe(buildCacheSeries(buildContextSeries(a)).hitPct);
    // 200 read of 420 prompt tokens; cached over all tokens would read higher.
    expect(cacheHitPct(a)).toBe(48);
    expect(cacheHitPct(analyzeSession([], pricing))).toBeUndefined();
  });
});

describe("turnFlags", () => {
  test("a failing test that was run again is named once", () => {
    const flags = (retries: number, testRetries: number, testFailures: number) =>
      turnFlags(point({ retries, testRetries, testFailures }));
    expect(flags(2, 2, 3)).toEqual(["3 failing tests"]);
    expect(flags(3, 2, 3)).toEqual(["1 retry", "3 failing tests"]);
    expect(flags(2, 2, 0)).toEqual(["2 retries"]);
  });
});

test("a failing test run is flagged once, and other tool errors are not lost", () => {
  const flags = (testFailures: number, toolErrors: number) =>
    turnFlags(point({ testFailures, toolErrors }));
  expect(flags(3, 3)).toEqual(["3 failing tests"]);
  expect(flags(3, 5)).toEqual(["3 failing tests", "2 other tool errors"]);
  expect(flags(1, 2)).toEqual(["1 failing test", "1 other tool error"]);
  expect(flags(0, 2)).toEqual(["2 tool errors"]);
});

describe("projectHeadroom", () => {
  const growing = analyzeSession(
    [
      prompt("u1", 0, "p"),
      assistant("a", 5, { input_tokens: 10_000, output_tokens: 1 }),
      assistant("b", 6, { input_tokens: 20_000, output_tokens: 1 }),
      assistant("c", 7, { input_tokens: 30_000, output_tokens: 1 }),
    ],
    pricing,
  );

  test("extrapolates calls-to-limit from the open segment's growth", () => {
    const h = projectHeadroom(buildContextSeries(growing));
    expect(h?.perCallTokens).toBe(10_000);
    // (200k − 30k) / 10k per call.
    expect(h?.callsToLimit).toBe(17);
  });

  /** One automatic compaction at `level`, then a context growing by 100 a call. */
  const compactedAt = (level: number, trigger = "auto") =>
    analyzeSession(
      [
        prompt("h0", 0, "go"),
        assistant("h1", 1, { input_tokens: 900, output_tokens: 1 }),
        {
          type: "system",
          subtype: "compact_boundary",
          timestamp: ts(2),
          compactMetadata: { trigger, preTokens: level },
        } as unknown as SessionEvent,
        ...[100, 200, 300].map((n, i) =>
          assistant(`h${i + 2}`, 3 + i, { input_tokens: n, output_tokens: 1 }),
        ),
      ],
      pricing,
    );
  const project = (level: number, trigger?: string) => {
    const ctx = buildContextSeries(compactedAt(level, trigger));
    return projectHeadroom({ ...ctx, contextLimit: 2000 });
  };

  test("counts down to the level this session was compacted at automatically", () => {
    const h = project(900);
    expect(h).toMatchObject({ callsToLimit: 6, limit: 900, toCompaction: true });
    expect(h && headroomTarget(h)).toBe("automatic compaction at ~900");
  });

  test("a manual compaction or a level already passed says nothing about the next one", () => {
    for (const h of [project(900, "manual"), project(250)]) {
      expect(h).toMatchObject({ callsToLimit: 17, limit: 2000, toCompaction: false });
      expect(h && headroomTarget(h)).toBe("window");
    }
  });

  test("undefined for flat context, short segments, or an unknown limit", () => {
    const flat = analyzeSession(
      [
        prompt("u1", 0, "p"),
        assistant("a", 5, { input_tokens: 100, output_tokens: 1 }),
        assistant("b", 6, { input_tokens: 100, output_tokens: 1 }),
        assistant("c", 7, { input_tokens: 100, output_tokens: 1 }),
      ],
      pricing,
    );
    expect(projectHeadroom(buildContextSeries(flat))).toBeUndefined();
    expect(projectHeadroom(buildContextSeries(analysis))).toBeUndefined(); // 3 calls, but segment after the marker is 1
    const noLimit = { ...buildContextSeries(growing), contextLimit: undefined };
    expect(projectHeadroom(noLimit)).toBeUndefined();
  });
});

describe("buildGapMarkers", () => {
  test("untimed points do not push a marker past the gap's anchor point", () => {
    const pt = (ms?: number) => ({
      ...(ms !== undefined ? { ms } : {}),
      cost: 0,
      sidechainCost: 0,
      callCost: 0,
      isSidechain: false,
    });
    // timed 0, untimed, untimed, timed 10_000: a gap ending at 5_000 anchors at
    // index 3 (first timed point at/after it), drawn before the untimed run.
    const points = [pt(0), pt(), pt(), pt(10_000)];
    expect(buildGapMarkers(points, [{ startMs: 0, durationMs: 5_000 }])).toEqual([
      { pos: 1, durationMs: 5_000 },
    ]);
    // Markers stay ordered and never cross a previous marker.
    const two = buildGapMarkers(points, [
      { startMs: 0, durationMs: 5_000 },
      { startMs: 5_000, durationMs: 4_000 },
    ]);
    expect(two.map((g) => g.pos)).toEqual([1, 1]);
    // No timed point at/after the end: marker sits before the trailing untimed run.
    expect(buildGapMarkers([pt(0), pt()], [{ startMs: 0, durationMs: 9_000 }])).toEqual([
      { pos: 1, durationMs: 9_000 },
    ]);
  });

  test("places the analyzer's idle periods on the call after each gap", () => {
    const idle = analyzeSession(
      [
        prompt("u1", 0, "p"),
        assistant("a", 5, { input_tokens: 1, output_tokens: 1 }),
        assistant("b", 900, { input_tokens: 1, output_tokens: 1 }), // +15 min
      ],
      pricing,
    );
    // The idle period is the analyzer's own: same clock as activeMs.
    expect(idle.totals.idlePeriods).toHaveLength(1);
    const gaps = buildGapMarkers(buildBurnSeries(idle), idle.totals.idlePeriods);
    expect(gaps).toEqual([{ pos: 1, durationMs: 895_000 }]);
    // No idle periods → no markers (this fixture's calls sit seconds apart).
    expect(buildGapMarkers(buildBurnSeries(analysis), analysis.totals.idlePeriods)).toEqual([]);
  });

  test("a mid-gap tool_result keeps a long tool run ACTIVE, not idle", () => {
    // API call at 0s, tool_result at +4min, next call at +8min: activeMs sees
    // two ≤5-min gaps, so no idle period exists and no marker may appear —
    // even though the API calls themselves are 8 minutes apart.
    const busy = analyzeSession(
      [
        prompt("u1", 0, "run the suite"),
        assistant("a", 5, { input_tokens: 1, output_tokens: 1 }),
        {
          type: "user",
          uuid: "r1",
          timestamp: ts(245),
          message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        } as unknown as SessionEvent,
        assistant("b", 485, { input_tokens: 1, output_tokens: 1 }),
      ],
      pricing,
    );
    expect(busy.totals.idlePeriods).toEqual([]);
    expect(buildGapMarkers(buildBurnSeries(busy), busy.totals.idlePeriods)).toEqual([]);
    // The chart's idle total is exactly durationMs − activeMs: every gap
    // (0→5s, 5s→245s, 245s→485s) is ≤ 5 min, so all 485s count as active.
    expect(busy.totals.activeMs).toBe(485_000);
  });
});

describe("buildTurnSeries · composition, activity, and signal flags", () => {
  test("cost categories sum to the turn's total and step kinds are counted", () => {
    const s = buildTurnSeries(analysis);
    for (const t of s) {
      expect(t.costInput + t.costOutput + t.costCacheWrite + t.costCacheRead).toBeCloseTo(
        t.cost,
        10,
      );
    }
    // u1 at +0s through the compact boundary at +12s (any event in the open
    // turn extends its wall span, same as Turn.endTime).
    expect(s[0]?.wallMs).toBe(12_000);
  });

  test("carries tool activity, errors, and per-turn signal flags", () => {
    const withTools = analyzeSession(
      [
        prompt("u1", 0, "run it"),
        assistantEvent({
          uuid: "a",
          timestamp: ts(5),
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } }],
        }),
        {
          type: "user",
          uuid: "r1",
          timestamp: ts(6),
          message: {
            content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "boom" }],
          },
        } as unknown as SessionEvent,
        prompt("u2", 20, "no, run only the unit tests"),
        assistantEvent({ uuid: "b", timestamp: ts(25) }),
      ],
      pricing,
    );
    const s = buildTurnSeries(withTools);
    expect(s[0]?.kindCounts.run).toBe(1);
    expect(s[0]?.toolErrors).toBe(1);
    expect(s[0]?.testFailures).toBe(1);
    expect(s[0]?.correction).toBe(false);
    expect(s[1]?.correction).toBe(true);
  });
});

describe("modelMixRows", () => {
  test("ranks the session's models by cost with shares summing to 1", () => {
    const mixed = analyzeSession(
      [
        prompt("u1", 0, "p"),
        assistantEvent({
          uuid: "a",
          timestamp: ts(5),
          model: "claude-opus-4-7",
          usage: { input_tokens: 1000, output_tokens: 100 },
        }),
        assistantEvent({
          uuid: "b",
          timestamp: ts(6),
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 10, output_tokens: 1 },
        }),
      ],
      pricing,
    );
    const rows = modelMixRows(mixed);
    expect(rows.map((r) => r.model)).toEqual(["claude-opus-4-7", "claude-sonnet-4-5"]);
    expect(rows.reduce((s, r) => s + r.share, 0)).toBeCloseTo(1, 10);
    expect(rows[0]?.apiCalls).toBe(1);
  });
});

describe("shareOf / cumulativeShares", () => {
  test("share is the plain fraction of the total", () => {
    expect(shareOf(1, 4)).toBe(0.25);
    expect(shareOf(4, 4)).toBe(1);
  });

  test("a zero total reads as a 0 share, never NaN", () => {
    // A $0 session is ordinary (fully cached, unpriced model, read-only run);
    // every share label on these surfaces divides by a number the user can
    // legitimately have driven to zero.
    expect(shareOf(0, 0)).toBe(0);
    expect(Number.isNaN(shareOf(5, 0))).toBe(false);
    expect(cumulativeShares([0, 0, 0], 0)).toEqual([0, 0, 0]);
  });

  test("cumulative shares accumulate in the order given and end at 1", () => {
    const cum = cumulativeShares([5, 3, 2], 10);
    expect(cum).toEqual([0.5, 0.8, 1]);
  });

  test("cumulative shares do not sort — the caller owns the ordering", () => {
    // Same values, session order: the running total is a burn curve, which is
    // exactly why render sites only show it over ranked rows.
    expect(cumulativeShares([2, 3, 5], 10)).toEqual([0.2, 0.5, 1]);
  });

  test("a truncated ranked list stops short of 1", () => {
    // The CLI's top-40 table and the Summary's top-5 block both accumulate a
    // slice, so the last cumulative cell is "how much of the session these
    // rows are" — not 100%.
    expect(cumulativeShares([5, 3], 10)).toEqual([0.5, 0.8]);
  });
});

/** A TurnPoint with every field at a neutral zero; each test sets only the
 *  fields its rule actually reads, which is the point of the classifier being
 *  a pure function of this shape. */
const point = (over: Partial<TurnPoint>): TurnPoint => ({
  index: 0,
  cost: 0,
  costInput: 0,
  costOutput: 0,
  costCacheWrite: 0,
  costCacheRead: 0,
  costSidechain: 0,
  ioTokens: 0,
  cacheTokens: 0,
  apiCalls: 0,
  cacheRewrites: 0,
  mainApiCalls: 0,
  kindCounts: {},
  toolErrors: 0,
  interrupted: false,
  correction: false,
  retries: 0,
  testRetries: 0,
  testFailures: 0,
  redundantReads: 0,
  prompt: "",
  ...over,
});

describe("turnCostShape", () => {
  test("a $0 turn has no shape (and never divides by zero)", () => {
    expect(turnCostShape(point({ cost: 0, costOutput: 0 }))).toBeUndefined();
  });

  test("names a subagent burst above the sidechain-share threshold", () => {
    expect(turnCostShape(point({ cost: 10, costSidechain: 6 }))?.kind).toBe("subagent");
    // A bare majority is not a shape: the main chain did comparable work.
    expect(turnCostShape(point({ cost: 10, costSidechain: 5.5 }))?.kind).not.toBe("subagent");
  });

  test("a subagent burst wins over its own cache-heavy composition", () => {
    // A burst's cost is cache-dominated too; the more specific rule must win,
    // or every subagent turn would read as generic cache churn.
    const shape = turnCostShape(
      point({ cost: 10, costSidechain: 7, costCacheWrite: 6, costCacheRead: 3 }),
    );
    expect(shape?.kind).toBe("subagent");
  });

  test("cache-write dominance is context churn, and counts the rewrites", () => {
    const shape = turnCostShape(point({ cost: 10, costCacheWrite: 6, cacheRewrites: 7 }));
    expect(shape?.kind).toBe("cache-churn");
    expect(shape?.detail).toContain("the cache was rewritten 7 times");
  });

  test("writing new content is the healthy shape, not churn, until a call re-writes", () => {
    expect(turnCostShape(point({ cost: 10, costCacheWrite: 9, apiCalls: 5 }))).toBeUndefined();
    const shape = turnCostShape(point({ cost: 10, costCacheWrite: 9, cacheRewrites: 1 }));
    expect(shape?.detail).toContain("the cache was rewritten 1 time in this turn");
  });

  test("output dominance is a long generation", () => {
    expect(turnCostShape(point({ cost: 10, costOutput: 4 }))?.kind).toBe("generation");
    expect(turnCostShape(point({ cost: 10, costOutput: 3 }))?.kind).not.toBe("generation");
  });

  test("cache-read dominance is a shape only with many round trips", () => {
    // The healthy shape on its own says nothing; it is the repetition over one
    // big context that makes it worth naming.
    expect(turnCostShape(point({ cost: 10, costCacheRead: 8, apiCalls: 2 }))).toBeUndefined();
    const shape = turnCostShape(point({ cost: 10, costCacheRead: 8, apiCalls: 9 }));
    expect(shape?.kind).toBe("long-context");
    expect(shape?.detail).toContain("9 calls");
  });

  test("no dominant component yields no shape rather than a 'mixed' bucket", () => {
    const even = point({
      cost: 10,
      costInput: 2.5,
      costOutput: 2.5,
      costCacheWrite: 2.5,
      costCacheRead: 2.5,
      apiCalls: 12,
    });
    expect(turnCostShape(even)).toBeUndefined();
  });
});

describe("buildTurnSeries · cost composition", () => {
  test("splits sidechain cost out of the turn, and a first cache write is no rewrite", () => {
    const series = buildTurnSeries(analysis);
    const first = series[0];
    // Call `b` in the shared fixture runs on a sidechain inside turn 1.
    expect(first?.costSidechain).toBeGreaterThan(0);
    expect(first?.costSidechain).toBeLessThan(first?.cost ?? 0);
    expect(series[1]?.costCacheWrite).toBeGreaterThan(0);
    expect(series[1]?.cacheRewrites).toBe(0);
    expect(series[1]?.costSidechain).toBe(0);
  });
});

describe("buildContextGrowth", () => {
  /** Prompt-side tokens of a call, spelled as the analyzer sees them. */
  const call = (id: string, second: number, prompt: number, output: number, opts = {}) =>
    assistant(id, second, { input_tokens: prompt, output_tokens: output }, opts);

  test("attributes each prompt-side increase to the previous call's steps", () => {
    // 100 in / 10 out, then 400 in: 400 - 100 - 10 = 290 entered the context
    // between the two calls, attributable to what call `a` issued.
    const grown = analyzeSession(
      [prompt("u1", 0, "go"), call("a", 5, 100, 10), call("b", 10, 400, 10)],
      pricing,
    );
    const growth = buildContextGrowth(grown);
    expect(growth.entries).toHaveLength(1);
    expect(growth.entries[0]?.deltaTokens).toBe(290);
    expect(growth.entries[0]?.turnIndex).toBe(0);
    expect(growth.entries[0]?.callIndex).toBe(0);
    expect(growth.totalTokens).toBe(290);
    expect(growth.entries[0]?.share).toBe(1);
  });

  test("a flat or shrinking context yields no entry, never a negative delta", () => {
    // 100 in / 10 out then 110 in is pure carry-over: nothing new entered.
    const flat = analyzeSession(
      [prompt("u1", 0, "go"), call("a", 5, 100, 10), call("b", 10, 110, 10)],
      pricing,
    );
    expect(buildContextGrowth(flat).entries).toHaveLength(0);
    const shrunk = analyzeSession(
      [prompt("u1", 0, "go"), call("a", 5, 500, 10), call("b", 10, 200, 10)],
      pricing,
    );
    expect(buildContextGrowth(shrunk).entries).toHaveLength(0);
    expect(buildContextGrowth(shrunk).totalTokens).toBe(0);
  });

  test("skips (and counts) the pair a compaction landed between", () => {
    // The window reset between the two calls, so the difference is a
    // demolition, not a payload — reporting it would invent an attribution.
    const compacted = analyzeSession(
      [
        prompt("u1", 0, "go"),
        call("a", 5, 400, 10),
        {
          type: "system",
          subtype: "compact_boundary",
          timestamp: ts(7),
          compactMetadata: { trigger: "auto", preTokens: 410 },
        } as unknown as SessionEvent,
        call("b", 10, 900, 10),
      ],
      pricing,
    );
    const growth = buildContextGrowth(compacted);
    expect(growth.entries).toHaveLength(0);
    expect(growth.skippedAcrossCompactions).toBe(1);
    expect(growth.totalTokens).toBe(0);
  });

  test("a call in the compaction's own millisecond came before it", () => {
    const a = analyzeSession(
      [
        prompt("u1", 0, "go"),
        assistant("a", 1, { input_tokens: 1000, output_tokens: 10 }),
        assistant("b", 2, { input_tokens: 5000, output_tokens: 10 }),
        {
          type: "system",
          subtype: "compact_boundary",
          timestamp: ts(2),
          compactMetadata: { trigger: "auto", preTokens: 5000 },
        } as unknown as SessionEvent,
        assistant("c", 3, { input_tokens: 800, output_tokens: 10 }),
      ],
      pricing,
    );
    expect(buildContextSeries(a).markers[0]).toMatchObject({ pos: 2, reclaimed: 4200 });
    const growth = buildContextGrowth(a);
    expect(growth.skippedAcrossCompactions).toBe(1);
    expect(growth.entries.map((e) => e.deltaTokens)).toEqual([3990]);
  });

  test("the largest additions are picked by size, and flagged by size or share", () => {
    const entry = (deltaTokens: number, share: number) => ({
      turnIndex: 0,
      callIndex: 0,
      deltaTokens,
      share,
      steps: [],
    });
    const entries = [entry(500, 0.5), entry(25_000, 0.02), entry(90_000, 0.08)];
    const growth = { entries, totalTokens: 1, skippedAcrossCompactions: 0 };
    expect(largestGrowth(growth, 5).map((e) => e.deltaTokens)).toEqual([90_000, 25_000]);
    expect(largestGrowth(growth, 1)).toHaveLength(1);
    expect(entries.map(isLargeGrowth)).toEqual([true, true, true]);
    expect(isLargeGrowth(entry(19_999, 0.09))).toBe(false);
  });

  test("ignores sidechain calls — subagents run in their own context window", () => {
    const withSide = analyzeSession(
      [
        prompt("u1", 0, "go"),
        call("a", 5, 100, 10),
        call("s", 6, 99_000, 10, { sidechain: true }),
        call("b", 10, 400, 10),
      ],
      pricing,
    );
    const growth = buildContextGrowth(withSide);
    // The subagent's huge prompt neither creates nor distorts an entry.
    expect(growth.entries).toHaveLength(1);
    expect(growth.entries[0]?.deltaTokens).toBe(290);
  });

  test("names the operation steps that plausibly carried the payload", () => {
    const withRead = analyzeSession(
      [
        prompt("u1", 0, "go"),
        assistantEvent({
          uuid: "a",
          timestamp: ts(5),
          content: [
            { type: "text", text: "reading" },
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/big.txt" } },
          ],
          usage: { input_tokens: 100, output_tokens: 10 },
        }),
        call("b", 10, 47_110, 10),
      ],
      pricing,
    );
    const entry = buildContextGrowth(withRead).entries[0];
    expect(entry?.deltaTokens).toBe(47_000);
    // Narration is not an operation and is excluded, matching kindCounts.
    expect(entry?.steps).toEqual(["Read"]);
  });

  test("carries growth across a turn boundary — one window, not one per turn", () => {
    const twoTurns = analyzeSession(
      [
        prompt("u1", 0, "go"),
        call("a", 5, 100, 10),
        prompt("u2", 8, "more"),
        call("b", 10, 400, 10),
      ],
      pricing,
    );
    const growth = buildContextGrowth(twoTurns);
    expect(growth.entries).toHaveLength(1);
    // Attributed to the ISSUING call, which lives in the first turn.
    expect(growth.entries[0]?.turnIndex).toBe(0);
    expect(growth.entries[0]?.deltaTokens).toBe(290);
  });

  test("an empty or single-call session attributes nothing and shares nothing", () => {
    const lone = analyzeSession([prompt("u1", 0, "go"), call("a", 5, 100, 10)], pricing);
    const growth = buildContextGrowth(lone);
    expect(growth.entries).toHaveLength(0);
    expect(growth.totalTokens).toBe(0);
    // Guarded like every other share on these surfaces.
    expect(buildContextGrowth(analyzeSession([], pricing)).totalTokens).toBe(0);
  });
});

describe("zero-token error stubs", () => {
  const stub = (id: string, second: number) =>
    assistantEvent({
      uuid: id,
      timestamp: ts(second),
      model: "<synthetic>",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  const real = [
    prompt("u1", 0, "go"),
    assistant("a", 1, { input_tokens: 140_000, output_tokens: 10 }),
    assistant("b", 3, { input_tokens: 141_000, output_tokens: 10 }),
    assistant("c", 5, { input_tokens: 142_000, output_tokens: 10 }),
  ];

  test("a stub changes neither the context series nor the attributed growth", () => {
    const clean = analyzeSession(real, pricing);
    const withStub = analyzeSession([...real.slice(0, 3), stub("s", 4), ...real.slice(3)], pricing);
    expect(buildContextSeries(withStub).points).toEqual(buildContextSeries(clean).points);
    expect(buildContextGrowth(withStub)).toEqual(buildContextGrowth(clean));
  });

  test("a stub as the first call is not the context-tax baseline", () => {
    const a = analyzeSession([prompt("u0", 0, "go"), stub("s", 0), ...real.slice(1)], pricing);
    expect(a.firstPromptTokens).toBe(140_000);
    expect(analyzeSession([stub("s", 0)], pricing).firstPromptTokens).toBeUndefined();
  });
});

test("a marker carries the first timed call after its compaction, not the drawn one", () => {
  const untimed = assistantEvent({
    uuid: "x",
    timestamp: undefined as unknown as string,
    usage: { input_tokens: 95_000, output_tokens: 1 },
  });
  const { markers, points } = buildContextSeries(
    analyzeSession(
      [
        prompt("u1", 0, "go"),
        assistant("a", 1, { input_tokens: 90_000, output_tokens: 1 }),
        untimed,
        {
          type: "system",
          subtype: "compact_boundary",
          timestamp: ts(3),
          compactMetadata: { trigger: "auto", preTokens: 100_000 },
        } as unknown as SessionEvent,
        assistant("b", 4, { input_tokens: 20_000, output_tokens: 1 }),
      ],
      pricing,
    ),
  );
  expect(points[markers[0]?.pos as number]?.contextTokens).toBe(95_000);
  expect(markers[0]?.after?.contextTokens).toBe(20_000);
});
