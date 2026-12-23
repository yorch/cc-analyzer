import { useEffect } from "react";
import type { ActiveList } from "./activeList.ts";

/** Key hints as the key bar takes them, without the ones that do nothing now. */
export const hints = (...parts: (string | false | undefined)[]): string =>
  parts.filter(Boolean).join(" · ");

/** The hints of a filterable list in its current state. */
export function listHints(
  list: ActiveList | null,
  { esc, sort = true, opens = true }: { esc: string; sort?: boolean; opens?: boolean },
): string {
  const { typing, rows } = list ?? { typing: false, rows: 2 };
  return hints(
    "type filter",
    sort && rows > 1 && "tab sort",
    rows > 1 && "↑↓ move",
    opens && rows > 0 && "↵ open",
    // Once a filter holds text, `/` is a character of it.
    typing ? "esc clear filter" : `esc ${esc} · / search`,
  );
}

/** Tell the App which keys work in this view. `undefined` leaves it to a view inside. */
export function useHints(
  report: ((text: string) => void) | undefined,
  text: string | undefined,
): void {
  useEffect(() => {
    if (text !== undefined) report?.(text);
  }, [report, text]);
}
