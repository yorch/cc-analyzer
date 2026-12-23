/**
 * Session-scoped cost insights — the what-if repricing fold and the
 * cost-per-outcome ratios behind the CLI `analyze` footer, the TUI session
 * summary, and the web session view. Bun-free on purpose (like
 * `chart-series.ts`): the fold is shared with the portfolio-wide
 * `whatIfRepricing()` in `stats.ts`, so a session's what-if and the
 * portfolio's cannot price the same mix differently.
 */

import type { SessionAnalysis } from "./analyze.ts";
import type { ParseCoverage } from "./events.ts";
import { formatCount, formatUSD, pctEstimated } from "./format-shared.ts";
import { PARSE_COVERAGE_MAX_UNPARSED_SHARE } from "./portfolio-diagnostics.ts";
import {
  computeCost,
  effectivePricing,
  isSameModel,
  type ModelPricing,
  type PricingTable,
  promptTokens,
  resolveModel,
  type TokenCounts,
} from "./pricing.ts";
import type { WhatIfExclusion, WhatIfRepricing, WhatIfRow, WhatIfSummary } from "./stats-types.ts";

/**
 * What every what-if compares against: the current Opus, Sonnet and Haiku, as
 * present in the bundled pricing snapshot. One fixed set, so a session, a
 * project and the portfolio answer "what would be cheapest" from the same
 * choices, and somebody still on older models hears about the current ones.
 * Ids the live pricing table cannot resolve are dropped at use rather than
 * priced at an invented rate.
 */
export const WHATIF_MODELS = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"];

/** Some calls of one model, with their summed tokens. */
export interface CallGroup {
  calls: number;
  tokens: TokenCounts;
  /** Prompt-side tokens of the largest call. Absent: only the average is known. */
  maxPrompt?: number;
}

/** One model's actual usage, the input to the repricing fold. */
export interface ModelMix extends CallGroup {
  model: string;
  cost: number;
  /**
   * The same calls in smaller groups (one session's hour each). No single
   * request's cost is stored, so a group's average prompt picks the rates; the
   * finer the groups, the closer. Absent: the mix is one group.
   */
  groups?: CallGroup[];
}

const averageCall = (g: CallGroup): TokenCounts => ({
  inputTokens: g.tokens.inputTokens / g.calls,
  outputTokens: g.tokens.outputTokens / g.calls,
  cacheWrite5mTokens: g.tokens.cacheWrite5mTokens / g.calls,
  cacheWrite1hTokens: g.tokens.cacheWrite1hTokens / g.calls,
  cacheReadTokens: g.tokens.cacheReadTokens / g.calls,
});

const groupsOf = (m: ModelMix): CallGroup[] => {
  const groups = m.groups?.filter((g) => g.calls > 0) ?? [];
  return groups.length > 0 ? groups : [{ calls: m.calls, tokens: m.tokens }];
};

/**
 * A mix's cost at another model's rates. The long-prompt tier is a per-request
 * switch, so each group's average prompt decides it: Haiku 5.5 costs 5x more
 * above 100K tokens, and pricing long prompts at its base rates would show a
 * saving that does not exist.
 */
const repricedCost = (m: ModelMix, pricing: ModelPricing): number =>
  groupsOf(m).reduce(
    (sum, g) => sum + computeCost(g.tokens, effectivePricing(pricing, averageCall(g))).total,
    0,
  );

/** The largest prompt sent. */
const largestPrompt = (m: ModelMix): number =>
  groupsOf(m).reduce((max, g) => Math.max(max, g.maxPrompt ?? promptTokens(averageCall(g))), 0);

/**
 * Replay each model's ACTUAL token mix at the current models' rates — the
 * "should I have routed this work somewhere cheaper?" signal, over any scope
 * (the portfolio index or a single session).
 *
 * The alternatives are `WHATIF_MODELS`. One whose context window is smaller
 * than prompts actually sent could not have done the work, so it is no
 * alternative to that mix and cannot be the headline; `summary.excluded` says
 * so. All four token categories and both cache-write TTLs are repriced
 * (`repricedCost`), so cache accounting — where most of the spend hides — is
 * not silently dropped.
 *
 * Strictly a rate comparison; `WHATIF_CAVEAT` (stats-types.ts) must survive
 * to every render site.
 */
