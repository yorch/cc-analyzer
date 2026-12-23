/**
 * The daily model mix as the stacked chart draws it, and as its data table
 * lists it: one set of days and bands behind both, so they cannot differ.
 */
import { calendarDays, type ModelDayRow } from "../../src/core/stats-types.ts";

/** Distinct band colors (`mix-0`…`mix-6`). Past this the tail folds into one
 *  "other" band — reusing a color would make two bands claim one swatch. */
const MAX_MIX_BANDS = 7;

export interface MixDay {
  day: string;
  /** Cost per band, in the order of `bands`; 0 on a day without one. */
  costs: number[];
  total: number;
  /** Whether any model ran that day, so there is something to link to. */
  used: boolean;
}

export interface ModelMixData {
  /** Ranked by total cost; the last may be a fold of the smallest. */
  bands: { name: string; total: number }[];
  /** Every calendar day of the span, quiet ones included. */
  days: MixDay[];
  /** The fold's name and the models in it. */
  other: { name: string; models: string[] } | undefined;
  total: number;
}

export function modelMixData(rows: readonly ModelDayRow[]): ModelMixData {
  const totals = new Map<string, number>();
  for (const r of rows) totals.set(r.model, (totals.get(r.model) ?? 0) + r.cost);
  const ranked = [...totals.keys()].sort(
    (a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0) || (a === "other" ? 1 : -1),
  );
  // Keep the top N-1 as themselves and fold the tail into one labelled band, so
  // every band on screen owns exactly one color.
  const folded = ranked.length > MAX_MIX_BANDS ? ranked.slice(MAX_MIX_BANDS - 1) : [];
  const own = ranked.slice(0, ranked.length - folded.length);
  const names = folded.length > 0 ? [...own, `other (${folded.length} models)`] : own;
  const bandAt = new Map([
    ...own.map((m, i) => [m, i] as const),
    ...folded.map((m) => [m, own.length] as const),
  ]);
  const byDay = new Map<string, number[]>();
  for (const r of rows) {
    const costs = byDay.get(r.day) ?? names.map(() => 0);
    const at = bandAt.get(r.model) as number;
    costs[at] = (costs[at] ?? 0) + r.cost;
    byDay.set(r.day, costs);
  }
  const days = calendarDays(rows[0]?.day ?? "", rows.at(-1)?.day ?? "").map((day) => {
    const costs = byDay.get(day) ?? names.map(() => 0);
    return { day, costs, total: costs.reduce((s, v) => s + v, 0), used: byDay.has(day) };
  });
  const bands = names.map((name, i) => ({
    name,
    total: days.reduce((s, d) => s + (d.costs[i] ?? 0), 0),
  }));
  return {
    bands,
    days,
    other: folded.length > 0 ? { name: names.at(-1) as string, models: folded } : undefined,
    total: bands.reduce((s, b) => s + b.total, 0),
  };
}
