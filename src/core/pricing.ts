/**
 * Per-model pricing and cost computation.
 *
 * Claude Code session records contain token counts but no cost, so cost is
 * derived here from tokens x per-token rates. Anthropic prices the four token
 * categories differently: input, output, cache-write (5m and 1h TTL), and
 * cache-read. Getting cache accounting right is where most of the money hides.
 */

import { ownValue } from "./records.ts";

/** The five per-token rates, without the tier/window metadata. */
export interface TokenRates {
  inputCostPerToken: number;
  outputCostPerToken: number;
  /** Cache-write with 5-minute TTL (Anthropic: ~1.25x input). */
  cacheWrite5mCostPerToken: number;
  /** Cache-write with 1-hour TTL (Anthropic: ~2x input). */
  cacheWrite1hCostPerToken: number;
  cacheReadCostPerToken: number;
}

export interface ModelPricing extends TokenRates {
  /** Context-window size (LiteLLM `max_input_tokens`), when known — the
   * ceiling the context-fill charts draw as the limit line. */
  maxInputTokens?: number;
  /** Long-prompt tier (LiteLLM `*_above_<N>k_tokens`): the rates a request is
   * billed at once its prompt exceeds `threshold` tokens. The threshold is the
   * source's, per model: 100K for Haiku 5.5, 200K for the older 1M-context
   * beta. Absent for models billed at one rate whatever the prompt size. */
  longContext?: LongContextTier;
  /** What fast mode multiplies every rate by (LiteLLM
   * `provider_specific_entry.fast`), when the source publishes it. */
  fastMultiplier?: number;
}

export interface LongContextTier {
  /** Prompt-side tokens above which `rates` apply to the whole request. */
  threshold: number;
  rates: TokenRates;
}

/**
 * Fast-mode multipliers the pricing source does not publish (any more), keyed
 * by bare model id. Used only when the table has none for the model.
 *
 * Verified 2026-12-22. Opus 5.6: Anthropic's fast-mode page lists $8/$40 against
 * the standard $4/$20. The others left LiteLLM when Anthropic removed fast mode
 * for them, so their values come from tagged LiteLLM releases of the time
 * (4.6 and 4.7: v1.84.0; 4.8: v1.95.0).
 */
const DOCUMENTED_FAST_MULTIPLIERS: ReadonlyMap<string, number> = new Map([
  ["claude-opus-5-6", 2],
  ["claude-opus-4-8", 2],
  ["claude-opus-4-7", 6],
  ["claude-opus-4-6", 6],
]);

export type PricingTable = Record<string, ModelPricing>;

/**
 * One model whose published rate is not the rate Claude Code bills.
 *
 * `when` is the *stale* value being corrected, not a comment: the correction
 * applies only while the source still publishes exactly that. This is what
 * keeps a correction from becoming the next stale number — when the source
 * catches up (or the price moves again) the entry simply stops matching, and
 * the source wins. A correction that fired unconditionally would pin a rate
 * that outlived its own reason and nobody would notice.
 */
export interface PriceCorrection {
  model: string;
  reason: string;
  when: Pick<TokenRates, "inputCostPerToken" | "outputCostPerToken">;
  use: TokenRates;
}

/**
 * Corrections applied on top of whatever the pricing source returned.
 *
 * cc-analyzer exists to be reconciled against `claude /usage`, so where the
 * published list price and the rate Claude Code actually bills disagree, it
 * follows Claude Code — otherwise every comparison a user makes is off by the
 * spread, with nothing on screen to explain it.
 *
 * Currently **empty**. The one entry (`claude-sonnet-5`, forced to $3/$15 while
 * LiteLLM published the $2/$10 introductory rate) was removed on 2026-10-03:
 * Claude Code 2.1.288's embedded catalog and a controlled `claude -p` probe
 * (4 tokens in/out, 14,130 1h cache writes, 10,332 cache reads) both show
 * $2/$10 is what Claude Code now bills — the source and the bill have
 * converged, so keeping the entry could only overstate Sonnet 5 by 1.5x. The
 * mechanism stays: a future divergence is one entry here, and the `when` guard
 * still makes any entry expire on its own.
 */