export function repriceModelMixes(mixes: ModelMix[], pricing: PricingTable): WhatIfRepricing {
  // Only models the pricing table can resolve can be repriced at all; an
  // unresolvable id would silently price at $0 and read as a huge saving.
  const actual = mixes.flatMap((m) => {
    const own = resolveModel(pricing, m.model)?.key;
    return m.calls > 0 && own ? [{ ...m, own, prompt: largestPrompt(m) }] : [];
  });
  const candidates = WHATIF_MODELS.flatMap((model) => {
    const resolved = resolveModel(pricing, model);
    if (!resolved) return [];
    const { key, pricing: p } = resolved;
    // The mixes this model produced itself, under whatever name it was served. One
    // that only borrows its price is no comparison either.
    const own = new Set(actual.filter((m) => m.own === key || isSameModel(m.model, model)));
    // They show what it takes, whatever window the price list states.
    const taken = Math.max(0, ...[...own].map((m) => m.prompt));
    const window = p.maxInputTokens === undefined ? undefined : Math.max(p.maxInputTokens, taken);
    return [{ model, own, pricing: p, window }];
  });

  const excluded = new Map<string, WhatIfExclusion>();
  const rows: WhatIfRow[] = actual
    .map((m) => ({
      model: m.model,
      calls: m.calls,
      cost: m.cost,
      alternatives: candidates
        .flatMap((c) => {
          if (c.own.has(m)) return [];
          if (c.window !== undefined && m.prompt > c.window) {
            const prompt = Math.max(m.prompt, excluded.get(c.model)?.prompt ?? 0);
            excluded.set(c.model, { model: c.model, window: c.window, prompt });
            return [];
          }
          const cost = repricedCost(m, c.pricing);
          return [{ model: c.model, cost, delta: cost - m.cost }];
        })
        .sort((a, b) => a.cost - b.cost),
    }))
    .sort((a, b) => b.cost - a.cost);

  // Headline: if EVERY repriced model's mix had run on one model, which is
  // cheapest? A model's own rows keep their actual cost in its own total.
  const actualCost = rows.reduce((s, r) => s + r.cost, 0);
  let bestModel: string | null = null;
  let bestCost = 0;
  for (const { model } of rows.length > 0 ? candidates : []) {
    if (excluded.has(model)) continue;
    const total = rows.reduce(
      (s, r) => s + (r.alternatives.find((a) => a.model === model)?.cost ?? r.cost),
      0,
    );
    if (bestModel === null || total < bestCost) {
      bestModel = model;
      bestCost = total;
    }
  }

  return {
    summary: {
      actualCost,
      bestModel,
      bestCost: bestModel === null ? 0 : bestCost,
      bestDelta: bestModel === null ? 0 : bestCost - actualCost,
      models: candidates.map((c) => c.model),
      fallbackAlternatives: true,
      excluded: [...excluded.values()],
      unknownWindow: candidates.filter((c) => c.window === undefined).map((c) => c.model),
    },
    rows,
  };
}

/** What-if repricing of one session's model mix (see `repriceModelMixes`). */
export function sessionWhatIf(
  a: Pick<SessionAnalysis, "models" | "usageByHour">,
  pricing: PricingTable,
): WhatIfRepricing {
  return repriceModelMixes(
    Object.entries(a.models).map(([model, m]) => ({
      model,
      calls: m.apiCalls,
      cost: m.cost.total,
      tokens: m.tokens,
      groups: a.usageByHour
        .filter((u) => u.model === model)
        .map((u) => ({ calls: u.apiCalls, tokens: u.tokens, maxPrompt: u.maxPrompt })),
    })),
    pricing,
  );
}

/** Which models a what-if left out, or could not check, and why. Usually none. */
export function whatIfExclusions(s: WhatIfSummary): string[] {
  return [
    ...s.excluded.map(
      (e) =>
        `${e.model} is left out: the largest prompt had ${formatCount(Math.round(e.prompt))} tokens and ` +
        `its context window holds ${formatCount(e.window)}.`,
    ),
    ...(s.unknownWindow.length > 0
      ? [
          `Not checked whether these prompts fit ${s.unknownWindow.join(", ")}: window size unknown.`,
        ]
      : []),
  ];
}

/** What a what-if was compared against. Printed with `WHATIF_CAVEAT`. */
export const whatIfNotes = (s: WhatIfSummary): string[] => [
  `Compared with the current model of each family: ${s.models.join(", ")}.`,
  ...whatIfExclusions(s),
];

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

/** The cache waste the session list ranks by, or undefined when it rounds to
 * nothing. Printed with `CACHE_WASTE_NOTE`. */
export function cacheWasteText(
  a: Pick<SessionAnalysis, "cacheWaste"> & { totals: Pick<SessionAnalysis["totals"], "cost"> },
): string | undefined {
  const { rewriteCost, unreadCost, rewrites } = a.cacheWaste;
  const waste = rewriteCost + unreadCost;
  if (waste < 0.005) return undefined;
  const share = pctEstimated(waste / a.totals.cost.cacheWrite);
  const times = rewrites > 0 ? ` · ${rewrites} rewrite${rewrites === 1 ? "" : "s"}` : "";
  return `${formatUSD(waste)} (${share} of cache writes)${times}`;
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
  // Which side is behind cannot be seen from here, so the advice covers both.
  return `${lead} The two were worked out with different prices. They agree after \`cc-analyzer index --rebuild\` and a restart of \`cc-analyzer serve\`.`;
}
