import { Box, useInput } from "ink";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { hasTerms, words } from "../../core/search-words.ts";
import { setActiveList } from "../activeList.ts";
import { clampWindow, scrollOffset } from "../scroll.ts";
import { palette, role } from "../theme.ts";
import { useLive } from "../useLive.ts";
import { Text } from "./Text.tsx";
import { Empty, ScrollRange } from "./ui.tsx";

export interface FilterableListProps<T> {
  items: T[];
  /** Text used to match an item against the filter query. */
  filterText?: (item: T) => string;
  /** Looks for the query somewhere larger than `items`, instead of `filterText`:
   *  the matches to list and how many there are. Keep its identity between renders. */
  search?: (query: string) => { items: T[]; total: number };
  /** How many items there are when `items` is only the first of them. */
  total?: number;
  renderItem: (item: T, selected: boolean) => ReactNode;
  onSelect: (item: T) => void;
  /** Called on Escape when the filter is empty (navigate back). */
  onBack: () => void;
  /** Rows the list may show, excluding its filter line, margin and range line. */
  pageSize?: number;
  isActive?: boolean;
  /** Current sort indicator (e.g. "cost ↓"); shown in the header when provided. */
  sortLabel?: string;
  /** Tab cycles the sort field. */
  onCycleSort?: () => void;
  /** Shift-Tab flips the sort direction. */
  onReverseSort?: () => void;
  /** Fires with the highlighted item as the cursor/filter moves (live preview). */
  onHighlight?: (item: T | undefined) => void;
  /** Identifies an item, so the selection stays on it when the items are read again. */
  itemKey?: (item: T) => string;
}

/** Fits a 24-row terminal; the App passes the real budget. */
const DEFAULT_PAGE_SIZE = 15;

/**
 * A scrolling list with an inline filter: every word typed must be in the item.
 * Printable keys build the query, arrows move, enter selects, backspace edits the query, and Escape
 * clears the query (or calls onBack when it is already empty). Vim j/k are not
 * used for navigation here so those letters can be typed into the filter.
 */
export function FilterableList<T>({
  items,
  filterText,
  search,
  total = items.length,
  renderItem,
  onSelect,
  onBack,
  pageSize = DEFAULT_PAGE_SIZE,
  isActive = true,
  sortLabel,
  onCycleSort,
  onReverseSort,
  onHighlight,
  itemKey,
}: FilterableListProps<T>) {
  const [query, setQuery, readQuery] = useLive("");
  const [win, setWin, readWin] = useLive({ cursor: 0, offset: 0 });
  const size = Math.max(1, pageSize);

  const found = useMemo(() => (query ? search?.(query) : undefined), [search, query]);
  const matching = (text: string): T[] => {
    if (!text) return items;
    if (search) return (text === query && found ? found : search(text)).items;
    const terms = words(text);
    return items.filter((i) => hasTerms(filterText?.(i) ?? "", terms));
  };
  const filtered = matching(query);
  const matches = found?.total ?? (query ? filtered.length : total);
  // Re-derived on every render: `items` can shrink (a stale offset would slice
  // past the end and render real rows as "(no matches)") and so can the terminal
  // (the cursor would be left below the window).
  const { cursor: activeCursor, offset: activeOffset } = clampWindow(
    win.cursor,
    win.offset,
    size,
    filtered.length,
  );

  // Report the highlighted item to the parent for a live detail preview.
  const current = filtered[activeCursor];
  // biome-ignore lint/correctness/useExhaustiveDependencies: fire on real position/filter changes, not on onHighlight identity
  useEffect(() => {
    onHighlight?.(current);
  }, [current]);

  // A row that moved under an unmoved cursor means the items were read again
  // (a reindex): follow the row, so enter opens what was selected.
  const currentKey = current === undefined ? undefined : itemKey?.(current);
  const seen = useRef({ key: currentKey, at: `${activeCursor}|${query}|${sortLabel}` });
  useLayoutEffect(() => {
    const at = `${activeCursor}|${query}|${sortLabel}`;
    const { key } = seen.current;
    if (itemKey && key !== undefined && key !== currentKey && at === seen.current.at) {
      const found = filtered.findIndex((i) => itemKey(i) === key);
      if (found >= 0) {
        setWin({ cursor: found, offset: scrollOffset(found, activeOffset, size) });
        return;
      }
    }
    seen.current = { key: currentKey, at };
  });

  // Published so the App's global `/` and `?` shortcuts stand down while the user
  // is typing a query, and the key bar can name the keys that work. Only the
  // active list speaks: others stay mounted behind it, holding filters of their own.
  const typing = query.length > 0;
  const rows = filtered.length === 0 ? 0 : filtered.length === 1 ? 1 : 2;
  useEffect(() => {
    if (!isActive) return;
    setActiveList({ typing, rows });
    return () => setActiveList(null);
  }, [typing, rows, isActive]);

  const reset = () => setWin({ cursor: 0, offset: 0 });

  useInput(
    (input, key) => {
      const typed = readQuery();
      const list = typed === query ? filtered : matching(typed);
      const at = clampWindow(readWin().cursor, readWin().offset, size, list.length);
      const moveBy = (delta: number) => {
        const next = Math.max(0, Math.min(at.cursor + delta, list.length - 1));
        setWin({ cursor: next, offset: scrollOffset(next, at.offset, size) });
      };
      if (key.escape) {
        if (typed) {
          setQuery("");
          reset();
        } else onBack();
        return;
      }
      if (key.return) {
        const item = list[at.cursor];
        if (item !== undefined) onSelect(item);
        return;
      }
      if (key.downArrow || key.upArrow) return moveBy(key.downArrow ? 1 : -1);
      if (key.pageDown || key.pageUp) {
        const step = Math.max(1, size - 1);
        return moveBy(key.pageDown ? step : -step);
      }
      if (key.tab) {
        if (key.shift) onReverseSort?.();
        else onCycleSort?.();
        return;
      }
      if (key.backspace || key.delete) {
        // Don't lose the cursor position when there's no query to erase.
        if (typed) {
          setQuery(typed.slice(0, -1));
          reset();
        }
        return;
      }
      // `/` and `?` open the App's search/help while the query is empty; the App
      // handles them, so the filter must not also append them (twice-handled).
      if (!typed && (input === "/" || input === "?")) return;
      if (input && !key.ctrl && !key.meta && !key.tab) {
        setQuery(typed + input);
        reset();
      }
    },
    { isActive },
  );

  const visible = filtered.slice(activeOffset, activeOffset + size);
  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        <Text color={role.accent}>/ </Text>
        {query ? (
          <Text color={role.body}>{query}</Text>
        ) : (
          <Text color={role.muted}>{isActive ? "type to filter" : "filter"}</Text>
        )}
        <Text color={role.muted}>
          {"  "}
          {matches}/{total}
          {matches > filtered.length ? ` · first ${filtered.length} listed` : ""}
        </Text>
        {sortLabel && (
          <Text color={role.muted}>
            {"  "}· <Text color={palette.amberDim}>{sortLabel}</Text>
          </Text>
        )}
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {visible.length === 0 ? (
          <Empty label="(no matches)" />
        ) : (
          visible.map((item, i) => {
            const realIndex = activeOffset + i;
            return (
              <Box key={realIndex}>{renderItem(item, realIndex === activeCursor && isActive)}</Box>
            );
          })
        )}
      </Box>
      <ScrollRange offset={activeOffset} size={size} total={filtered.length} />
    </Box>
  );
}
