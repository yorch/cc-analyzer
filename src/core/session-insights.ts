/**
 * Session-scoped cost insights — the what-if repricing fold and the
 * cost-per-outcome ratios behind the CLI `analyze` footer, the TUI session
 * summary, and the web session view. Bun-free on purpose (like
 * `chart-series.ts`): the fold is shared with the portfolio-wide
 * `whatIfRepricing()` in `stats.ts`, so a session's what-if and the
 * portfolio's cannot price the same mix differently.
 */

import type { ModelUsage, SessionAnalysis } from "./analyze.ts";
import type { ParseCoverage } from "./events.ts";
import { formatUSD } from "./format-shared.ts";
import { PARSE_COVERAGE_MAX_UNPARSED_SHARE } from "./portfolio-diagnostics.ts";
import {
  computeCost,
  effectivePricing,
  type ModelPricing,
  type PricingTable,
  resolveModel,
  type TokenCounts,
} from "./pricing.ts";
import type { WhatIfRepricing, WhatIfRow } from "./stats-types.ts";

/**
 * Alternatives to compare against when the mix itself doesn't contain at
 * least two priceable models — one model per family, the newest of each
 * present in the bundled pricing snapshot. Filtered at use to ids the live
 * pricing table can actually resolve, so a snapshot that drifts ahead of (or
 * behind) LiteLLM degrades to whatever does resolve instead of inventing a
 * rate.
 */
export const FALLBACK_WHATIF_MODELS = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"];

/**
 * A mix's cost at another model's rates. The long-prompt tier is a per-request
 * switch and a mix has no single requests left, so the mix's *average* prompt
 * decides it: Haiku 5.5 costs 5x more above 100K tokens, and pricing a
 * long-context mix at its base rates would show a saving that does not exist.
 */
function repricedCost(m: ModelMix, pricing: ModelPricing): number {
  const t = m.tokens;
  const average: TokenCounts = {
    inputTokens: t.inputTokens / m.calls,
    outputTokens: t.outputTokens / m.calls,
    cacheWrite5mTokens: t.cacheWrite5mTokens / m.calls,
    cacheWrite1hTokens: t.cacheWrite1hTokens / m.calls,
    cacheReadTokens: t.cacheReadTokens / m.calls,
  };
  return computeCost(t, effectivePricing(pricing, average)).total;
}

/** One model's actual usage, the input to the repricing fold. */
export interface ModelMix {
  model: string;
  calls: number;
  cost: number;
  tokens: TokenCounts;
}

/**
 * Replay each model's ACTUAL token mix at the other models' rates — the
 * "should I have routed this work somewhere cheaper?" signal, over any scope
 * (the portfolio index or a single session's `models`).
 *
 * Alternatives are the other models in the mix (the realistic comparison
 * set), falling back to `FALLBACK_WHATIF_MODELS` when fewer than two of them
 * can be priced. All four token categories and both cache-write TTLs are
 * repriced (`repricedCost`), so cache accounting — where most of the
 * spend hides — is not silently dropped.
 *
 * Strictly a rate comparison; `WHATIF_CAVEAT` (stats-types.ts) must survive
 * to every render site.
 */
export function repriceModelMixes(mixes: ModelMix[], pricing: PricingTable): WhatIfRepricing {
  // Only models the pricing table can resolve can be repriced at all; an
  // unresolvable id would silently price at $0 and read as a huge saving.
  const actual = mixes.filter((m) => m.calls > 0 && resolveModel(pricing, m.model) !== undefined);

  const used = actual.map((m) => m.model);
  const fallbackAlternatives = used.length < 2;
  const candidates = fallbackAlternatives
    ? FALLBACK_WHATIF_MODELS.filter((m) => resolveModel(pricing, m) !== undefined)
    : used;

  const rows: WhatIfRow[] = actual
    .map((m) => ({
      model: m.model,
      calls: m.calls,
      cost: m.cost,
      alternatives: candidates
        .flatMap((c) => {
          const resolved = c === m.model ? undefined : resolveModel(pricing, c);
          if (!resolved) return [];
          const cost = repricedCost(m, resolved.pricing);
          return [{ model: c, cost, delta: cost - m.cost }];
        })
        .sort((a, b) => a.cost - b.cost),
    }))
    .sort((a, b) => b.cost - a.cost);

  // Headline: if EVERY repriced model's mix had run on one model, which is
  // cheapest? A model's own rows keep their actual cost in its own total.
  const actualCost = rows.reduce((s, r) => s + r.cost, 0);
  let bestModel: string | null = null;
  let bestCost = 0;
  for (const c of candidates) {
    const total = rows.reduce(
      (s, r) =>
        s + (r.model === c ? r.cost : (r.alternatives.find((a) => a.model === c)?.cost ?? 0)),
      0,
    );
    if (bestModel === null || total < bestCost) {
      bestModel = c;
      bestCost = total;
    }
  }
  if (rows.length === 0) bestModel = null;

  return {
    summary: {
      actualCost,
      bestModel,
      bestCost: bestModel === null ? 0 : bestCost,
      bestDelta: bestModel === null ? 0 : bestCost - actualCost,
      fallbackAlternatives,
    },
    rows,
  };
}

/** What-if repricing of one session's model mix (see `repriceModelMixes`). */
export function sessionWhatIf(
  models: Record<string, ModelUsage>,
  pricing: PricingTable,
): WhatIfRepricing {
  return repriceModelMixes(
    Object.entries(models).map(([model, m]) => ({
      model,
      calls: m.apiCalls,
      cost: m.cost.total,
      tokens: m.tokens,
    })),
    pricing,
  );
}

