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
 * - what a rewound conversation left behind: a call is compared with the call it
 *   continues from (`parentUuid`), so new content after a rewind is new;
 * - a prompt that lost content without saying so (cleared tool results) unless
 *   less than half of the old prefix was read back, and never when less than half of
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
  /** The cache had expired: the conversation paused for longer than the TTL it
   * was written with. */
  idle: boolean;
  /** The cache had expired with no such pause: another model (or speed) was in
   * use all that time. */
  switched: boolean;
}

/** How many recent events a session remembers its call for; see `callOf`. */
const REMEMBERED_EVENTS = 20_000;

interface CachedPrefix {
  tokens: number;
  ttlMs: number;
}

/** What a call left in the cache, by model and speed: its own prefix, and what
 * the calls it descends from left for the others. */
interface CallNode {
  chain: ChainState;
  prefixes: ReadonlyMap<string, CachedPrefix>;
}

/** One conversation since it started or was last compacted. */
interface ChainState {
  /** Before any call: nothing is cached. */
  root: CallNode;
  latest: CallNode;
  /** Identity of the latest call, whose other lines follow it. */
  latestId?: string;
  /** Last time any call was made, and last time per model and speed, cached or not. */
  activeMs?: number;
  usedMs: Map<string, number>;
  /** When a pause at least this long last ended. */
  silence5mEnd?: number;
  silence1hEnd?: number;
}

const writeTokens = (t: TokenCounts): number => t.cacheWrite5mTokens + t.cacheWrite1hTokens;

/** Fed every event and every de-duplicated call in order; answers which calls were rewrites. */
export class CacheRewriteTracker {
  private readonly chains = new Map<string, ChainState>();
  /**
   * The call each recent event descends from, through `parentUuid`: after a
   * rewind that is not the chain's latest one, and the new prompt can only be
   * expected to read what was cached where it branched off. Bounded, so a long
   * session costs no more memory; an event whose parent is unknown (an older or
   * unreadable line, a file without links) simply follows the latest call.
   */
  private readonly callOf = new Map<string, CallNode>();

  private chain(id: string): ChainState {
    let state = this.chains.get(id);
    if (!state) {
      const usedMs = new Map<string, number>();
      state = { usedMs } as ChainState;
      state.root = { chain: state, prefixes: new Map() };
      state.latest = state.root;
      this.chains.set(id, state);
    }
    return state;
  }

  private remember(uuid: string | undefined, node: CallNode): void {
    if (!uuid) return;
    this.callOf.set(uuid, node);
    if (this.callOf.size > REMEMBERED_EVENTS) {
      this.callOf.delete(this.callOf.keys().next().value as string);
    }
  }

  /** The chain's context was replaced (a compaction): nothing is comparable. */
  reset(chain: string): void {
    this.chains.delete(chain);
  }

  /**
   * Place an event in the conversation; `callId` names the call an assistant line
   * belongs to. Goes before `observe` and, for a compaction, after `reset`.
   */
  follow(chain: string, uuid?: string, parentUuid?: string | null, callId?: string): void {
    const state = this.chain(chain);
    const isCall = callId !== undefined;
    // An explicit null starts the conversation over (a rewind to its first prompt).
    const parent = parentUuid === null && !isCall ? state.root : this.callOf.get(parentUuid ?? "");
    const sameCall = isCall && callId === state.latestId;
    // Another chain's call, or one from before a compaction, says nothing here.
    this.remember(uuid, !sameCall && parent?.chain === state ? parent : state.latest);
  }

  /** `cache` names what a cached prefix belongs to besides its chain: the model and speed. */
  observe(
    chain: string,
    cache: string,
    tokens: TokenCounts,
    ms: number | undefined,
    uuid?: string,
    callId?: string,
  ): Omit<CacheRewrite, "cost"> | undefined {
    const state = this.chain(chain);
    const prompt = promptTokens(tokens);
    const usedMs = state.usedMs.get(cache);
    if (ms !== undefined && prompt > 0) {
      state.usedMs.set(cache, ms);
      const pause = ms - (state.activeMs ?? ms);
      if (pause >= CACHE_TTL_5M_MS) state.silence5mEnd = ms;
      if (pause >= CACHE_TTL_1H_MS) state.silence1hEnd = ms;
      state.activeMs = Math.max(ms, state.activeMs ?? ms);
    }
    const written = writeTokens(tokens);
    const read = tokens.cacheReadTokens;
    // Nothing cached (an error stub, caching off): no evidence either way.
    if (written + read === 0) return undefined;
    const from = (uuid && this.callOf.get(uuid)) || state.latest;
    const before = from.prefixes.get(cache);
    const prefix: CachedPrefix = {
      tokens: read + written,
      // A read-only call renews the prefix but keeps the TTL it was written with.
      ttlMs:
        written === 0
          ? (before?.ttlMs ?? CACHE_TTL_5M_MS)
          : tokens.cacheWrite5mTokens === 0
            ? CACHE_TTL_1H_MS
            : CACHE_TTL_5M_MS,
    };
    const node = { chain: state, prefixes: new Map(from.prefixes).set(cache, prefix) };
    state.latest = node;
    state.latestId = callId;
    this.remember(uuid, node);
    if (!before) return undefined;
    const rewritten = Math.min(written, before.tokens - read);
    if (rewritten < MIN_REWRITE_TOKENS) return undefined;
    if (prompt < before.tokens && (read >= before.tokens / 2 || prompt < before.tokens / 2)) {
      return undefined;
    }
    const expired = ms !== undefined && usedMs !== undefined && ms - usedMs >= before.ttlMs;
    // Expired because the whole conversation paused, or only this model did?
    const silence = before.ttlMs === CACHE_TTL_1H_MS ? state.silence1hEnd : state.silence5mEnd;
    const idle = expired && silence !== undefined && silence > usedMs;
    return { tokens: rewritten, idle, switched: expired && !idle };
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

/** Consecutive rewrites on one chain that no expired cache explains. */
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
  /** The part of the three above that followed an idle gap. */
  idleRewrites: number;
  idleRewriteTokens: number;
  idleRewriteCost: number;
  /** The part that went back to a model left for longer than its cache lives. */
  switchRewrites: number;
  switchRewriteTokens: number;
  switchRewriteCost: number;
  /** Cost of the remaining writes the session's reads did not cover. */
  unreadCost: number;
  /** The costliest run that no expired cache explains. */
  worstRun?: CacheRewriteRun;
}
