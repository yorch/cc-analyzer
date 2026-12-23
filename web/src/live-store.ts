import { useSyncExternalStore } from "react";
import { api, type CostWords, costWords } from "./api.ts";
import { invalidateAll } from "./cache.ts";
import { createLive, type LiveState } from "./live.ts";

const LIVE_INTERVAL_MS = 30_000;
/** How old the staleness figures may get before each kind of check redoes them. */
const STATUS_AGE = { focus: 30_000, navigation: 60_000, interval: 5 * 60_000 } as const;

const live = createLive({ live: api.live, status: api.indexStatus, onChange: invalidateAll });

export const checkLive = (why: keyof typeof STATUS_AGE): Promise<void> =>
  live.check(STATUS_AGE[why]);
export const costBasisSaved = live.basisSaved;

/** Re-check while the page is looked at, and when the reader comes back to it. */
export function watchLive(): void {
  const visible = () => document.visibilityState === "visible";
  const onReturn = () => {
    if (visible()) void checkLive("focus");
  };
  window.addEventListener("focus", onReturn);
  document.addEventListener("visibilitychange", onReturn);
  window.setInterval(() => {
    if (visible()) void checkLive("interval");
  }, LIVE_INTERVAL_MS);
}

export function useLiveState(): LiveState {
  return useSyncExternalStore(live.subscribe, live.get, live.get);
}

export function useEpoch(): number {
  return useSyncExternalStore(
    live.subscribe,
    () => live.get().epoch,
    () => live.get().epoch,
  );
}

/** Money words for a view whose own payload carries no cost basis. */
export function useCostWords(): CostWords {
  return costWords(useLiveState().costBasis);
}
