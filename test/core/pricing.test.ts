import { describe, expect, test } from "bun:test";
import {
  computeCost,
  effectivePricing,
  type ModelPricing,
  type PricingGap,
  type PricingTable,
  priceCall,
  pricedBetterNow,
  promptTokens,
  resolveModel,
  type TokenCounts,
} from "../../src/core/pricing.ts";
import { bundledPricing } from "../../src/core/pricing-source.ts";

const pricing: ModelPricing = {
  inputCostPerToken: 0.00001,
  outputCostPerToken: 0.00002,
  cacheWrite5mCostPerToken: 0.0000125,
  cacheWrite1hCostPerToken: 0.00002,
  cacheReadCostPerToken: 0.000001,
};

describe("computeCost", () => {
  test("prices each token category separately", () => {
    const tokens: TokenCounts = {
      inputTokens: 10,
      outputTokens: 50,
      cacheWrite5mTokens: 1000,
      cacheWrite1hTokens: 0,
      cacheReadTokens: 2000,
    };
    const cost = computeCost(tokens, pricing);
    expect(cost.input).toBeCloseTo(0.0001, 10);
    expect(cost.output).toBeCloseTo(0.001, 10);
    expect(cost.cacheWrite).toBeCloseTo(0.0125, 10);
    expect(cost.cacheRead).toBeCloseTo(0.002, 10);
    expect(cost.total).toBeCloseTo(0.0156, 10);
    expect(cost.estimated).toBe(false);
  });

  test("flags cost as estimated when pricing is unknown", () => {
    const cost = computeCost(
      {
        inputTokens: 100,
        outputTokens: 100,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        cacheReadTokens: 0,
      },
      undefined,
    );
    expect(cost.total).toBe(0);
    expect(cost.estimated).toBe(true);
  });
});

describe("resolveModel", () => {
  const table: PricingTable = {
    "claude-opus-4-1": { ...pricing },
    "anthropic/claude-sonnet-4-5": { ...pricing, inputCostPerToken: 0.000003 },
  };

  test("matches an exact model id", () => {
    expect(resolveModel(table, "claude-opus-4-1")?.exact).toBe(true);
  });

  test("matches with an anthropic/ prefix", () => {
    expect(resolveModel(table, "claude-sonnet-4-5")?.exact).toBe(true);
  });

  test("falls back to a family heuristic for unknown versions (non-exact)", () => {
    const resolved = resolveModel(table, "claude-opus-4-99");
    expect(resolved).toBeDefined();
    expect(resolved?.exact).toBe(false);
  });

  test("returns undefined for a truly unknown model family", () => {
    expect(resolveModel(table, "gpt-5")).toBeUndefined();
  });
});

describe("resolveModel · family fallback choice", () => {
  const mk = (input: number): ModelPricing => ({
    inputCostPerToken: input,
    outputCostPerToken: input * 5,
    cacheWrite5mCostPerToken: input * 1.25,
    cacheWrite1hCostPerToken: input * 2,
    cacheReadCostPerToken: input * 0.1,
  });

  test("prefers the newest bare anthropic id over table order", () => {
    const oldOpus = mk(0.000015);
    const currentOpus = mk(0.000005);
    const bedrockOpus = mk(0.000099);
    const table: PricingTable = {
      "bedrock/anthropic.claude-3-opus-20240229-v1:0": bedrockOpus,
      "claude-3-opus-20240229": oldOpus,
      "claude-opus-4-1": currentOpus,
    };
    const r = resolveModel(table, "claude-opus-9-9");
    expect(r?.exact).toBe(false);
    expect(r?.pricing).toBe(currentOpus);
  });

  test("falls back to any family match when no bare claude id exists", () => {
    const only = mk(0.000003);
    const table: PricingTable = { "vertex/claude-3-5-sonnet": only };
    const r = resolveModel(table, "claude-sonnet-4-5");
    expect(r?.exact).toBe(false);
    expect(r?.pricing).toBe(only);
  });

  test("a release-dated id does not out-rank a newer generation", () => {
    const gen4 = mk(0.00001);
    const gen41 = mk(0.000005);
    // Lexicographically "claude-opus-4-20250514" > "claude-opus-4-1-…" (2 > 1),
    // but the version key ignores the date, so 4-1 wins as the newer generation.
    const table: PricingTable = {
      "claude-opus-4-20250514": gen4,
      "claude-opus-4-1-20250805": gen41,
    };
    const r = resolveModel(table, "claude-opus-9-9");
    expect(r?.pricing).toBe(gen41);
  });
});

