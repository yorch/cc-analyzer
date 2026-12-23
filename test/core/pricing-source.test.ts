import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundledPricing,
  loadPricing,
  mapLiteLLMEntry,
  parseLiteLLMTable,
  watchCachedPricing,
} from "../../src/core/pricing-source.ts";

describe("mapLiteLLMEntry", () => {
  test("maps litellm fields including the 1h cache rate", () => {
    const mapped = mapLiteLLMEntry({
      input_cost_per_token: 0.000015,
      output_cost_per_token: 0.000075,
      cache_creation_input_token_cost: 0.00001875,
      cache_creation_input_token_cost_above_1hr: 0.00003,
      cache_read_input_token_cost: 0.0000015,
    });
    expect(mapped?.cacheWrite5mCostPerToken).toBe(0.00001875);
    expect(mapped?.cacheWrite1hCostPerToken).toBe(0.00003);
    expect(mapped?.cacheReadCostPerToken).toBe(0.0000015);
  });

  test("derives cache rates from input cost when missing", () => {
    const mapped = mapLiteLLMEntry({
      input_cost_per_token: 0.00001,
      output_cost_per_token: 0.00002,
    });
    expect(mapped?.cacheWrite5mCostPerToken).toBeCloseTo(0.0000125, 12);
    expect(mapped?.cacheWrite1hCostPerToken).toBeCloseTo(0.00002, 12);
    expect(mapped?.cacheReadCostPerToken).toBeCloseTo(0.000001, 12);
  });

  test("returns null when input/output costs are absent", () => {
    expect(mapLiteLLMEntry({ litellm_provider: "anthropic" })).toBeNull();
  });
});

describe("parseLiteLLMTable", () => {
  test("keeps only priceable entries", () => {
    const table = parseLiteLLMTable({
      "claude-x": { input_cost_per_token: 1, output_cost_per_token: 2 },
      sample_spec: { litellm_provider: "sample" },
      bad: 5,
    });
    expect(Object.keys(table)).toEqual(["claude-x"]);
  });
});

describe("bundledPricing", () => {
  test("includes known Claude families as a fallback", () => {
    const keys = Object.keys(bundledPricing).join(" ");
    expect(keys).toContain("opus");
    expect(keys).toContain("sonnet");
    expect(keys).toContain("haiku");
  });
});

describe("loadPricing", () => {
  test("falls back to bundled when the network fails and no cache exists", async () => {
    const dir = `/tmp/cc-analyzer-test-${Bun.hash(import.meta.url)}-nocache`;
    const prev = process.env.CC_ANALYZER_STATE_DIR;
    process.env.CC_ANALYZER_STATE_DIR = dir;
    try {
      const loaded = await loadPricing({
        force: true,
        fetchImpl: () => Promise.reject(new Error("offline")),
      });
      expect(loaded.source).toBe("bundled");
      expect(Object.keys(loaded.table).length).toBeGreaterThan(0);
    } finally {
      if (prev === undefined) delete process.env.CC_ANALYZER_STATE_DIR;
      else process.env.CC_ANALYZER_STATE_DIR = prev;
    }
  });
});

describe("mapLiteLLMEntry · context window", () => {
  test("carries max_input_tokens through as maxInputTokens", () => {
    const mapped = mapLiteLLMEntry({
      input_cost_per_token: 0.00001,
      output_cost_per_token: 0.00002,
      max_input_tokens: 200_000,
    });
    expect(mapped?.maxInputTokens).toBe(200_000);
  });

  test("omits the field when missing or non-positive", () => {
    const base = { input_cost_per_token: 0.00001, output_cost_per_token: 0.00002 };
    expect(mapLiteLLMEntry(base)?.maxInputTokens).toBeUndefined();
    expect(mapLiteLLMEntry({ ...base, max_input_tokens: 0 })?.maxInputTokens).toBeUndefined();
  });
});

describe("loadPricing · cache format version", () => {
  test("rejects a pre-upgrade cache (no formatVersion) instead of serving it", async () => {
    const dir = `/tmp/cc-analyzer-test-${Bun.hash(import.meta.url)}-oldcache`;
    const prev = process.env.CC_ANALYZER_STATE_DIR;
    process.env.CC_ANALYZER_STATE_DIR = dir;
    try {
      // A fresh-looking cache written by an older binary: valid rates, no
      // formatVersion (and so no maxInputTokens anywhere).
      const { pricingCachePath } = await import("../../src/core/paths.ts");
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const { dirname } = await import("node:path");
      const path = pricingCachePath();
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify({
          fetchedAt: Date.now(),
          table: {
            "claude-old": {
              inputCostPerToken: 1,
              outputCostPerToken: 2,
              cacheWrite5mCostPerToken: 1,
              cacheWrite1hCostPerToken: 2,
              cacheReadCostPerToken: 0.1,
            },
          },
        }),
      );
      // Offline: the stale-format cache must NOT win; bundled (which carries
      // maxInputTokens) is the answer.
      const loaded = await loadPricing({ fetchImpl: () => Promise.reject(new Error("offline")) });
      expect(loaded.source).toBe("bundled");
      // The exact window tracks LiteLLM's data; what matters is that the
      // bundled snapshot carries one at all (the stale cache had none).
      expect(loaded.table["claude-opus-4-7"]?.maxInputTokens).toBeGreaterThan(0);
    } finally {
      const { rmSync } = await import("node:fs");
      rmSync(dir, { recursive: true, force: true });
      if (prev === undefined) delete process.env.CC_ANALYZER_STATE_DIR;
      else process.env.CC_ANALYZER_STATE_DIR = prev;
    }
  });
});

