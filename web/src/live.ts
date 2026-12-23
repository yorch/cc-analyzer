import type { LiveResponse } from "../../src/core/api-types.ts";
import type { CostBasis } from "../../src/core/cost-framing.ts";
import type { IndexStatus } from "../../src/core/index-status-types.ts";

// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.

/** What an open page knows about the server between its own requests. */
export interface LiveState {
  costBasis: CostBasis;
  /** Null until the first answer. */
  status: IndexStatus | null;
  /** Bumped when payloads already on screen are out of date: every `useAsync`
   *  and the shared project list refetch on it, so no two views on one page can
   *  describe different indexes. */
  epoch: number;
}

export interface LiveDeps {
  live: () => Promise<LiveResponse>;
  /** The full source-vs-index comparison. It stats every transcript, so it runs
   *  far less often than `live`. */
  status: () => Promise<IndexStatus>;
  /** Drop cached payloads; runs before the epoch moves. */
  onChange: () => void;
  now?: () => number;
}

/**
 * Notices an index or cost-basis change made by another process (`cc-analyzer
 * index`, `cc-analyzer cost-basis`) while the page is open. A failed check
 * changes nothing: the views report an unreachable server themselves. The first
 * answer after one counts as a change, so that a view showing that error, or
 * whose own request failed meanwhile, asks again.
 */
export function createLive({ live, status, onChange, now = Date.now }: LiveDeps) {
  let state: LiveState = { costBasis: "api", status: null, epoch: 0 };
  let seen: LiveResponse | null = null;
  let statusAt = Number.NEGATIVE_INFINITY;
  let unreachable = false;
  let running: Promise<void> | null = null;
  /** Bumped by a local write, so an answer asked for before it is ignored. */
  let writes = 0;
  const listeners = new Set<() => void>();
  const set = (next: Partial<LiveState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const outdated = () => {
    onChange();
    return state.epoch + 1;
  };

  async function run(maxStatusAgeMs: number): Promise<void> {
    const startedAt = writes;
    const next = await live().catch((error) => {
      unreachable = true;
      throw error;
    });
    if (startedAt !== writes) return;
    const previous = seen;
    seen = next;
    const moved =
      unreachable ||
      (previous !== null &&
        (previous.revision !== next.revision || previous.costBasis !== next.costBasis));
    unreachable = false;
    if (moved) set({ costBasis: next.costBasis, epoch: outdated() });
    else if (state.costBasis !== next.costBasis) set({ costBasis: next.costBasis });
    const refreshed = previous?.lastRefreshedAt !== next.lastRefreshedAt;
    if (refreshed || now() - statusAt >= maxStatusAgeMs) {
      const fresh = await status();
      statusAt = now();
      set({ status: fresh });
    }
  }

  return {
    get: (): LiveState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Ask what changed. `maxStatusAgeMs`: how old the staleness figures may be
     *  before the full comparison runs again. */
    check(maxStatusAgeMs: number): Promise<void> {
      running ??= run(maxStatusAgeMs)
        .catch(() => {})
        .finally(() => {
          running = null;
        });
      return running;
    },
    /** This page just saved a basis. Always a refresh: a payload can be ahead of
     *  or behind what the last check saw. */
    basisSaved(costBasis: CostBasis): void {
      writes++;
      if (seen) seen = { ...seen, costBasis };
      set({ costBasis, epoch: outdated() });
    },
  };
}