export const PRICE_CORRECTIONS: readonly PriceCorrection[] = [];

/** Does this entry still carry the exact rates a correction was written for? */
function matches(entry: ModelPricing, when: PriceCorrection["when"]): boolean {
  return (
    entry.inputCostPerToken === when.inputCostPerToken &&
    entry.outputCostPerToken === when.outputCostPerToken
  );
}

/**
 * Apply price corrections to a freshly-loaded table.
 *
 * Defaults to `PRICE_CORRECTIONS` — the list the load path uses — and takes an
 * explicit list so the mechanism stays testable while the live list is empty.
 *
 * Pure and idempotent — a corrected entry no longer matches its own `when`, so
 * re-running is a no-op. Everything the source knows that a correction doesn't
 * describe (`maxInputTokens`, a long-context tier) is preserved.
 */
export function correctPricing(
  table: PricingTable,
  corrections: readonly PriceCorrection[] = PRICE_CORRECTIONS,
): PricingTable {
  let corrected: PricingTable | undefined;
  for (const c of corrections) {
    const entry = ownValue(table, c.model);
    if (!entry || !matches(entry, c.when)) continue;
    corrected ??= { ...table };
    corrected[c.model] = { ...entry, ...c.use };
  }
  return corrected ?? table;
}

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
}

export interface CostBreakdown {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  total: number;
  /** True when the model could not be priced from an exact table entry. */
  estimated: boolean;
}

export const zeroTokens = (): TokenCounts => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  cacheReadTokens: 0,
});

/** Input + output tokens (the "real work" excluding cache). */
export const ioTokens = (t: TokenCounts): number => t.inputTokens + t.outputTokens;

/** Cache tokens (write 5m + 1h + read). */
export const cacheTokens = (t: TokenCounts): number =>
  t.cacheWrite5mTokens + t.cacheWrite1hTokens + t.cacheReadTokens;

/** Prompt-side tokens of a call: everything except the output. This is what
 * the long-context tier keys off, and what `firstPromptTokens` records. */
export const promptTokens = (t: TokenCounts): number =>
  t.inputTokens + t.cacheReadTokens + t.cacheWrite5mTokens + t.cacheWrite1hTokens;

/**
 * Did this call report no tokens at all? Claude Code writes such a stub (model
 * `<synthetic>`) for a rate limit, overload, or login error: no request ran, so
 * its 0 is not a context size and must not enter a context reading.
 */
export const isEmptyCall = (t: TokenCounts): boolean =>
  promptTokens(t) === 0 && t.outputTokens === 0;

/**
 * The rates one API call is billed at. The long-prompt tier switches the WHOLE
 * request to the higher rates once the prompt exceeds the model's threshold —
 * it is not a marginal rate on the excess — so callers pass one call's tokens,
 * never an aggregate (an aggregated mix would trip the threshold spuriously).
 */
export function effectivePricing(pricing: ModelPricing, tokens: TokenCounts): ModelPricing {
  const tier = pricing.longContext;
  if (!tier || promptTokens(tokens) <= tier.threshold) return pricing;
  return { ...tier.rates, maxInputTokens: pricing.maxInputTokens };
}

/** Every rate times `factor` (cache multipliers apply on top of fast mode). */
function scaleRates(p: ModelPricing, factor: number): ModelPricing {
  return {
    inputCostPerToken: p.inputCostPerToken * factor,
    outputCostPerToken: p.outputCostPerToken * factor,
    cacheWrite5mCostPerToken: p.cacheWrite5mCostPerToken * factor,
    cacheWrite1hCostPerToken: p.cacheWrite1hCostPerToken * factor,
    cacheReadCostPerToken: p.cacheReadCostPerToken * factor,
  };
}

