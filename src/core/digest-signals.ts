/**
 * Bun-side assembler for the weekly digest: reads the index, folds it into the
 * plain-data `WeeklyDigest` the bun-free `digest.ts` renders. Same two-layer
 * split as `portfolio-signals.ts` / `portfolio-diagnostics.ts` — everything
 * that touches `bun:sqlite`, the filesystem, or `Date.now()` lives here, so the
 * shapes and the markdown stay pure (and importable by the SPA).
 *
 * PERIOD SCOPING (the one thing to be honest about): spend, tokens, models,
 * projects, cache figures and session counts are dated by each API call, off
 * `session_usage`, so a week is exactly the sum of its days and a session that
 * ran past midnight on Sunday is split between two weeks. Activity (active time,
 * tools, turns, corrections, skills) is stored once per session and counts on
 * the day the session started. `ATTRIBUTION_NOTE` prints that in the footer.
 */

import type { Database } from "bun:sqlite";
import type { CostBasis } from "./cost-framing.ts";
import type { DigestOtherProjects, DigestProjectRow, WeeklyDigest } from "./digest.ts";
import { digestDelta, lastCompleteWeek, priorPeriod, weekPeriod } from "./digest.ts";
import type { PortfolioDiagnostic } from "./portfolio-diagnostics.ts";
import { buildPortfolioDiagnostics, type PortfolioSignals } from "./portfolio-diagnostics.ts";
import { assemblePortfolioSignals } from "./portfolio-signals.ts";
import type { PricingTable } from "./pricing.ts";
import { projectDisplayName } from "./project-labels.ts";
import { knownProjectLabels } from "./queries.ts";
import { redactDigest } from "./redact.ts";
import {
  analyticsRollup,
  CACHE_TOKENS,
  cacheSummary,
  IO_TOKENS,
  localDayOfMs,
  modelTotals,
  spendByProject,
} from "./stats.ts";
import type { DayRange } from "./stats-types.ts";

export interface WeeklyDigestOptions {
  /**
   * Any day inside the wanted ISO week; the digest period becomes that whole
   * Monday–Sunday week. This is what the CLI's `--week` and the API's `?week=`
   * pass through.
   */
  week?: string;
  /**
   * "Today" as a local YYYY-MM-DD day, used to resolve the default period (the
   * last COMPLETE week before it). Defaults to `localDayOfMs(Date.now())`;
   * tests pin it so the resolution is deterministic.
   */
  today?: string;
  /** Skip the insight snapshot's setup-audit filesystem scan. */
  audit?: boolean;
  /**
   * Display-only cost framing, read at the *caller's* presentation boundary
   * (the CLI command, the API route) like every other surface does — this
   * module stays free of the prefs file. Defaults to `"api"`, the same default
   * `getCostBasis()` falls back to.
   */
  costBasis?: CostBasis;
  /**
   * Pre-built current-state diagnostics for the insight snapshot. The web
   * server already memoizes these per index fingerprint for `/api/insights`, so
   * `/api/report` hands them over instead of re-assembling the same signals
   * (an index scan plus the audit's filesystem walk). Omitted — the CLI path —
   * the digest assembles its own.
   */
  insights?: PortfolioDiagnostic[];
}

/** The headline aggregates. Cache economics come from `cacheSummary(db, period)`
 * instead — same rows, one shared definition of "waste". */
interface PeriodTotals {
  sessions: number;
  cost: number;
  activeMs: number;
  ioTokens: number;
  cacheTokens: number;
}

function periodTotals(db: Database, p: DayRange): PeriodTotals {
  return db
    .query(
      `SELECT COUNT(DISTINCT path) AS sessions,
          COALESCE(SUM(cost_total), 0) AS cost,
          (SELECT COALESCE(SUM(active_ms), 0) FROM sessions WHERE day BETWEEN ?1 AND ?2) AS activeMs,
          COALESCE(SUM(${IO_TOKENS}), 0) AS ioTokens,
          COALESCE(SUM(${CACHE_TOKENS}), 0) AS cacheTokens
        FROM session_usage WHERE day BETWEEN ?1 AND ?2`,
    )
    .get(p.start, p.end) as PeriodTotals;
}

