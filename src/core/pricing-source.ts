import { statSync } from "node:fs";
import bundled from "./bundled-pricing.json" with { type: "json" };
import { pricingCachePath, pricingFailurePath } from "./paths.ts";
import { correctPricing, type ModelPricing, type PricingTable } from "./pricing.ts";
import { writeStateFile } from "./state-files.ts";

export const LITELLM_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/** Pricing snapshot compiled into the binary; used when network is unavailable. */
export const bundledPricing: PricingTable = bundled as PricingTable;

interface LiteLLMEntry {
  litellm_provider?: string;
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
  cache_read_input_token_cost?: number;
  max_input_tokens?: number;
  /** Billing multipliers; only `fast` (fast mode) is read. */
  provider_specific_entry?: unknown;
  /** Long-prompt tier fields: `<rate field>_above_<N>k_tokens`. */
  [field: `${string}_tokens`]: number | undefined;
}

/**
 * The long-prompt tier, when the source prices one. The threshold is read from
 * the field name (`…_above_100k_tokens`), never assumed: a tier published at a
 * size this code had not heard of would otherwise be dropped silently. Missing
 * companion fields fall back to Anthropic's published long-context multipliers
 * (output 1.5x base; cache write 1.25x/2x and read 0.1x of the tier's input).
 */
function mapLongContext(entry: LiteLLMEntry, output: number): ModelPricing["longContext"] {
  const fields = entry as Record<string, unknown>;
  const sizes = Object.keys(fields)
    .map((k) => /^input_cost_per_token_above_(\d+)k_tokens$/.exec(k)?.[1])
    .filter((n) => n !== undefined && typeof fields[tierField(n)] === "number")
    .map(Number);
  if (sizes.length === 0) return undefined;
  const k = Math.min(...sizes);
  const rate = (field: string, fallback: number): number => {
    const v = fields[`${field}_above_${k}k_tokens`];
    return typeof v === "number" ? v : fallback;
  };
  const input = rate("input_cost_per_token", 0);
  return {
    threshold: k * 1000,
    rates: {
      inputCostPerToken: input,
      outputCostPerToken: rate("output_cost_per_token", output * 1.5),
      cacheWrite5mCostPerToken: rate("cache_creation_input_token_cost", input * 1.25),
      cacheWrite1hCostPerToken: rate("cache_creation_input_token_cost_above_1hr", input * 2),
      cacheReadCostPerToken: rate("cache_read_input_token_cost", input * 0.1),
    },
  };
}

const tierField = (k: string): string => `input_cost_per_token_above_${k}k_tokens`;

function mapFastMultiplier(entry: LiteLLMEntry): number | undefined {
  const specific = entry.provider_specific_entry;
  if (typeof specific !== "object" || specific === null) return undefined;
  const fast = (specific as { fast?: unknown }).fast;
  return isMultiplier(fast) ? fast : undefined;
}

const isMultiplier = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0;

/** Map a raw LiteLLM model entry to our pricing shape, or null if unpriceable. */
export function mapLiteLLMEntry(entry: LiteLLMEntry): ModelPricing | null {
  const input = entry.input_cost_per_token;
  const output = entry.output_cost_per_token;
  if (typeof input !== "number" || typeof output !== "number") return null;
  const maxInput = entry.max_input_tokens;
  const longContext = mapLongContext(entry, output);
  const fastMultiplier = mapFastMultiplier(entry);
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheWrite5mCostPerToken: entry.cache_creation_input_token_cost ?? input * 1.25,
    cacheWrite1hCostPerToken: entry.cache_creation_input_token_cost_above_1hr ?? input * 2,
    cacheReadCostPerToken: entry.cache_read_input_token_cost ?? input * 0.1,
    ...(Number.isFinite(maxInput) && (maxInput as number) > 0 ? { maxInputTokens: maxInput } : {}),
    ...(longContext ? { longContext } : {}),
    ...(fastMultiplier ? { fastMultiplier } : {}),
  };
}