export const addTokens = (a: TokenCounts, b: TokenCounts): TokenCounts => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheWrite5mTokens: a.cacheWrite5mTokens + b.cacheWrite5mTokens,
  cacheWrite1hTokens: a.cacheWrite1hTokens + b.cacheWrite1hTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
});

/** Compute a cost breakdown for token counts under a given model's pricing. */
export function computeCost(tokens: TokenCounts, pricing: ModelPricing | undefined): CostBreakdown {
  if (!pricing) {
    return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0, estimated: true };
  }
  const input = tokens.inputTokens * pricing.inputCostPerToken;
  const output = tokens.outputTokens * pricing.outputCostPerToken;
  const cacheWrite =
    tokens.cacheWrite5mTokens * pricing.cacheWrite5mCostPerToken +
    tokens.cacheWrite1hTokens * pricing.cacheWrite1hCostPerToken;
  const cacheRead = tokens.cacheReadTokens * pricing.cacheReadCostPerToken;
  return {
    input,
    output,
    cacheWrite,
    cacheRead,
    total: input + output + cacheWrite + cacheRead,
    estimated: false,
  };
}

export const zeroCost = (): CostBreakdown => ({
  input: 0,
  output: 0,
  cacheWrite: 0,
  cacheRead: 0,
  total: 0,
  estimated: false,
});

export const addCost = (a: CostBreakdown, b: CostBreakdown): CostBreakdown => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  cacheRead: a.cacheRead + b.cacheRead,
  total: a.total + b.total,
  estimated: a.estimated || b.estimated,
});

export interface ResolvedPricing {
  /** The entry of the table the price came from. */
  key: string;
  pricing: ModelPricing;
  /** True when the table prices this very model; false when the price was
   * borrowed (another version of the family, or another provider's entry). */
  exact: boolean;
  /** Fast-mode factor for this model, when known. */
  fastMultiplier?: number;
}

/**
 * A Claude model id taken apart: `us.anthropic.claude-opus-4-7-v1:0`,
 * `claude-opus-4-7@20260416`, `claude-opus-4-7[1m]` and `claude-opus-4-7` all
 * name opus 4.7. Both orders parse (`claude-3-5-haiku-…`, `claude-haiku-4-5`).
 * The date, `latest`, Bedrock revision and `[1m]` decorations are dropped; an
 * id with anything else on it does not parse, so it can never pass for exact.
 */
const CLAUDE_ID =
  /^(?:(.*)[./])?claude-(?:([a-z]+)-(\d{1,2})(?:[-.](\d{1,2}))?|(\d{1,2})(?:[-.](\d{1,2}))?-([a-z]+))(?:-v\d+)?(?:[-@]\d{8})?(?:[-@]latest)?(?:-v\d+(?::\d+)?)?(?:\[\w+\])?$/;

interface ClaudeId {
  /** Provider part, "" for Anthropic's own bare (or `anthropic/`) ids. */
  provider: string;
  family: string;
  version: number[];
}

/** `4.0` and `4` are the same version. */
const trimVersion = (v: number[]): number[] => (v.at(-1) === 0 ? v.slice(0, -1) : v);

function parseClaudeId(id: string): ClaudeId | undefined {
  const m = CLAUDE_ID.exec(id.toLowerCase());
  if (!m) return undefined;
  const provider = m[1] ?? "";
  const version = [m[3] ?? m[5], m[4] ?? m[6]].filter((n) => n !== undefined).map(Number);
  return {
    provider: provider === "anthropic" ? "" : provider,
    family: (m[2] ?? m[7]) as string,
    version: trimVersion(version),
  };
}

/** Do two ids name one model, whoever serves it (`us.anthropic.claude-opus-4-7-v1:0`,
 *  `claude-opus-4-7`)? */
export function isSameModel(a: string, b: string): boolean {
  if (a === b) return true;
  const [x, y] = [parseClaudeId(a), parseClaudeId(b)];
  return !!x && !!y && x.family === y.family && compareVersions(x.version, y.version) === 0;
}

