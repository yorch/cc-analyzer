import { useEffect, useRef, useState } from "react";
import { errorText } from "./api-error.ts";
import { cachedFetch, invalidate, peek } from "./cache.ts";
import { useEpoch } from "./live-store.ts";

export interface AsyncState<T> {
  data: T | null;
  error: string | null;
  /** The rejection as caught, unstringified — lets a call site narrow it (e.g.
   *  `ambiguousProjectCandidates`) instead of pattern-matching `error` text. */
  errorCause: unknown;
  /** Why the last refresh failed while `data` is still the answer before it. */
  staleCause: unknown;
  /** True only while there is nothing to show yet (first load). A refetch with
   *  data already on screen sets `refreshing` instead, so views don't blank. */
  loading: boolean;
  /** True while any fetch is in flight, including a revalidation. */
  refreshing: boolean;
  retry: () => void;
}

const NO_ERROR = { error: null, errorCause: null, staleCause: null };

/** Minimal data-fetching hook: runs `fn` when `deps` change. Previous data is
 *  kept while the next fetch is in flight; the in-flight request is aborted
 *  when deps change or the component unmounts.
 *
 *  With `cacheKey`, the payload goes through the shared keyed cache (`cache.ts`):
 *  a fresh entry paints on first render, concurrent callers share one request
 *  (which therefore isn't tied to this hook's abort signal — an aborted hook
 *  just ignores the result), and `retry()` bypasses the cache.
 *
 *  Every hook also refetches when the page notices a new index or cost basis
 *  (`live.ts`). That refresh is the page's own idea, so if it fails, what is on
 *  screen stays and `staleCause` says why. */
export function useAsync<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  deps: unknown[],
  cacheKey?: string,
): AsyncState<T> {
  const [attempt, setAttempt] = useState(0);
  const epoch = useEpoch();
  const fetchedEpoch = useRef(epoch);
  const [state, setState] = useState<Omit<AsyncState<T>, "retry" | "loading">>(() => {
    const hit = cacheKey === undefined ? undefined : peek<T>(cacheKey);
    return { data: hit ?? null, ...NO_ERROR, refreshing: hit === undefined };
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps are supplied by the caller; attempt is the explicit retry trigger
  useEffect(() => {
    void attempt;
    const refresh = fetchedEpoch.current !== epoch;
    fetchedEpoch.current = epoch;
    const controller = new AbortController();
    const hit = cacheKey === undefined ? undefined : peek<T>(cacheKey);
    if (hit !== undefined) {
      setState({ data: hit, ...NO_ERROR, refreshing: false });
      return;
    }
    setState((prev) => ({ ...prev, error: null, errorCause: null, refreshing: true }));
    const request =
      cacheKey === undefined
        ? fn(controller.signal)
        : cachedFetch(cacheKey, () => fn(new AbortController().signal));
    request.then(
      (data) => {
        if (controller.signal.aborted) return;
        setState({ data, ...NO_ERROR, refreshing: false });
      },
      (err) => {
        if (controller.signal.aborted) return;
        setState((prev) =>
          refresh && prev.data !== null
            ? { ...prev, staleCause: err, refreshing: false }
            : {
                ...NO_ERROR,
                data: null,
                error: errorText(err),
                errorCause: err,
                refreshing: false,
              },
        );
      },
    );
    return () => controller.abort();
  }, [...deps, attempt, epoch]);
  return {
    ...state,
    loading: state.refreshing && state.data === null,
    retry: () => {
      if (cacheKey !== undefined) invalidate(cacheKey);
      setAttempt((value) => value + 1);
    },
  };
}
