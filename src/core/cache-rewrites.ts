/**
 * Avoidable prompt-cache rewrites: the one definition behind every cache-waste
 * number (session diagnostics, the index, Insights, the digest).
 *
 * A session-wide read:write ratio cannot see them: a few cached calls after each
 * rewrite make the session look amortized. So each call is compared with what
 * the call before it left in the cache. That call read `r` and wrote `w`, so a
 * healthy next call reads `r + w` back and writes only what is new. Whatever it
 * reads short of that, and writes again, was paid for twice.
 *
 * What is NOT a rewrite, each because the write bought something new:
 * - the first write of a chain (a chain has its own context, so the main chain
 *   and every subagent are followed separately);
 * - tokens beyond the earlier prefix (new content, however large);
 * - the write after a compaction: the conversation was replaced, not re-sent;
 * - the first write after a switch to another model or to fast mode: each has
 *   its own cache. Going back is judged against what that model had cached;
 * - a prompt that lost content (a rewind, cleared tool results) unless less
 *   than half of the old prefix was read back, and never when less than half of
 *   the old prefix can still be in it: the tokens then differ, so nothing shows
 *   that they were paid for before.
 *
 * It stays an estimate: the transcript has token counts, not cache keys. Bun-free.
 */

import type { ModelPricing, TokenCounts } from "./pricing.ts";
import { promptTokens } from "./pricing.ts";

/** Prompt-cache lifetimes. Every read or write of the prefix restarts them. */
const CACHE_TTL_5M_MS = 5 * 60_000;
const CACHE_TTL_1H_MS = 60 * 60_000;

/** Smallest prompt the API caches for most models; a shortfall below it is a
 * breakpoint moving, not a lost prefix. */
const MIN_REWRITE_TOKENS = 1024;

export interface CacheRewrite {
  /** Tokens written again although an earlier call had cached them. */
  tokens: number;
  /** What writing them cost beyond reading them back. */
  cost: number;
  /** The cache had expired: the gap outlasted the TTL it was written with. */
  idle: boolean;
}

interface CachedPrefix {
  tokens: number;
  ttlMs: number;
  ms?: number;
}

const writeTokens = (t: TokenCounts): number => t.cacheWrite5mTokens + t.cacheWrite1hTokens;

/** Fed every de-duplicated call in order; answers which of them were rewrites. */
export class CacheRewriteTracker {
  private readonly chains = new Map<string, Map<string, CachedPrefix>>();

  /** The chain's context was replaced (a compaction): nothing is comparable. */
  reset(chain: string): void {
    this.chains.delete(chain);
  }

  /** `cache` names what a cached prefix belongs to besides its chain: the model and speed. */
  observe(
    chain: string,
    cache: string,
    tokens: TokenCounts,
    ms: number | undefined,
  ): Omit<CacheRewrite, "cost"> | undefined {
    const written = writeTokens(tokens);
    const read = tokens.cacheReadTokens;
    // Nothing cached (an error stub, caching off): no evidence either way.
    if (written + read === 0) return undefined;
    let prefixes = this.chains.get(chain);
    if (!prefixes) {
      prefixes = new Map();
      this.chains.set(chain, prefixes);
    }
    const before = prefixes.get(cache);
    prefixes.set(cache, {
      tokens: read + written,
      // A read-only call renews the prefix but keeps the TTL it was written with.
      ttlMs:
        written === 0
          ? (before?.ttlMs ?? CACHE_TTL_5M_MS)
          : tokens.cacheWrite5mTokens === 0
            ? CACHE_TTL_1H_MS
            : CACHE_TTL_5M_MS,
      ms: ms ?? before?.ms,
    });
    if (!before) return undefined;
    const rewritten = Math.min(written, before.tokens - read);
    if (rewritten < MIN_REWRITE_TOKENS) return undefined;
    const prompt = promptTokens(tokens);
    if (prompt < before.tokens && (read >= before.tokens / 2 || prompt < before.tokens / 2)) {
      return undefined;
    }
    const idle = ms !== undefined && before.ms !== undefined && ms - before.ms >= before.ttlMs;
    return { tokens: rewritten, idle };
  }
}

/** The rewritten share of a call's cache write, and its premium over a read. */
export function rewriteCost(
  tokens: number,
  call: TokenCounts,
  cacheWriteCost: number,
  rates: ModelPricing | undefined,
): { written: number; premium: number } {
  const written = (cacheWriteCost * tokens) / writeTokens(call);
  return {
    written,
    premium: Math.max(0, written - tokens * (rates?.cacheReadCostPerToken ?? 0)),
  };
}

/** Consecutive rewrites on one chain with no idle gap to explain them. */
export interface CacheRewriteRun {
  calls: number;
  tokens: number;
  /** The premium over reading, as in `CacheRewrite`. */
  cost: number;
  /** Everything these calls paid to write cache, new content included. */
  writeCost: number;
  /** Zero-based turn the run started in; absent before the first prompt. */
  turnIndex?: number;
}

/** A session's cache waste: rewrites plus writes that nothing ever read. The two
 * never overlap; the second is worked out over the writes the first left. */
export interface CacheWaste {
  rewrites: number;
  rewriteTokens: number;
  rewriteCost: number;
  /** The part of the three above that followed an expired cache. */
  idleRewrites: number;
  idleRewriteTokens: number;
  idleRewriteCost: number;
  /** Cost of the remaining writes the session's reads did not cover. */
  unreadCost: number;
  /** The costliest run without an idle gap. */
  worstRun?: CacheRewriteRun;
}