/** Every render site of the outcome ratios prints this verbatim. */
export const OUTCOME_CAVEAT =
  "Outcome ratios pair cost with observable work products (turns, files, test runs); " +
  "they measure activity, not value delivered.";

/** Cost-per-outcome ratios: what the session's spend bought, in observable
 * units. A field is undefined when its denominator is zero — absent, not $0. */
export interface SessionOutcomes {
  /** Cost per genuine user turn. */
  costPerTurn?: number;
  /** Cost per distinct file written or edited. */
  costPerFileTouched?: number;
  /** Cost per detected test run. */
  costPerTestRun?: number;
  /** Cost per hour of ACTIVE time (gaps > 5 min are idle, not paid attention). */
  costPerActiveHour?: number;
  filesTouched: number;
  testRuns: number;
}

/** One renderable cost-per-outcome row (label + dollar value). */
export interface OutcomeRow {
  /** Lowercase label, denominator included ("per file touched (3)") — render
   * sites may adjust casing but never the wording or the row set. */
  label: string;
  cost: number;
}

/**
 * The rows every render site shows, in one fixed order, with the
 * absent-not-$0 rule applied once: a ratio whose denominator was zero simply
 * has no row. The CLI, TUI, and web all render exactly this list.
 */
export function outcomeRows(o: SessionOutcomes): OutcomeRow[] {
  const rows: OutcomeRow[] = [];
  if (o.costPerTurn !== undefined) rows.push({ label: "per turn", cost: o.costPerTurn });
  if (o.costPerFileTouched !== undefined)
    rows.push({ label: `per file touched (${o.filesTouched})`, cost: o.costPerFileTouched });
  if (o.costPerTestRun !== undefined)
    rows.push({ label: `per test run (${o.testRuns})`, cost: o.costPerTestRun });
  if (o.costPerActiveHour !== undefined)
    rows.push({ label: "per active hour", cost: o.costPerActiveHour });
  return rows;
}

const MIN_ACTIVE_MS_FOR_RATE = 60_000;

/** Derive the cost-per-outcome ratios from a finished analysis. */
export function sessionOutcomes(a: SessionAnalysis): SessionOutcomes {
  const cost = a.totals.cost.total;
  const ratio = (denominator: number): number | undefined =>
    denominator > 0 ? cost / denominator : undefined;
  return {
    costPerTurn: ratio(a.totals.turns),
    costPerFileTouched: ratio(a.filesTouched.length),
    costPerTestRun: ratio(a.testRuns),
    // A sub-minute active span would extrapolate to an absurd hourly rate.
    costPerActiveHour:
      a.totals.activeMs >= MIN_ACTIVE_MS_FOR_RATE
        ? ratio(a.totals.activeMs / 3_600_000)
        : undefined,
    filesTouched: a.filesTouched.length,
    testRuns: a.testRuns,
  };
}

/** The retries of one session in words. A rerun test is named as one, since the
 * failing test streak beside it describes the same calls. */
export function retriesText(a: Pick<SessionAnalysis, "retries" | "testRetries">): string {
  if (a.retries === 0) return "none";
  const calls = `${a.retries} repeated identical call${a.retries === 1 ? "" : "s"}`;
  if (a.testRetries === 0) return calls;
  return `${calls} (${a.testRetries === a.retries ? "all" : a.testRetries} test runs)`;
}

/**
 * What a session's reader must know about lines cc-analyzer could not use, or
 * undefined when nothing is worth saying. Lost lines always are; lines kept
 * without their meaning only from the share the parse-coverage rule warns at.
 */
export function parseCoverageNote(c: ParseCoverage | undefined): string | undefined {
  if (!c) return undefined;
  const lines = (n: number) => `${n.toLocaleString("en-US")} line${n === 1 ? "" : "s"}`;
  const drifted = c.unknownEvents > c.lines * PARSE_COVERAGE_MAX_UNPARSED_SHARE;
  if (c.parseErrors > 0) {
    const also = drifted ? `, and ${lines(c.unknownEvents)} had an unknown format` : "";
    return `${lines(c.parseErrors)} of this session could not be read${also}. The totals may be too low.`;
  }
  return drifted
    ? `${lines(c.unknownEvents)} of this session had an unknown format. The totals may be too low.`
    : undefined;
}

/** What the index holds for a session whose own page prices the full transcript. */
export interface IndexedCost {
  cost: number;
  apiCalls: number;
  /** Are the files still the ones that were indexed? */
  current: boolean;
}

/**
 * Why lists show another cost for this session than its own page, or undefined
 * when they show the same. The page prices every call in the transcript; the
 * index counts a call two transcripts hold only once.
 */
export function indexedCostNote(
  indexed: IndexedCost | undefined,
  totals: Pick<SessionAnalysis["totals"], "apiCalls" | "cost">,
): string | undefined {
  if (!indexed || Math.abs(indexed.cost - totals.cost.total) < 0.005) return undefined;
  const lead = `Lists, totals and the cost rank count ${formatUSD(indexed.cost)} for this session, not ${formatUSD(totals.cost.total)}.`;
  if (!indexed.current)
    return `${lead} It changed after it was last indexed; \`cc-analyzer index\` updates them.`;
  if (indexed.apiCalls < totals.apiCalls) {
    const n = totals.apiCalls - indexed.apiCalls;
    return `${lead} ${n.toLocaleString("en-US")} of its API calls ${n === 1 ? "is" : "are"} also in another transcript (a copy, or a session it shares history with), and every call counts once there.`;
  }
  return `${lead} They use the prices from when it was indexed; \`cc-analyzer index --rebuild\` applies the current ones.`;
}