describe("mapLiteLLMEntry · long-context tier", () => {
  const base = { input_cost_per_token: 0.000003, output_cost_per_token: 0.000015 };

  test("maps the *_above_200k_tokens fields into longContext", () => {
    const mapped = mapLiteLLMEntry({
      ...base,
      input_cost_per_token_above_200k_tokens: 0.000006,
      output_cost_per_token_above_200k_tokens: 0.0000225,
      cache_creation_input_token_cost_above_200k_tokens: 0.0000075,
      cache_read_input_token_cost_above_200k_tokens: 0.0000006,
    });
    expect(mapped?.longContext?.rates).toEqual({
      inputCostPerToken: 0.000006,
      outputCostPerToken: 0.0000225,
      cacheWrite5mCostPerToken: 0.0000075,
      cacheWrite1hCostPerToken: 0.000012, // no LiteLLM field: tier input x2
      cacheReadCostPerToken: 0.0000006,
    });
  });

  test("derives missing tier companions from Anthropic's multipliers", () => {
    const mapped = mapLiteLLMEntry({ ...base, input_cost_per_token_above_200k_tokens: 0.000006 });
    expect(mapped?.longContext?.rates.outputCostPerToken).toBeCloseTo(0.000015 * 1.5, 12);
    expect(mapped?.longContext?.rates.cacheWrite5mCostPerToken).toBeCloseTo(0.000006 * 1.25, 12);
    expect(mapped?.longContext?.rates.cacheReadCostPerToken).toBeCloseTo(0.000006 * 0.1, 12);
  });

  test("omits longContext entirely when LiteLLM has no tier input rate", () => {
    expect(mapLiteLLMEntry(base)?.longContext).toBeUndefined();
  });
});

describe("loadPricing · bundled overlay and cache write failures", () => {
  const entry = (n: number) => ({ input_cost_per_token: n, output_cost_per_token: n * 2 });

  test("remote table keeps bundled prices for ids it dropped", async () => {
    const dir = `/tmp/cc-analyzer-test-${Bun.hash(import.meta.url)}-overlay`;
    const prev = process.env.CC_ANALYZER_STATE_DIR;
    process.env.CC_ANALYZER_STATE_DIR = dir;
    try {
      const droppedId = Object.keys(bundledPricing)[0] as string;
      const loaded = await loadPricing({
        force: true,
        fetchImpl: async () => Response.json({ "claude-brand-new": entry(7) }),
      });
      expect(loaded.source).toBe("remote");
      expect(loaded.table["claude-brand-new"]?.inputCostPerToken).toBe(7);
      expect(loaded.table[droppedId]).toEqual(bundledPricing[droppedId]);
      // Served from cache next time: still overlaid.
      const cached = await loadPricing({});
      expect(cached.source).toBe("cache");
      expect(cached.table[droppedId]).toEqual(bundledPricing[droppedId]);
    } finally {
      const { rmSync } = await import("node:fs");
      rmSync(dir, { recursive: true, force: true });
      if (prev === undefined) delete process.env.CC_ANALYZER_STATE_DIR;
      else process.env.CC_ANALYZER_STATE_DIR = prev;
    }
  });

  test("a failed cache write does not discard the fetched table", async () => {
    const dir = `/tmp/cc-analyzer-test-${Bun.hash(import.meta.url)}-nowrite`;
    const prev = process.env.CC_ANALYZER_STATE_DIR;
    const { writeFileSync, rmSync } = await import("node:fs");
    // State dir is a FILE, so mkdir of the cache directory fails.
    writeFileSync(dir, "x");
    process.env.CC_ANALYZER_STATE_DIR = dir;
    try {
      const loaded = await loadPricing({
        force: true,
        fetchImpl: async () => Response.json({ "claude-brand-new": entry(7) }),
      });
      expect(loaded.source).toBe("remote");
      expect(loaded.table["claude-brand-new"]?.inputCostPerToken).toBe(7);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (prev === undefined) delete process.env.CC_ANALYZER_STATE_DIR;
      else process.env.CC_ANALYZER_STATE_DIR = prev;
    }
  });
});