describe("effectivePricing · long-context tier", () => {
  const THRESHOLD = 200_000;
  const rates = {
    inputCostPerToken: 0.000006,
    outputCostPerToken: 0.0000225,
    cacheWrite5mCostPerToken: 0.0000075,
    cacheWrite1hCostPerToken: 0.000012,
    cacheReadCostPerToken: 0.0000006,
  };
  const tiered: ModelPricing = {
    inputCostPerToken: 0.000003,
    outputCostPerToken: 0.000015,
    cacheWrite5mCostPerToken: 0.00000375,
    cacheWrite1hCostPerToken: 0.000006,
    cacheReadCostPerToken: 0.0000003,
    maxInputTokens: 200_000,
    longContext: { threshold: THRESHOLD, rates },
  };
  const tokensWithPrompt = (prompt: number): TokenCounts => ({
    inputTokens: prompt,
    outputTokens: 50_000,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    cacheReadTokens: 0,
  });

  test("switches the whole request to tier rates above the threshold", () => {
    const p = effectivePricing(tiered, tokensWithPrompt(THRESHOLD + 1));
    expect(p.inputCostPerToken).toBe(rates.inputCostPerToken);
    expect(p.outputCostPerToken).toBe(rates.outputCostPerToken);
    // Window metadata survives the switch.
    expect(p.maxInputTokens).toBe(200_000);
  });

  test("stays on base rates at or below the threshold, and without a tier", () => {
    expect(effectivePricing(tiered, tokensWithPrompt(THRESHOLD))).toBe(tiered);
    const { longContext: _tier, ...untiered } = tiered;
    expect(effectivePricing(untiered, tokensWithPrompt(500_000))).toBe(untiered);
  });

  test("the threshold reads the prompt side only — output does not trip it", () => {
    const t: TokenCounts = {
      inputTokens: 1_000,
      outputTokens: 300_000,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      cacheReadTokens: 0,
    };
    expect(promptTokens(t)).toBe(1_000);
    expect(effectivePricing(tiered, t)).toBe(tiered);
  });

  test("cache categories count toward the prompt side", () => {
    const t: TokenCounts = {
      inputTokens: 1_000,
      outputTokens: 0,
      cacheWrite5mTokens: 100_000,
      cacheWrite1hTokens: 50_000,
      cacheReadTokens: 60_000,
    };
    expect(promptTokens(t)).toBe(211_000);
    expect(effectivePricing(tiered, t).inputCostPerToken).toBe(rates.inputCostPerToken);
  });
});