/** Convert the full LiteLLM JSON document into a pricing table. */
export function parseLiteLLMTable(raw: unknown): PricingTable {
  const table: PricingTable = {};
  if (typeof raw !== "object" || raw === null) return table;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const mapped = mapLiteLLMEntry(value as LiteLLMEntry);
    if (mapped) table[key] = mapped;
  }
  return table;
}

export interface LoadPricingOptions {
  /** Refetch when the cache is older than this (ms). Default 7 days. */
  maxAgeMs?: number;
  /** Force a network refresh regardless of cache age. */
  force?: boolean;
  /** Injectable fetch for testing (minimal signature). */
  fetchImpl?: (url: string) => Promise<Response>;
}

export interface LoadedPricing {
  table: PricingTable;
  source: "cache" | "remote" | "bundled";
}

/** Bump when the cached table's shape gains load-bearing fields: a cache
 * written by an older binary is then refreshed (or bundled pricing used)
 * instead of silently serving entries that lack the new data. v2 added
 * `maxInputTokens` (the context-window limit the charts draw); v3 added
 * `above200k` (the long-context tier rates); v4 replaced it with `longContext`
 * (the threshold travels with the rates) and added `fastMultiplier`. */
export const CACHE_FORMAT_VERSION = 4;

interface CacheFile {
  fetchedAt: number;
  formatVersion?: number;
  table: PricingTable;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/** After a failed refresh, wait this long before trying the network again, so
 * an offline machine pays the timeout once an hour and not on every command. */
const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000;

/** With a cached table to fall back on, don't hold a command up for long. */
const TIMEOUT_MS = 10_000;
const TIMEOUT_WITH_CACHE_MS = 3_000;

/** Is `at` within the last `windowMs`? A stamp in the future (the clock was set
 * back since) says nothing about age, so it never counts as recent. */
function isRecent(at: number, windowMs: number): boolean {
  const age = Date.now() - at;
  return age >= 0 && age < windowMs;
}

/**
 * Load the pricing table: fresh cache -> remote fetch -> stale cache -> bundled.
 * Never throws for network reasons; always returns a usable table.
 *
 * `correctPricing` runs here, at the one boundary every source path passes
 * through, so a correction can't apply to the remote table and miss the cached
 * or bundled one. It runs *after* the cache write on purpose: the cache stores
 * what the source said, and corrections are re-derived on read, so editing
 * `PRICE_CORRECTIONS` takes effect without invalidating anyone's cache.
 */
export async function loadPricing(opts: LoadPricingOptions = {}): Promise<LoadedPricing> {
  const loaded = await loadPricingSource(opts);
  return { ...loaded, table: correctPricing(loaded.table) };
}

/**
 * For a process that outlives its price list (`serve`): each call answers the
 * cached list when another command replaced it since, else undefined. Never goes
 * to the network. Create it before the first `loadPricing()`, so that a list that
 * load writes counts as new, and one it could not write never replaces the newer
 * one in memory.
 */
export function watchCachedPricing(): () => Promise<PricingTable | undefined> {
  const path = pricingCachePath();
  const stamp = () => {
    const s = statSync(path, { throwIfNoEntry: false });
    return s && `${s.ino}:${s.size}:${s.mtimeMs}`;
  };
  let seen = stamp();
  return async () => {
    const now = stamp();
    if (now === undefined || now === seen) return undefined;
    const cached = await readCache(path);
    seen = now;
    return cached ? correctPricing(withBundled(cached.table)) : undefined;
  };
}

/**
 * Remote/cached tables overlay the bundled snapshot: ids LiteLLM has since
 * dropped keep their bundled prices, so old sessions do not lose pricing.
 * The cache itself stores only what the source said.
 */
function withBundled(table: PricingTable): PricingTable {
  return { ...bundledPricing, ...table };
}

/** The uncorrected table, exactly as the source published it. */
async function loadPricingSource(opts: LoadPricingOptions): Promise<LoadedPricing> {
  const maxAgeMs = opts.maxAgeMs ?? SEVEN_DAYS_MS;
  // Bound the refresh: without a timeout, a hung network would stall every
  // command that loads pricing (analyze, index, serve, the TUI) indefinitely.
  const cachePath = pricingCachePath();
  const cached = await readCache(cachePath);
  const timeout = cached && !opts.force ? TIMEOUT_WITH_CACHE_MS : TIMEOUT_MS;
  const fetchImpl =
    opts.fetchImpl ?? ((url: string) => fetch(url, { signal: AbortSignal.timeout(timeout) }));
  const offline = (): LoadedPricing =>
    cached
      ? { table: withBundled(cached.table), source: "cache" }
      : { table: bundledPricing, source: "bundled" };

  if (!opts.force) {
    if (cached && isRecent(cached.fetchedAt, maxAgeMs)) return offline();
    if (isRecent(await readLastFailure(), RETRY_AFTER_FAILURE_MS)) return offline();
  }

  try {
    const res = await fetchImpl(LITELLM_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const table = parseLiteLLMTable(await res.json());
    if (Object.keys(table).length === 0) throw new Error("empty pricing table");
    try {
      const cache = { fetchedAt: Date.now(), formatVersion: CACHE_FORMAT_VERSION, table };
      writeStateFile(cachePath, JSON.stringify(cache satisfies CacheFile));
    } catch {
      // A failed cache write (read-only state dir, disk full) must not discard
      // the table we just fetched.
    }
    return { table: withBundled(table), source: "remote" };
  } catch {
    recordFailure();
    return offline();
  }
}

/** When the last refresh failed (epoch ms), or 0. */
async function readLastFailure(): Promise<number> {
  try {
    return Number(await Bun.file(pricingFailurePath()).text()) || 0;
  } catch {
    return 0;
  }
}

function recordFailure(): void {
  try {
    writeStateFile(pricingFailurePath(), String(Date.now()));
  } catch {
    // Unwritable state dir: the next command simply tries the network again.
  }
}

/** Are these five base rates all finite numbers? */
function hasFiniteRates(p: Record<string, unknown>): boolean {
  return (
    Number.isFinite(p.inputCostPerToken) &&
    Number.isFinite(p.outputCostPerToken) &&
    Number.isFinite(p.cacheWrite5mCostPerToken) &&
    Number.isFinite(p.cacheWrite1hCostPerToken) &&
    Number.isFinite(p.cacheReadCostPerToken)
  );
}

/** A pricing entry is usable only if every rate is a finite number. A
 * malformed optional tier is dropped rather than invalidating the entry. */
function isValidEntry(e: unknown): e is ModelPricing {
  if (typeof e !== "object" || e === null) return false;
  const p = e as Record<string, unknown>;
  if (!hasFiniteRates(p)) return false;
  const tier = p.longContext as { threshold?: unknown; rates?: unknown } | null | undefined;
  if (
    tier !== undefined &&
    !(
      typeof tier === "object" &&
      tier !== null &&
      Number.isFinite(tier.threshold) &&
      typeof tier.rates === "object" &&
      tier.rates !== null &&
      hasFiniteRates(tier.rates as Record<string, unknown>)
    )
  )
    delete p.longContext;
  if (p.fastMultiplier !== undefined && !isMultiplier(p.fastMultiplier)) delete p.fastMultiplier;
  return true;
}

async function readCache(path: string): Promise<CacheFile | null> {
  try {
    const file = Bun.file(path);
    if (!(await file.exists())) return null;
    const data = (await file.json()) as CacheFile;
    if (typeof data.fetchedAt !== "number" || typeof data.table !== "object" || data.table === null)
      return null;
    // A pre-upgrade cache lacks fields newer code depends on; rejecting it
    // falls through to a refetch, and offline to the bundled snapshot.
    if (data.formatVersion !== CACHE_FORMAT_VERSION) return null;
    // A corrupted cache (string rates, nulls) would silently yield NaN costs
    // for every session — drop invalid entries, and reject an unusable cache.
    for (const [key, entry] of Object.entries(data.table)) {
      if (!isValidEntry(entry)) delete data.table[key];
    }
    if (Object.keys(data.table).length === 0) return null;
    return data;
  } catch {
    return null;
  }
}
