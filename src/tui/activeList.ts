import { useSyncExternalStore } from "react";

/**
 * The filterable list that has the keyboard, as far as others must know it.
 *
 * `/` and `?` are global shortcuts (session search, help), but once a filter has
 * text they are ordinary filter characters. The filter and the App's global
 * handler both see every keypress, so the active list publishes its state here:
 * the App's handler consults it, and the key bar shows only keys that work.
 */
export interface ActiveList {
  /** Its filter holds text. */
  typing: boolean;
  /** Rows to move between: none, one, or more. */
  rows: 0 | 1 | 2;
}

let active: ActiveList | null = null;
const listeners = new Set<() => void>();

export function setActiveList(next: ActiveList | null): void {
  if (active?.typing === next?.typing && active?.rows === next?.rows) return;
  active = next;
  for (const listener of listeners) listener();
}

export const isFilterTyping = (): boolean => active?.typing === true;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const read = () => active;

export const useActiveList = (): ActiveList | null => useSyncExternalStore(subscribe, read, read);