describe("resolveModel · one model, many spellings", () => {
  const mk = (input: number): ModelPricing => ({
    inputCostPerToken: input,
    outputCostPerToken: input * 5,
    cacheWrite5mCostPerToken: input * 1.25,
    cacheWrite1hCostPerToken: input * 2,
    cacheReadCostPerToken: input * 0.1,
  });
  const opus4 = mk(15);
  const opus47 = mk(5);
  const opus55 = mk(4);
  const bedrock47 = mk(5.5);
  const table: PricingTable = {
    "claude-opus-4-20250514": opus4,
    "claude-opus-4-7": opus47,
    "claude-opus-5-5": opus55,
    "us.anthropic.claude-opus-4-7": bedrock47,
  };

  test.each([
    ["claude-opus-4", opus4],
    ["claude-opus-4-0", opus4],
    ["claude-opus-4-7@20260416", opus47],
    ["claude-opus-4-7-20260416", opus47],
    ["claude-opus-4-7[1m]", opus47],
    ["us.anthropic.claude-opus-4-7-v1:0", bedrock47],
  ])("%s is exact", (id, expected) => {
    expect(resolveModel(table, id)).toMatchObject({ exact: true, pricing: expected });
  });

  test("another provider's id borrows Anthropic's price as an estimate", () => {
    const r = resolveModel(table, "eu.anthropic.claude-opus-4-7-v1:0");
    expect(r?.exact).toBe(false);
    expect(r?.pricing).toBe(opus47);
  });

  test("an unknown version borrows the nearest older one, not the newest", () => {
    const priceOf = (id: string) => resolveModel(table, id)?.pricing;
    expect(priceOf("claude-opus-4-9")).toBe(opus47);
    expect(priceOf("claude-opus-9")).toBe(opus55);
    expect(priceOf("claude-3-opus-20240229")).toBe(opus4); // older than all known
    expect(priceOf("claude-opus-next")).toBe(opus55); // no version to compare
    // An undescribed suffix is a different product: never exact.
    expect(resolveModel(table, "claude-opus-4-7-fast")).toMatchObject({ exact: false });
  });

  test("any family the table knows can lend a price", () => {
    const fable = mk(8);
    const r = resolveModel({ "claude-fable-5-2": fable }, "claude-fable-6");
    expect(r).toMatchObject({ exact: false, pricing: fable });
  });

  test("Object.prototype members are not models", () => {
    for (const id of ["constructor", "toString", "__proto__"])
      expect(resolveModel(table, id)).toBeUndefined();
  });

  test("ids Claude Code really logged in 2025 keep their list prices", () => {
    const perMTok = (id: string) => {
      const r = resolveModel(bundledPricing, id);
      return [r?.exact, r?.pricing.inputCostPerToken, r?.pricing.outputCostPerToken];
    };
    expect(perMTok("claude-3-5-haiku-20241022")).toEqual([true, 0.8e-6, 4e-6]);
    expect(perMTok("claude-3-5-sonnet-20241022")).toEqual([true, 3e-6, 15e-6]);
    expect(perMTok("claude-opus-4-0")).toEqual([true, 15e-6, 75e-6]);
  });
});

describe("priceCall · fast mode", () => {
  const tokens: TokenCounts = {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    cacheReadTokens: 1_000_000,
  };
  const price = (model: string, fast: boolean) => priceCall(bundledPricing, model, tokens, fast);

  test("multiplies every rate by the published factor", () => {
    expect(price("claude-opus-5", false).cost.total).toBeCloseTo(30.5, 8);
    const fast = price("claude-opus-5", true);
    expect(fast.cost.total).toBeCloseTo(61, 8);
    expect(fast.quality).toBe("exact");
  });

  test("uses the documented factor where the source publishes none", () => {
    expect(price("claude-opus-4-6-20260205", true).cost.output).toBeCloseTo(150, 8);
    expect(price("claude-opus-5-6", true).cost.output).toBeCloseTo(40, 8);
  });

  test("an unknown factor keeps the standard rate and flags the call", () => {
    const fast = price("claude-sonnet-5", true);
    expect(fast.cost.total).toBeCloseTo(price("claude-sonnet-5", false).cost.total, 8);
    expect(fast.cost.estimated).toBe(true);
  });
});

describe("pricedBetterNow", () => {
  const gap = (over: Partial<PricingGap>): PricingGap => ({
    model: "claude-fable-6",
    quality: "unpriced",
    cost: 0,
    tokens: 10,
    ...over,
  });
  const guess: PricingTable = { "claude-fable-5": pricing };
  const known: PricingTable = { ...guess, "claude-fable-6": pricing };

  test("is true only when the quality improves", () => {
    expect(pricedBetterNow(guess, [])).toBe(false);
    expect(pricedBetterNow({}, [gap({})])).toBe(false);
    expect(pricedBetterNow(guess, [gap({})])).toBe(true);
    expect(pricedBetterNow(guess, [gap({ quality: "estimated" })])).toBe(false);
    expect(pricedBetterNow(known, [gap({ quality: "estimated" })])).toBe(true);
  });

  test("a fast call waits for the multiplier, not just the model", () => {
    const g = [gap({ quality: "estimated", fast: true })];
    expect(pricedBetterNow(known, g)).toBe(false);
    const withFast = { "claude-fable-6": { ...pricing, fastMultiplier: 2 } };
    expect(pricedBetterNow(withFast, g)).toBe(true);
  });
});