/** Version of an id that did not parse: its short digit runs after `claude`
 * (runs of 6+ digits are dates). Empty when it carries none. */
function looseVersion(id: string): number[] {
  const tail = id.slice(Math.max(0, id.indexOf("claude"))).replace(/-v\d+(:\d+)?/g, "");
  return trimVersion(
    (tail.match(/\d+/g) ?? [])
      .filter((s) => s.length < 6)
      .map(Number)
      .slice(0, 2),
  );
}

function compareVersions(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? -1;
    const y = b[i] ?? -1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

interface TableIndex {
  /** `provider|family|version` → table key. */
  byModel: Map<string, string>;
  /** Anthropic's own entries per family, oldest version first. */
  families: Map<string, { version: number[]; key: string }[]>;
  /** Any provider's first entry per family, for a table with no bare ids. */
  anyProvider: Map<string, string>;
  resolved: Map<string, ResolvedPricing | undefined>;
}

const modelKey = (m: ClaudeId): string => `${m.provider}|${m.family}|${m.version.join(".")}`;

// Indexing scans the whole table (thousands of LiteLLM entries), and the
// analyzer resolves per assistant event — memoize per table instance.
const indexCache = new WeakMap<PricingTable, TableIndex>();

function indexTable(table: PricingTable): TableIndex {
  const cached = indexCache.get(table);
  if (cached) return cached;
  const index: TableIndex = {
    byModel: new Map(),
    families: new Map(),
    anyProvider: new Map(),
    resolved: new Map(),
  };
  for (const key of Object.keys(table)) {
    const id = parseClaudeId(key);
    if (!id) continue;
    const mk = modelKey(id);
    // Several keys can name one model (dated and undated): the plainest wins.
    const prev = index.byModel.get(mk);
    if (prev === undefined || key.length < prev.length) index.byModel.set(mk, key);
    if (!index.anyProvider.has(id.family)) index.anyProvider.set(id.family, key);
    if (id.provider === "") {
      const list = index.families.get(id.family) ?? [];
      list.push({ version: id.version, key });
      index.families.set(id.family, list);
    }
  }
  for (const list of index.families.values())
    list.sort((a, b) => compareVersions(a.version, b.version));
  indexCache.set(table, index);
  return index;
}

/**
 * The closest known relative of an unknown model: the newest version that is
 * not newer than it, else the oldest one known. So `claude-opus-4-9` borrows
 * 4.8's price rather than a later generation's, an id newer than everything
 * borrows the newest, and so does an id with no version to compare.
 */
function nearestInFamily(index: TableIndex, id: string): string | undefined {
  const lower = id.toLowerCase();
  const parsed = parseClaudeId(id);
  const families = new Set([...index.families.keys(), ...index.anyProvider.keys()]);
  const family =
    parsed && families.has(parsed.family)
      ? parsed.family
      : [...families].find((f) => lower.includes(f));
  if (family === undefined) return undefined;
  const known = index.families.get(family);
  if (!known) return index.anyProvider.get(family);
  const version = parsed?.version ?? looseVersion(lower);
  if (version.length === 0) return known.at(-1)?.key;
  const notNewer = known.filter((k) => compareVersions(k.version, version) <= 0);
  return (notNewer.at(-1) ?? known[0])?.key;
}

/**
 * Resolve a session model id (e.g. `claude-opus-4-7`) to pricing.
 *
 * Tries the id as written, then the same model under another spelling (date,
 * `latest`, Bedrock/Vertex decorations, `[1m]`), and only then borrows the
 * nearest version of the family, which is not exact. A provider-prefixed id
 * whose own provider has no entry borrows Anthropic's price for that model and
 * is not exact either: regional endpoints charge a premium the id can't show.
 */
export function resolveModel(table: PricingTable, modelId: string): ResolvedPricing | undefined {
  const index = indexTable(table);
  if (index.resolved.has(modelId)) return index.resolved.get(modelId);

  let key: string | undefined;
  let exact = true;
  // `hasOwn`, not a plain lookup: "constructor" must not find Object's.
  if (Object.hasOwn(table, modelId)) key = modelId;
  else if (Object.hasOwn(table, `anthropic/${modelId}`)) key = `anthropic/${modelId}`;
  else {
    const id = parseClaudeId(modelId);
    if (id) key = index.byModel.get(modelKey(id));
    if (key === undefined) {
      exact = false;
      if (id) key = index.byModel.get(modelKey({ ...id, provider: "" }));
      key ??= nearestInFamily(index, modelId);
    }
  }

  const pricing = key === undefined ? undefined : table[key];
  let result: ResolvedPricing | undefined;
  if (key !== undefined && pricing) {
    const id = parseClaudeId(key);
    const fastMultiplier =
      pricing.fastMultiplier ??
      (id && DOCUMENTED_FAST_MULTIPLIERS.get(`claude-${id.family}-${id.version.join("-")}`));
    result = { key, pricing, exact, ...(fastMultiplier ? { fastMultiplier } : {}) };
  }
  index.resolved.set(modelId, result);
  return result;
}

/**
 * How well a call could be priced: `exact` from the model's own published
 * rates, `estimated` from a borrowed or incomplete rate, `unpriced` when
 * nothing matched and the call counts as $0.
 */
export type PricingQuality = "exact" | "estimated" | "unpriced";

const QUALITY_RANK: Record<PricingQuality, number> = { unpriced: 0, estimated: 1, exact: 2 };

function qualityOf(resolved: ResolvedPricing | undefined, fast: boolean): PricingQuality {
  if (!resolved) return "unpriced";
  return resolved.exact && (!fast || resolved.fastMultiplier) ? "exact" : "estimated";
}

/** Calls of one model (at one speed) that could not be priced exactly. */
export interface PricingGap {
  model: string;
  quality: Exclude<PricingQuality, "exact">;
  /** Set when these calls ran in fast mode. */
  fast?: true;
  /** What they were counted as: $0 when unpriced. */
  cost: number;
  tokens: number;
}

/**
 * Would this table price any of these calls better than when they were priced?
 * The one re-pricing predicate: the indexer re-analyzes a row on it and
 * `index --check` reports the row on it. Exactly priced calls leave no gap, so
 * a changed rate alone never re-prices a session (`index --rebuild` does).
 */
export function pricedBetterNow(table: PricingTable, gaps: readonly PricingGap[]): boolean {
  return gaps.some(
    (g) =>
      QUALITY_RANK[qualityOf(resolveModel(table, g.model), g.fast === true)] >
      QUALITY_RANK[g.quality],
  );
}

export interface PricedCall {
  cost: CostBreakdown;
  quality: PricingQuality;
  resolved?: ResolvedPricing;
  /** The rates the call was billed at (long-prompt tier or fast mode applied). */
  rates?: ModelPricing;
}

/**
 * Price one de-duplicated API call: model, long-prompt tier, fast mode.
 *
 * Fast mode is a multiple of the base rates at any prompt size, so it replaces
 * the long-prompt tier rather than stacking on it. With no known multiplier the
 * call keeps the standard rate and is flagged, never guessed.
 */
export function priceCall(
  table: PricingTable,
  model: string | undefined,
  tokens: TokenCounts,
  fast = false,
): PricedCall {
  const resolved = model ? resolveModel(table, model) : undefined;
  let pricing: ModelPricing | undefined;
  if (resolved) {
    pricing =
      fast && resolved.fastMultiplier
        ? scaleRates(resolved.pricing, resolved.fastMultiplier)
        : effectivePricing(resolved.pricing, tokens);
  }
  const cost = computeCost(tokens, pricing);
  // A zero-token call costs $0 under any table, so an unpriceable model on it
  // (Claude Code's "<synthetic>" error stubs) must not flag the session's real
  // spend as heuristic.
  const quality = isEmptyCall(tokens) ? "exact" : qualityOf(resolved, fast);
  cost.estimated = quality !== "exact";
  return { cost, quality, resolved, rates: pricing };
}
