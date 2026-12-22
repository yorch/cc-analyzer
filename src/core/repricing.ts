import type { Database } from "bun:sqlite";
import { type PricingGap, type PricingTable, pricedBetterNow } from "./pricing.ts";
import { type LoadedPricing, loadPricing } from "./pricing-source.ts";

/**
 * Re-pricing of already-indexed sessions. Cost is computed at index time and
 * stored, so a price published later would never reach a session whose file no
 * longer changes. Only rows that were estimated or unpriced are revisited: an
 * exactly priced row keeps the price in force when it was indexed until
 * `index --rebuild`. `reindex()` and `inspectIndexStatus()` both plan from
 * these two functions, so `index --check` reports exactly what `index` does.
 */

/** While some session lacks an exact price, look for one daily, not weekly. */
const REFRESH_WITH_GAPS_MS = 24 * 60 * 60 * 1000;

const GAP_ROWS = "FROM sessions WHERE pricing_gaps_json <> '[]'";

/** The pricing table an index scan plans with. */
export function loadIndexPricing(db: Database): Promise<LoadedPricing> {
  const gaps = db.query(`SELECT 1 ${GAP_ROWS} LIMIT 1`).get() !== null;
  return loadPricing(gaps ? { maxAgeMs: REFRESH_WITH_GAPS_MS } : {});
}

/**
 * Paths of the indexed sessions the pricing table prices better than they were.
 * Without a table the one `index` would use is loaded, but only when some row
 * has a gap: a fully priced index never needs one to report its status.
 */
export async function pathsPricedBetterNow(
  db: Database,
  pricing?: PricingTable,
): Promise<Set<string>> {
  const rows = db.query(`SELECT path, pricing_gaps_json AS gaps ${GAP_ROWS}`).all() as {
    path: string;
    gaps: string;
  }[];
  if (rows.length === 0) return new Set();
  const table = pricing ?? (await loadIndexPricing(db)).table;
  return new Set(
    rows
      .filter((r) => pricedBetterNow(table, JSON.parse(r.gaps) as PricingGap[]))
      .map((r) => r.path),
  );
}
