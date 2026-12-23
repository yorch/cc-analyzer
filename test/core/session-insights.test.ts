import { describe, expect, test } from "bun:test";
import type { ModelUsage, SessionAnalysis } from "../../src/core/analyze.ts";
import type { PricingTable, TokenCounts } from "../../src/core/pricing.ts";
import { bundledPricing } from "../../src/core/pricing-source.ts";
import {
  indexedCostNote,
  parseCoverageNote,
  repriceModelMixes,
  retriesText,
  sessionOutcomes,
  sessionWhatIf,
  WHATIF_MODELS,
  whatIfNotes,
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

const session = (models: Record<string, ModelUsage>) => ({ models, usageByHour: [] });

/** 1000 calls of a `prompt`-token request, all of it read from cache. */
const calls = (prompt: number, n = 1000): TokenCounts => ({
  inputTokens: 0,
  outputTokens: n * 100,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  cacheReadTokens: n * prompt,
});

describe("sessionWhatIf", () => {
  test("compares against the current models only, whatever else the session ran", () => {
    const table = { ...pricing, "claude-haiku-5-5": cheapPricing };
    const w = sessionWhatIf(
      session({ "claude-opus-9": usage(MIX, 50, 50), "claude-haiku-9": usage(SMALL, 0.02) }),
      table,
    );
    expect(w.rows).toHaveLength(2);
    // Rows rank by actual cost, and opus-5-6 borrows opus-9's price: the same model.
    expect(w.rows[0]?.model).toBe("claude-opus-9");
    expect(w.rows[0]?.alternatives.map((a) => a.model)).toEqual(["claude-haiku-5-5"]);
    // The opus mix at haiku (cheap) rates is 10× cheaper than at flat rates.
    const flatCost =
      MIX.inputTokens * flatPricing.inputCostPerToken +
      MIX.outputTokens * flatPricing.outputCostPerToken +
      MIX.cacheWrite5mTokens * flatPricing.cacheWrite5mCostPerToken +
      MIX.cacheWrite1hTokens * flatPricing.cacheWrite1hCostPerToken +
      MIX.cacheReadTokens * flatPricing.cacheReadCostPerToken;
    expect(w.rows[0]?.alternatives[0]?.cost).toBeCloseTo(flatCost / 10, 10);
  });

  test("the set of alternatives does not depend on how many models ran", () => {
    const one = sessionWhatIf(session({ "claude-opus-4-7": usage(SMALL, 5) }), bundledPricing);
    const two = sessionWhatIf(
      session({ "claude-opus-4-7": usage(SMALL, 5), "claude-haiku-4-5": usage(SMALL, 1) }),
      bundledPricing,
    );
    expect(one.summary.models).toEqual(WHATIF_MODELS);
    expect(two.summary.models).toEqual(WHATIF_MODELS);
    expect(two.summary.bestModel).toBe(one.summary.bestModel);
  });

  test("a model whose window is smaller than the prompts sent is no alternative", () => {
    const w = repriceModelMixes(
      [
        { model: "claude-opus-4-7", calls: 1000, cost: 500, tokens: calls(404_000) },
        { model: "claude-sonnet-5", calls: 1000, cost: 10, tokens: calls(20_000) },
      ],
      {
        ...bundledPricing,
        "claude-haiku-5-5": { ...cheapPricing, maxInputTokens: 200_000 },
      },
    );
    expect(w.rows[0]?.alternatives.map((a) => a.model)).not.toContain("claude-haiku-5-5");
    // It could have run the small prompts, but not all of the work.
    expect(w.rows[1]?.alternatives[0]?.model).toBe("claude-haiku-5-5");
    expect(w.summary.bestModel).not.toBe("claude-haiku-5-5");
    expect(w.summary.excluded.map((e) => [e.model, e.window])).toEqual([
      ["claude-haiku-5-5", 200_000],
    ]);
    expect(w.summary.excluded[0]?.prompt).toBeCloseTo(404_000);
    expect(whatIfNotes(w.summary).join(" ")).toContain(
      "claude-haiku-5-5 is left out: the largest prompt had 404.0k tokens and its context window holds 200.0k.",
    );
  });

  test("one long session is found among many short ones", () => {
    const small = { calls: 1000, tokens: calls(20_000) };
    const big = { calls: 10, tokens: calls(404_000, 10) };
    const mix = {
      model: "claude-opus-4-7",
      calls: 1010,
      cost: 100,
      tokens: {
        ...calls(0, 1010),
        cacheReadTokens: small.tokens.cacheReadTokens + big.tokens.cacheReadTokens,
      },
    };
    const table = {
      ...bundledPricing,
      "claude-haiku-5-5": { ...cheapPricing, maxInputTokens: 200_000 },
    };
    expect(repriceModelMixes([mix], table).summary.excluded).toEqual([]);
    const split = repriceModelMixes([{ ...mix, groups: [small, big] }], table);
    expect(split.summary.excluded.map((e) => e.model)).toEqual(["claude-haiku-5-5"]);
  });

  test("an unknown window is said, not guessed, and a model's own prompts prove its window", () => {
    const { maxInputTokens: _unknown, ...noWindow } = cheapPricing;
    const w = repriceModelMixes(
      [
        { model: "claude-opus-4-7", calls: 1000, cost: 500, tokens: calls(404_000) },
        { model: "claude-sonnet-5-6", calls: 1000, cost: 90, tokens: calls(450_000) },
      ],
      {
        ...bundledPricing,
        "claude-haiku-5-5": noWindow,
        "claude-sonnet-5-6": { ...cheapPricing, maxInputTokens: 200_000 },
      },
    );
    expect(w.summary.excluded).toEqual([]);
    expect(w.summary.unknownWindow).toEqual(["claude-haiku-5-5"]);
    expect(whatIfNotes(w.summary).at(-1)).toContain("window size unknown");
    expect(w.rows[0]?.alternatives.map((a) => a.model)).toContain("claude-sonnet-5-6");
  });

  test("the model somebody already runs is no alternative, however it is spelled", () => {
    const spellings = [
      "us.anthropic.claude-haiku-5-5-v1:0",
      "anthropic.claude-haiku-5-5-20260801-v1:0",
      "vertex_ai/claude-haiku-5-5@20260801",
      "claude-haiku-5-5-20260801",
      "claude-haiku-5-5[1m]",
    ];
    const table: PricingTable = {
      ...bundledPricing,
      "claude-haiku-5-5": { ...cheapPricing, maxInputTokens: 200_000 },
      // Every spelling has a price of its own, some with a regional premium.
      ...Object.fromEntries(spellings.map((id) => [id, { ...cheapPricing, input: 5e-6 }])),
    };
    for (const model of spellings) {
      const w = repriceModelMixes(
        [
          { model, calls: 1000, cost: 5, tokens: calls(300_000) },
          { model: "claude-haiku-4-5", calls: 10, cost: 1, tokens: calls(300_000, 10) },
        ],
        table,
      );
      const offered = (i: number) => w.rows[i]?.alternatives.map((a) => a.model).sort();
      expect({ model, offered: offered(0) }).toEqual({
        model,
        offered: ["claude-opus-5-6", "claude-sonnet-5-6"],
      });
      // Another version of the family is a real alternative, and the calls above
      // show that the window holds its prompts.
      expect(offered(1)).toContain("claude-haiku-5-5");
      expect(w.summary.excluded).toEqual([]);
    }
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
    // Prices differ. Either side can be the old one, so both remedies are named.
    for (const cost of [7, 5]) {
      expect(note(cost, 10)).toContain("different prices");
      expect(note(cost, 10)).toContain("`cc-analyzer index --rebuild`");
      expect(note(cost, 10)).toContain("restart of `cc-analyzer serve`");
    }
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
