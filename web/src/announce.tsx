/**
 * The page's one polite live region. It is mounted for good by the app shell: a
 * region inserted together with its text is often not read at all, and several
 * regions talk over each other.
 */
import { useEffect, useRef } from "react";

const REGION_ID = "live-region";
/** Long enough that typing a word is one announcement, not one per letter. */
const QUIET_MS = 600;

let timer: number | undefined;

export function LiveRegion() {
  return <div id={REGION_ID} className="sr-only" role="status" aria-live="polite" />;
}

/** Say `text` to assistive tech once things settle. A later call replaces an
 *  earlier one that was not said yet. */
export function announce(text: string) {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    const region = document.getElementById(REGION_ID);
    if (!region) return;
    // The same words twice are no change, so nothing would be read.
    region.textContent = region.textContent === text ? `${text}\u00a0` : text;
  }, QUIET_MS);
}

/**
 * Announce a filter's result count whenever `query` changes. Not on arrival and
 * not when only the data changed: nobody typed anything then. `result` is what
 * the list now holds, e.g. "3 of 8 projects".
 */
export function useFilterStatus(query: string, result: string) {
  const said = useRef(query);
  useEffect(() => {
    if (said.current === query) return;
    said.current = query;
    announce(result);
  }, [query, result]);
}

/** `useFilterStatus` for a page that knows its counts only once it has data. */
export function FilterStatus({ query, result }: { query: string; result: string }) {
  useFilterStatus(query, result);
  return null;
}
