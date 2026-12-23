/**
 * Pure cost-basis framing strings, shared by the CLI, TUI, and web SPA.
 *
 * cc-analyzer always *derives* dollar figures the same way — token counts ×
 * API rates (see "Cost is derived, not stored" in AGENTS.md). For an API-key
 * user that number approximates a real bill. Most Claude Code users are on a
 * flat subscription (Pro/Max) though, where those same dollars are
 * API-equivalent value — what the usage would have cost at API rates, not
 * money owed. `CostBasis` is a display preference only: it never changes how
 * a number is computed, only how it is framed. Bun-free so the web SPA
 * renders the exact same wording as the CLI/TUI.
 */

import { formatCount } from "./format-shared.ts";

export type CostBasis = "api" | "subscription";

/** One canonical sentence. Every surface renders this verbatim — no per-surface
 *  rewording — so the framing can't drift between the CLI, TUI, and web. */
const SUBSCRIPTION_NOTE =
  "Flat-plan subscription: dollar figures are API-equivalent value — what this usage would " +
  "cost at API rates — not a bill.";

/** The framing note for a basis, or `undefined` when none is needed (an
 *  API-key user's dollars already read as a bill, so there's nothing extra to
 *  say). Callers render the note only when it's defined. */
export function costFramingNote(basis: CostBasis): string | undefined {
  return basis === "subscription" ? SUBSCRIPTION_NOTE : undefined;
}

/**
 * What to say about usage no price is known for: it counts as $0, which reads
 * like "free" unless a surface says otherwise. Undefined when there is none.
 */
export function unpricedNote(
  unpriced: readonly { model: string; tokens: number }[],
): string | undefined {
  if (unpriced.length === 0) return undefined;
  const tokens = unpriced.reduce((sum, u) => sum + u.tokens, 0);
  const names = [...new Set(unpriced.map((u) => u.model))];
  const shown = names.slice(0, 3).join(", ");
  const more = names.length > 3 ? ` and ${names.length - 3} more` : "";
  return `${formatCount(tokens)} tokens on ${shown}${more} have no known price and count as $0.`;
}

/** Short noun for a headline dollar figure, matching the basis. */
export function costNoun(basis: CostBasis): string {
  return basis === "subscription" ? "API-equivalent value" : "spend";
}

/**
 * The money words every surface uses (findings, headings, chart titles, row
 * labels), per basis. On a flat plan nobody paid per token and a cheaper model
 * saves no money, so no phrase here may say otherwise; the numbers beside them
 * are the same. "Cost" is not among them: it names the column in both bases,
 * since the framing note says what the usage would cost at API rates. The rules
 * take the basis as data and pick their words here, which keeps every wording
 * decision in this file.
 */
export interface CostWords {
  /** What dollars measure: "a few sessions carry most of the …". */
  spend: string;
  /** The same at the start of a heading: "… by month". */
  Spend: string;
  /** The same as an adjective-noun for a total: "of total …". */
  totalSpend: string;
  /** After a dollar figure: "$12.00 …". */
  writtenToCache: string;
  cacheWriteSpend: string;
  /** Title of the what-if finding. */
  downshiftTitle: string;
  downshiftEvidence: (model: string, best: string, actual: string) => string;
  /** What to do about it. */
  downshiftAction: string;
  /** After "a floor every session …". */
  taxFloor: string;
}

const API_WORDS: CostWords = {
  spend: "spend",
  Spend: "Spend",
  totalSpend: "total spend",
  writtenToCache: "paid to write cache",
  cacheWriteSpend: "cache-write spend",
  downshiftTitle: "The same tokens priced on one cheaper model save real money",
  downshiftEvidence: (model, best, actual) =>
    `Routing every repriced token to ${model} would have cost ${best} instead of ${actual}`,
  downshiftAction: "Try the cheaper model on routine work and compare.",
  taxFloor: "pays before you type",
};

const SUBSCRIPTION_WORDS: CostWords = {
  spend: "usage",
  Spend: "Usage",
  totalSpend: "total API-equivalent value",
  writtenToCache: "of cache writes at API rates",
  cacheWriteSpend: "in cache writes at API rates",
  downshiftTitle: "The same tokens have a much lower API-equivalent value on another model",
  downshiftEvidence: (model, best, actual) =>
    `At API rates every repriced token on ${model} comes to ${best} instead of ${actual}`,
  downshiftAction:
    "On a flat plan this only shows how heavy the usage is at API rates. " +
    "Try the lighter model on routine work and compare.",
  taxFloor: "starts from before you type",
};

export function costWords(basis: CostBasis): CostWords {
  return basis === "subscription" ? SUBSCRIPTION_WORDS : API_WORDS;
}