/** How many of each period's projects the digest lists — a digest is a glance,
 *  not a report. */
const TOP_PROJECTS = 5;
/**
 * Row cap for the two per-project period queries. The digest renders the top
 * `TOP_PROJECTS`, but the prior period must be looked up in full: a project big
 * this week may sit far down last week's ranking, and a truncated baseline
 * would report it as "new". Far above any realistic count of projects touched
 * in one week, so it bounds the query without cutting a real ranking.
 */
const PERIOD_PROJECT_CAP = 2000;
/** Same reasoning for skills, ranked by turn-scoped (attributed) cost. */
const TOP_SKILLS = 5;

/**
 * The top projects of both periods, not just this week's: one that fell is as
 * much of the change as one that grew. What is left out is summed, so the table
 * always adds up to the headline.
 */
function periodProjects(
  db: Database,
  period: DayRange,
  prior: DayRange,
): { projects: DigestProjectRow[]; otherProjects?: DigestOtherProjects } {
  const cur = spendByProject(db, PERIOD_PROJECT_CAP, period);
  const prev = spendByProject(db, PERIOD_PROJECT_CAP, prior);
  const curById = new Map(cur.map((r) => [r.projectId, r]));
  const prevById = new Map(prev.map((r) => [r.projectId, r]));
  const top = new Set(
    [...cur.slice(0, TOP_PROJECTS), ...prev.slice(0, TOP_PROJECTS)].map((r) => r.projectId),
  );
  const projects: DigestProjectRow[] = [];
  const rest = { projects: 0, cost: 0, sessions: 0, prior: 0 };
  for (const [projectId, r] of new Map([...prevById, ...curById])) {
    const cost = curById.get(projectId)?.cost ?? 0;
    const sessions = curById.get(projectId)?.sessions ?? 0;
    const priorCost = prevById.get(projectId)?.cost ?? 0;
    if (top.has(projectId)) {
      projects.push({
        projectId,
        projectAlias: r.projectAlias,
        projectPath: r.projectPath,
        claudeDir: r.claudeDir,
        cost,
        sessions,
        delta: digestDelta(cost, priorCost),
      });
    } else {
      rest.projects += 1;
      rest.cost += cost;
      rest.sessions += sessions;
      rest.prior += priorCost;
    }
  }
  projects.sort(
    (a, b) =>
      b.cost - a.cost || b.delta.prior - a.delta.prior || (a.projectId < b.projectId ? -1 : 1),
  );
  if (rest.projects === 0) return { projects };
  const { prior: priorCost, ...others } = rest;
  return { projects, otherProjects: { ...others, delta: digestDelta(rest.cost, priorCost) } };
}

/** The newest day with usage, for a digest that has none to show. */
function newestDay(db: Database, today: string): string | undefined {
  const row = db.query("SELECT MAX(day) AS day FROM session_usage WHERE day <= ?").get(today);
  return (row as { day: string | null }).day ?? undefined;
}

/**
 * Build one week's digest off the index.
 *
 * The period defaults to the last complete ISO week relative to today (a
 * half-finished current week would always read as a decline); `opts.week`
 * selects the week containing any given day. Deltas compare against the
 * equally long period immediately before.
 *
 * The insight snapshot is deliberately NOT period-scoped: it is the portfolio
 * diagnostics computed on everything indexed, i.e. current state. One week
 * rarely carries enough evidence to fire those thresholds honestly, and the
 * user wants "what should I fix now", not "what fired last week".
 */