describe("mapLiteLLMEntry · published tiers and multipliers", () => {
  // The live claude-haiku-5-5 entry, 2026-12-22.
  const haiku = mapLiteLLMEntry({
    input_cost_per_token: 1e-7,
    output_cost_per_token: 5e-7,
    cache_creation_input_token_cost: 1.25e-7,
    cache_creation_input_token_cost_above_1hr: 2e-7,
    cache_read_input_token_cost: 1e-8,
    input_cost_per_token_above_100k_tokens: 5e-7,
    output_cost_per_token_above_100k_tokens: 2.5e-6,
    cache_creation_input_token_cost_above_100k_tokens: 6.25e-7,
    cache_creation_input_token_cost_above_1hr_above_100k_tokens: 1e-6,
    cache_read_input_token_cost_above_100k_tokens: 5e-8,
    provider_specific_entry: { us: 1.1 },
  });

  test("reads the tier's threshold from the field name", () => {
    expect(haiku?.longContext).toEqual({
      threshold: 100_000,
      rates: {
        inputCostPerToken: 5e-7,
        outputCostPerToken: 2.5e-6,
        cacheWrite5mCostPerToken: 6.25e-7,
        cacheWrite1hCostPerToken: 1e-6,
        cacheReadCostPerToken: 5e-8,
      },
    });
    expect(haiku?.fastMultiplier).toBeUndefined();
    expect(bundledPricing["claude-haiku-5-5"]).toMatchObject({ longContext: haiku?.longContext });
  });

  test("reads the fast-mode multiplier and ignores a malformed one", () => {
    const base = { input_cost_per_token: 1, output_cost_per_token: 5 };
    const fast = (v: unknown) =>
      mapLiteLLMEntry({ ...base, provider_specific_entry: v })?.fastMultiplier;
    expect(fast({ us: 1.1, fast: 2 })).toBe(2);
    expect(fast({ fast: "2" })).toBeUndefined();
    expect(fast(null)).toBeUndefined();
  });
});

describe("loadPricing · refresh policy", () => {
  let dir: string;
  let prev: string | undefined;
  let attempts: number;
  const body = { "claude-x": { input_cost_per_token: 1, output_cost_per_token: 2 } };
  const offline = () => {
    attempts++;
    return Promise.reject(new Error("offline"));
  };
  const online = async () => {
    attempts++;
    return Response.json(body);
  };
  beforeEach(() => {
    prev = process.env.CC_ANALYZER_STATE_DIR;
    dir = mkdtempSync(join(tmpdir(), "cc-pricing-"));
    process.env.CC_ANALYZER_STATE_DIR = dir;
    attempts = 0;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.CC_ANALYZER_STATE_DIR;
    else process.env.CC_ANALYZER_STATE_DIR = prev;
  });

  test("a failed refresh is not retried by the next command, unless forced", async () => {
    expect((await loadPricing({ fetchImpl: offline })).source).toBe("bundled");
    expect((await loadPricing({ fetchImpl: offline })).source).toBe("bundled");
    expect(attempts).toBe(1);
    expect((await loadPricing({ fetchImpl: online, force: true })).source).toBe("remote");
    expect(attempts).toBe(2);
  });

  test("the back-off ends after an hour", async () => {
    await Bun.write(join(dir, "pricing-retry"), String(Date.now() - 61 * 60_000));
    expect((await loadPricing({ fetchImpl: online })).source).toBe("remote");
  });

  test("a cache stamped in the future is stale, not fresh forever", async () => {
    await loadPricing({ fetchImpl: online });
    const path = join(dir, "pricing.json");
    const cache = await Bun.file(path).json();
    await Bun.write(path, JSON.stringify({ ...cache, fetchedAt: Date.now() + 900 * 86_400_000 }));
    expect((await loadPricing({ fetchImpl: online })).source).toBe("remote");
  });
});

test("a running process learns of a price list another one wrote, and never loses a good one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-analyzer-watch-"));
  const prev = process.env.CC_ANALYZER_STATE_DIR;
  process.env.CC_ANALYZER_STATE_DIR = dir;
  const fetched = (n: number) =>
    loadPricing({
      force: true,
      fetchImpl: async () =>
        Response.json({ "claude-x": { input_cost_per_token: n, output_cost_per_token: n } }),
    });
  try {
    const changed = watchCachedPricing();
    expect(await changed()).toBeUndefined();
    const { table } = await fetched(1);
    // The list this process wrote itself reads the same from the file.
    expect(JSON.stringify(await changed())).toBe(JSON.stringify(table));
    expect(await changed()).toBeUndefined();
    await fetched(2);
    expect((await changed())?.["claude-x"]?.inputCostPerToken).toBe(2);
    writeFileSync(join(dir, "pricing.json"), "{");
    expect(await changed()).toBeUndefined();
    rmSync(join(dir, "pricing.json"));
    expect(await changed()).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.CC_ANALYZER_STATE_DIR;
    else process.env.CC_ANALYZER_STATE_DIR = prev;
  }
});
