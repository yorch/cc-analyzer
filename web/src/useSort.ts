import { useState } from "react";

export type SortDir = "asc" | "desc";
export type Accessors<T> = Record<string, (t: T) => number | string>;

export interface Sort<T> {
  sorted: T[];
  key: string;
  dir: SortDir;
  toggle: (key: string) => void;
}

function compare(a: number | string, b: number | string): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { sensitivity: "base" });
}

/**
 * The direction a column's first click sorts in: names read A to Z, while
 * numbers and ISO dates are wanted largest / newest first.
 */
export function firstSortDir(values: readonly (number | string)[]): SortDir {
  const sample = values.find((v) => v !== "");
  return typeof sample === "string" && !/^\d{4}-\d{2}/.test(sample) ? "asc" : "desc";
}

/**
 * Client-side table sort. Clicking a column header sorts by it (see
 * `firstSortDir`); clicking the active column again flips direction.
 */
export function useSort<T>(
  rows: T[],
  accessors: Accessors<T>,
  initialKey: string,
  initialDir: SortDir = "desc",
): Sort<T> {
  const [key, setKey] = useState(initialKey);
  const [dir, setDir] = useState<SortDir>(initialDir);
  const accessor = accessors[key] ?? accessors[initialKey];
  const sorted = accessor
    ? [...rows].sort((a, b) => compare(accessor(a), accessor(b)) * (dir === "asc" ? 1 : -1))
    : rows;
  const toggle = (k: string) => {
    if (k === key) setDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      const next = accessors[k];
      setKey(k);
      setDir(next ? firstSortDir(rows.map(next)) : "desc");
    }
  };
  return { sorted, key, dir, toggle };
}