export function buildWeeklyDigest(
  db: Database,
  pricing: PricingTable,
  opts: WeeklyDigestOptions = {},
): WeeklyDigest {
  const today = opts.today ?? localDayOfMs(Date.now());
  const period = opts.week ? weekPeriod(opts.week) : lastCompleteWeek(today);
  const prior = priorPeriod(period);

  const cur = periodTotals(db, period);
  const prev = periodTotals(db, prior);
  const newest = cur.sessions === 0 ? newestDay(db, today) : undefined;

  // Union of both periods' models, not just this week's: a model the user
  // STOPPED running is exactly the change a digest exists to show (it renders
  // with 0 calls this period against its prior cost). Ranked by whichever side
  // is larger, so a dropped model sorts by what it used to cost.
  const curModels = modelTotals(db, undefined, period);
  const prevModels = modelTotals(db, undefined, prior);
  const models = [...new Set([...curModels.keys(), ...prevModels.keys()])]
    .map((model) => ({
      model,
      calls: curModels.get(model)?.calls ?? 0,
      cost: curModels.get(model)?.cost ?? 0,
      priorCost: prevModels.get(model)?.cost ?? 0,
    }))
    .sort((a, b) => Math.max(b.cost, b.priorCost) - Math.max(a.cost, a.priorCost));

  // One period-scoped scan for every JSON-blob signal (tools, tests, retries,
  // thrash, corrections, skills) — the same folds the portfolio rollup uses,
  // so a digest number and the analytics number for the same span agree.
  const rollup = analyticsRollup(db, undefined, period);
  const toolCalls = rollup.tools.reduce((s, t) => s + t.uses, 0);
  const toolErrors = rollup.tools.reduce((s, t) => s + t.errors, 0);

  return {
    period,
    prior,
    today,
    headline: {
      cost: digestDelta(cur.cost, prev.cost),
      sessions: digestDelta(cur.sessions, prev.sessions),
      activeMs: digestDelta(cur.activeMs, prev.activeMs),
      ioTokens: digestDelta(cur.ioTokens, prev.ioTokens),
      cacheTokens: digestDelta(cur.cacheTokens, prev.cacheTokens),
    },
    ...periodProjects(db, period, prior),
    models,
    cache: cacheSummary(db, period),
    reliability: {
      toolCalls,
      toolErrors,
      toolErrorRate: toolCalls > 0 ? toolErrors / toolCalls : 0,
      testRuns: rollup.tests.runs,
      testFailures: rollup.tests.failures,
      retries: rollup.retries.total,
      worstTestFailStreak: rollup.thrash.worstTestFailStreak,
      redundantReads: rollup.thrash.redundantReads,
      correctionTurns: rollup.corrections.correctionTurns,
      interruptionTurns: rollup.corrections.interruptionTurns,
      turns: rollup.corrections.turns,
      correctionShare: rollup.corrections.correctionShare,
    },
    skills: [...rollup.skills]
      .sort((a, b) => b.attributedCost - a.attributedCost || b.invocations - a.invocations)
      .slice(0, TOP_SKILLS)
      .map((s) => ({
        name: s.name,
        invocations: s.invocations,
        attributedTurns: s.attributedTurns,
        attributedCost: s.attributedCost,
      })),
    insights:
      opts.insights ??
      buildPortfolioDiagnostics(
        assemblePortfolioSignals(db, pricing, { audit: opts.audit }),
        opts.costBasis,
      ),
    ...(newest ? { newestDay: newest } : {}),
    // Display-only framing; never changes a number, only its wording.
    costBasis: opts.costBasis ?? "api",
    redacted: false,
    // The whole index's (label, root) pairs, so the top-5 table's root column
    // is decided over every root, not just the slice.
    knownLabels: knownProjectLabels(db).map((p) => ({
      label: projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
      root: p.claudeDir,
      rootName: p.rootName,
    })),
  };
}

/**
 * The same digest in its shareable form (`redactDigest`). It takes the signals
 * rather than finished findings, because the findings are re-derived from
 * redacted signals.
 */
export function buildRedactedDigest(
  db: Database,
  pricing: PricingTable,
  opts: Omit<WeeklyDigestOptions, "insights"> & { signals?: PortfolioSignals } = {},
): WeeklyDigest {
  const { signals, ...rest } = opts;
  return redactDigest(
    buildWeeklyDigest(db, pricing, { ...rest, insights: [] }),
    signals ?? assemblePortfolioSignals(db, pricing, { audit: opts.audit }),
    pricing,
  );
}
