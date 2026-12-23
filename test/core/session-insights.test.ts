import { describe, expect, test } from "bun:test";
import type { ModelUsage, SessionAnalysis } from "../../src/core/analyze.ts";
import type { PricingTable, TokenCounts } from "../../src/core/pricing.ts";
import {
  indexedCostNote,
  parseCoverageNote,
  repriceModelMixes,
  retriesText,
  sessionOutcomes,
  sessionWhatIf,
} from "../../src/core/session-insights.ts";
import { cheapPricing, flatPricing } from "../helpers/pricing.ts";

const MIX: TokenCounts = {
  inputTokens: 1_000_000,
  outputTokens: 200_000,
  cacheWrite5mTokens: 400_000,
  cacheWrite1hTokens: 80_000,
  cacheReadTokens: 5_000_000,
};

const SMALL: TokenCounts = {
  inputTokens: 10_000,
  outputTokens: 2_000,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  cacheReadTokens: 0,
};

/** Two priceable models with 10× different rates on every category. */
const pricing: PricingTable = {
  "claude-opus-9": flatPricing,
  "claude-haiku-9": cheapPricing,
};

const usage = (tokens: TokenCounts, cost: number, apiCalls = 3): ModelUsage => ({
  apiCalls,
  tokens,
  cost: { input: cost, output: 0, cacheWrite: 0, cacheRead: 0, total: cost, estimated: false },
});

describe("sessionWhatIf", () => {
  test("reprices a session's model mix against the other models it ran", () => {
    const w = sessionWhatIf(
      { "claude-opus-9": usage(MIX, 50), "claude-haiku-9": usage(SMALL, 0.02) },
      pricing,
    );
    expect(w.summary.fallbackAlternatives).toBe(false);
    expect(w.rows).toHaveLength(2);
    // Rows rank by actual cost; each row reprices against the OTHER model.
    expect(w.rows[0]?.model).toBe("claude-opus-9");
    expect(w.rows[0]?.alternatives.map((a) => a.model)).toEqual(["claude-haiku-9"]);
    // The opus mix at haiku (cheap) rates is 10× cheaper than at flat rates.
    const flatCost =
      MIX.inputTokens * flatPricing.inputCostPerToken +
      MIX.outputTokens * flatPricing.outputCostPerToken +
      MIX.cacheWrite5mTokens * flatPricing.cacheWrite5mCostPerToken +
      MIX.cacheWrite1hTokens * flatPricing.cacheWrite1hCostPerToken +
      MIX.cacheReadTokens * flatPricing.cacheReadCostPerToken;
    expect(w.rows[0]?.alternatives[0]?.cost).toBeCloseTo(flatCost / 10, 10);
  });

  test("a single-model session falls back to the family alternatives", () => {
    const w = sessionWhatIf({ "claude-opus-9": usage(MIX, 50) }, pricing);
    expect(w.summary.fallbackAlternatives).toBe(true);
    // The fallback ids resolve through the family heuristic against this
    // table (opus → claude-opus-9, haiku → claude-haiku-9, no sonnet entry).
    expect(w.rows[0]?.alternatives.length).toBeGreaterThan(0);
  });

  test("unpriceable models are dropped rather than repriced at $0", () => {
    const w = repriceModelMixes(
      [{ model: "totally-unknown-llm", calls: 5, cost: 12, tokens: MIX }],
      pricing,
    );
    expect(w.rows).toEqual([]);
    expect(w.summary.bestModel).toBeNull();
  });
});

describe("sessionOutcomes", () => {
  const analysis = {
    totals: {
      turns: 4,
      cost: { total: 10 },
      activeMs: 1_800_000, // 30 min
    },
    filesTouched: ["/a", "/b"],
    testRuns: 0,
  } as unknown as SessionAnalysis;

  test("derives ratios and leaves zero-denominator ones absent", () => {
    const o = sessionOutcomes(analysis);
    expect(o.costPerTurn).toBeCloseTo(2.5, 10);
    expect(o.costPerFileTouched).toBeCloseTo(5, 10);
    expect(o.costPerTestRun).toBeUndefined();
    expect(o.costPerActiveHour).toBeCloseTo(20, 10);
    expect(o.filesTouched).toBe(2);
    expect(o.testRuns).toBe(0);
  });

  test("costPerActiveHour is absent when active time is under a minute", () => {
    const tiny = {
      ...analysis,
      totals: { ...analysis.totals, activeMs: 30_000 },
    } as SessionAnalysis;
    expect(sessionOutcomes(tiny).costPerActiveHour).toBeUndefined();
  });
});

describe("indexedCostNote", () => {
  const totals = { apiCalls: 10, cost: { total: 6.2 } } as SessionAnalysis["totals"];
  const note = (cost: number, apiCalls: number, current = true) =>
    indexedCostNote({ cost, apiCalls, current }, totals);

  test("says nothing when lists show the same cost, or the session is not indexed", () => {
    expect(note(6.2, 10)).toBeUndefined();
    expect(note(6.2001, 9)).toBeUndefined();
    expect(indexedCostNote(undefined, totals)).toBeUndefined();
  });

  test("names the one cause that applies", () => {
    expect(note(0.63, 3)).toContain("count $0.63 for this session, not $6.20");
    expect(note(0.63, 3)).toContain("7 of its API calls are also in another transcript");
    expect(note(0.63, 9)).toContain("1 of its API calls is also");
    // Not an overlap: the file grew, and an index run is what helps.
    expect(note(0.63, 3, false)).toContain("`cc-analyzer index`");
    expect(note(0.63, 3, false)).not.toContain("another transcript");
    expect(note(7, 10)).toContain("`cc-analyzer index --rebuild`");
  });
});

describe("parseCoverageNote", () => {
  const cover = (over: object) =>
    parseCoverageNote({
      lines: 1000,
      parseErrors: 0,
      unknownEvents: 0,
      bookkeepingEvents: 100,
      ...over,
    });

  test("speaks for any lost line, and for unknown ones only in numbers that matter", () => {
    expect(cover({})).toBeUndefined();
    expect(parseCoverageNote(undefined)).toBeUndefined();
    expect(cover({ unknownEvents: 5 })).toBeUndefined();
    expect(cover({ parseErrors: 1 })).toStartWith("1 line of this session could not be read.");
    expect(cover({ unknownEvents: 50 })).toContain("50 lines of this session had an unknown");
    expect(cover({ parseErrors: 3, unknownEvents: 50 })).toContain("read, and 50 lines had");
  });
});

test("retriesText names the part that only ran a test again", () => {
  expect(retriesText({ retries: 0, testRetries: 0 })).toBe("none");
  expect(retriesText({ retries: 1, testRetries: 0 })).toBe("1 repeated identical call");
  expect(retriesText({ retries: 12, testRetries: 11 })).toBe(
    "12 repeated identical calls (11 test runs)",
  );
  expect(retriesText({ retries: 2, testRetries: 2 })).toContain("(all test runs)");
});
