/**
 * Weekly digest — shapes and pure builders.
 *
 * Everything else cc-analyzer computes is pull-based: the user has to go look.
 * The digest is the push-shaped view — one week of usage, what changed against
 * the week before, and what to fix — rendered as paste-ready markdown for
 * notes/Slack.
 *
 * This module is the bun-free half (like `stats-types.ts` /
 * `portfolio-diagnostics.ts`): plain shapes, period math, delta math, and the
 * markdown renderer. The bun-side assembler that reads the index lives in
 * `digest-signals.ts`. The SPA imports this module directly, so it can build
 * the exact same markdown the CLI prints — no extra endpoint.
 *
 * Scoping honesty: spend counts in the period its API calls were made in,
 * activity in the period its session started in. See `digest-signals.ts`; the
 * rendered footer says so.
 */

import { type CostBasis, costFramingNote, costNoun } from "./cost-framing.ts";
import { formatCompactDuration, formatSignedCount, formatUSD } from "./format-shared.ts";
import { mdProse, mdTable, mdText } from "./markdown.ts";
import type { PortfolioDiagnostic } from "./portfolio-diagnostics.ts";
import { type KnownLabel, labelProjects, projectDisplayName } from "./project-labels.ts";
import type { CacheSummary, DayRange } from "./stats-types.ts";
import {
  ATTRIBUTION_NOTE,
  CORRECTION_CAVEAT,
  SKILL_COST_CAVEAT,
  shiftDay,
  weekOf,
} from "./stats-types.ts";

/* ——— Period math ————————————————————————————————————————————————————
 * Periods are inclusive `DayRange`s (YYYY-MM-DD, oldest day first) — the same
 * shape the period-scoped rollups filter the `day` column with — and
 * Monday-anchored ISO weeks by default, off the same `weekOf`/`shiftDay` rules
 * the rest of the stats layer buckets weeks with, so a digest week and a trend
 * week are the same week. */

/** Whole ISO week (Mon–Sun) containing `day`. */
export function weekPeriod(day: string): DayRange {
  const start = weekOf(day);
  return { start, end: shiftDay(start, 6) };
}

/**
 * The last *complete* ISO week relative to `today` — i.e. the week before the
 * one `today` falls in. A digest of the current, half-finished week would
 * always look like a decline against a full prior week, so the default period
 * is only ever a week that has actually ended.
 */
export function lastCompleteWeek(today: string): DayRange {
  return weekPeriod(shiftDay(weekOf(today), -7));
}

/** Days in an inclusive period (1 for a single day, 7 for a week). */
export function periodDays(p: DayRange): number {
  const ms = Date.parse(`${p.end}T00:00:00Z`) - Date.parse(`${p.start}T00:00:00Z`);
  return Math.round(ms / 86_400_000) + 1;
}

/** True while the period can still gain usage: today is in it, or before it. */
export const isPeriodInProgress = (d: { period: DayRange; today: string }): boolean =>
  d.period.end >= d.today;

/** Why a week cannot be reported yet, or undefined when it has begun. */
export function futureWeekError(week: string, today: string): string | undefined {
  const { start, end } = weekPeriod(week);
  return start > today
    ? `the week ${start} → ${end} has not started yet (today is ${today}).`
    : undefined;
}

/** The equally long period immediately before `p` — the digest's baseline. */
export function priorPeriod(p: DayRange): DayRange {
  const days = periodDays(p);
  return { start: shiftDay(p.start, -days), end: shiftDay(p.end, -days) };
}

/** True for a well-formed YYYY-MM-DD calendar day (the `--week` / `?week=` guard). */
export function isDayString(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/* ——— Delta math ——————————————————————————————————————————————————————
 * Every headline metric carries its prior-period value. `share` is null-safe
 * by design: with no prior activity there is no percentage to quote (a jump
 * from $0 is not "+∞%"), and render sites say there was none instead. */

export interface DigestDelta {
  current: number;
  prior: number;
  /** current − prior. */
  absolute: number;
  /** (current − prior) / prior; null when the prior period was empty (0). */
  share: number | null;
}

export function digestDelta(current: number, prior: number): DigestDelta {
  return {
    current,
    prior,
    absolute: current - prior,
    share: prior === 0 ? null : (current - prior) / prior,
  };
}

/* ——— Digest shapes ————————————————————————————————————————————————— */

export interface DigestHeadline {
  cost: DigestDelta;
  sessions: DigestDelta;
  activeMs: DigestDelta;
  ioTokens: DigestDelta;
  cacheTokens: DigestDelta;
}

export interface DigestProjectRow {
  projectId: string;
  projectAlias?: string | null;
  projectPath: string | null;
  /** The Claude data dir the project lives under — what tells two same-named
   *  projects from different roots apart in a ranked list. */
  claudeDir: string;
  cost: number;
  sessions: number;
  /** Cost against the same project in the prior period. */
  delta: DigestDelta;
}

export interface DigestModelRow {
  model: string;
  /** API calls in the period — 0 for a model only the prior period ran. */
  calls: number;
  cost: number;
  priorCost: number;
}

/** Period cache economics. Literally `CacheSummary`, computed by the same
 * `cacheSummary()` query with the period's day filter — a second shape would be
 * a second place for the definition of "waste" to drift. */
export type DigestCache = CacheSummary;

/** Period reliability signals, all folded off the period's indexed rows. */
export interface DigestReliability {
  toolCalls: number;
  toolErrors: number;
  /** toolErrors / toolCalls; 0 when nothing ran. */
  toolErrorRate: number;
  testRuns: number;
  testFailures: number;
  retries: number;
  /** Worst consecutive failing-test streak in the period (thrash). */
  worstTestFailStreak: number;
  redundantReads: number;
  correctionTurns: number;
  interruptionTurns: number;
  turns: number;
  /** correctionTurns / turns; 0 when there are no turns. */
  correctionShare: number;
}

export interface DigestSkillRow {
  name: string;
  invocations: number;
  attributedTurns: number;
  attributedCost: number;
}

/** What the projects outside the table add up to, so its costs and changes sum
 *  to the headline. */
export interface DigestOtherProjects {
  projects: number;
  cost: number;
  sessions: number;
  delta: DigestDelta;
}

/** One week of usage, its deltas, and the current-state insight snapshot. */
export interface WeeklyDigest {
  period: DayRange;
  /** The equally long period the deltas compare against. */
  prior: DayRange;
  /** The local day the period was resolved from (`localDayOfMs(Date.now())`). */
  today: string;
  headline: DigestHeadline;
  /** The highest-cost projects of EITHER period (≤ 5 of each), by this
   *  period's cost and then the prior one's, so a project that fell to nothing
   *  still appears, at the end. */
  projects: DigestProjectRow[];
  /** Absent when `projects` lists them all. */
  otherProjects?: DigestOtherProjects;
  /** Models used in EITHER period, ranked by the larger of the two costs — so
   *  a model dropped this week still appears, with 0 calls. */
  models: DigestModelRow[];
  cache: DigestCache;
  reliability: DigestReliability;
  /** Top skills by turn-scoped cost in the period (≤ 5). */
  skills: DigestSkillRow[];
  /**
   * Portfolio diagnostics computed on the WHOLE indexed portfolio, not on the
   * period: they are current-state findings ("your cache is leaky today"), and
   * a single week rarely carries enough evidence to fire the thresholds
   * honestly. Every render site labels them as current state.
   */
  insights: PortfolioDiagnostic[];
  /** The newest day with usage, set only when the period itself has none. */
  newestDay?: string;
  /** Display-only framing preference; never changes a number, only its wording. */
  costBasis: CostBasis;
  /** True for the shareable form `redactDigest` (redact.ts) returns. */
  redacted?: boolean;
  /**
   * Render aid, NOT data: every indexed project's (label, root) pair, built by
   * `digest-signals.ts` (which has the db). `projects` is a top-5 slice, so the
   * "claude dir" column is decided over these too — otherwise a top-5 holding
   * one root's projects would drop the column although other roots exist.
   * Present on the object the in-process renderers receive; stripped from
   * `report --json` and `/api/report` by `withoutRenderAids()` (it costs one
   * pair per indexed project). Callers holding a stripped digest pass the pairs
   * to `buildDigestMarkdown` as its `known` argument instead. Absent = judge
   * by the rendered rows only.
   */
  knownLabels?: KnownLabel[];
}

/** The digest as a payload: without the render-aid `knownLabels`. */
export function withoutRenderAids(d: WeeklyDigest): Omit<WeeklyDigest, "knownLabels"> {
  const { knownLabels: _aid, ...rest } = d;
  return rest;
}

/** What a digest holds, in its own words: every rendering prints one of these,
 *  because the text gets pasted where its origin is no longer visible. */
export function digestPrivacyNote(d: Pick<WeeklyDigest, "redacted">): string {
  return d.redacted
    ? "Redacted for sharing: project, skill, tool, MCP server and file names and private model ids " +
        "are replaced. Dollar figures, counts, dates and public model names are kept."
    : "Private: includes project names and paths, skill names, and file and server names in the insights. " +
        "To share it, use `cc-analyzer report --redact`.";
}

/** Sessions in the period, the number the "nothing happened" branch keys off. */
export function isEmptyPeriod(d: WeeklyDigest): boolean {
  return d.headline.sessions.current === 0;
}

/** Printed under the dates of a week that is not over. */
export const WEEK_IN_PROGRESS_NOTE =
  "This week is still in progress, so its totals are compared with a full week before it.";

/** Where an empty digest sends the reader. The web card has a button instead. */
export function newestWeekHint(d: WeeklyDigest): string | undefined {
  if (!d.newestDay) return undefined;
  const { start, end } = weekPeriod(d.newestDay);
  return (
    `The newest week with sessions is ${start} → ${end}: ` +
    `\`cc-analyzer report --week ${d.newestDay}${d.redacted ? " --redact" : ""}\`.`
  );
}

/** "3 other projects". */
export const otherProjectsLabel = (o: DigestOtherProjects): string =>
  `${o.projects} other ${o.projects === 1 ? "project" : "projects"}`;

/* ——— Markdown rendering ————————————————————————————————————————————
 * Plain CommonMark, no ANSI: the output is meant to be pasted into notes or
 * chat. Numbers go through the shared bun-free formatter family
 * (`format-shared.ts`) — the signed variants, since every delta cell can be
 * negative — so a digest cell and the same number in the CLI or the web card
 * are formatted identically. */

const pct = (share: number): string => {
  const n = Math.round(share * 100);
  // A share that rounds to zero reads "0%", never "-0%" or "+0%".
  return n === 0 ? "0%" : `${n > 0 ? "+" : ""}${n}%`;
};

/**
 * A delta as `+$1.90 (+18%)`. With no prior activity there is no percentage to
 * quote, so it says that instead ("new" would be wrong: a project can be months
 * old and have paused for a week); an exactly flat metric reads "no change".
 */
export function formatDigestDelta(d: DigestDelta, fmt: (n: number) => string): string {
  if (d.absolute === 0) return "no change";
  const signed = `${d.absolute > 0 ? "+" : ""}${fmt(d.absolute)}`;
  return `${signed} (${d.share === null ? "none the week before" : pct(d.share)})`;
}

/** The five labels of the summary table, in render order. Each renderer keeps
 * its own wording (the terminal's lowercase columns and cost noun, the
 * markdown's Title Case) — only the numbers are shared. */
export type DigestSummaryLabels = readonly [string, string, string, string, string];

/**
 * The summary table's rows as `[label, this period, prior, change]`. The
 * terminal renderer (`renderWeeklyDigest`) and the markdown one both build the
 * table from this, so a cell cannot read differently in `cc-analyzer report`
 * and in `report --md`.
 */
export function digestSummaryRows(d: WeeklyDigest, labels: DigestSummaryLabels): string[][] {
  const h = d.headline;
  const plain = (n: number): string => String(n);
  return [
    [
      labels[0],
      formatUSD(h.cost.current),
      formatUSD(h.cost.prior),
      formatDigestDelta(h.cost, formatUSD),
    ],
    [
      labels[1],
      plain(h.sessions.current),
      plain(h.sessions.prior),
      formatDigestDelta(h.sessions, plain),
    ],
    [
      labels[2],
      formatCompactDuration(h.activeMs.current),
      formatCompactDuration(h.activeMs.prior),
      formatDigestDelta(h.activeMs, formatCompactDuration),
    ],
    [
      labels[3],
      formatSignedCount(h.ioTokens.current),
      formatSignedCount(h.ioTokens.prior),
      formatDigestDelta(h.ioTokens, formatSignedCount),
    ],
    [
      labels[4],
      formatSignedCount(h.cacheTokens.current),
      formatSignedCount(h.cacheTokens.prior),
      formatDigestDelta(h.cacheTokens, formatSignedCount),
    ],
  ];
}

/**
 * Render a digest as paste-ready markdown. Deterministic and side-effect free
 * — the CLI (`cc-analyzer report --md`) and the web "copy as markdown" button
 * both call this, so the two can't produce different reports.
 */
export function buildDigestMarkdown(
  d: WeeklyDigest,
  /** Every indexed project's (label, root) pair; overrides `d.knownLabels`. */
  knownArg?: readonly KnownLabel[],
): string {
  const known = knownArg ?? d.knownLabels;
  const out: string[] = [];
  const h = d.headline;

  out.push(`## Claude Code weekly digest — ${d.period.start} → ${d.period.end}`);
  out.push("");
  out.push(`Compared with ${d.prior.start} → ${d.prior.end}.`);
  if (isPeriodInProgress(d)) {
    out.push("");
    out.push(WEEK_IN_PROGRESS_NOTE);
  }
  out.push("");
  out.push(`_${digestPrivacyNote(d)}_`);
  const framing = costFramingNote(d.costBasis);
  if (framing) {
    out.push("");
    out.push(`_${framing}_`);
  }
  out.push("");

  if (isEmptyPeriod(d)) {
    out.push("No sessions in this period.");
    out.push("");
    if (h.sessions.prior > 0) {
      out.push(
        `The prior period had ${h.sessions.prior} ${h.sessions.prior === 1 ? "session" : "sessions"} ` +
          `and ${formatUSD(h.cost.prior)} of usage.`,
      );
      out.push("");
    }
    const hint = newestWeekHint(d);
    if (hint) {
      out.push(hint);
      out.push("");
    }
  } else {
    out.push("### Summary");
    out.push("");
    // The label goes through the same `costNoun` the terminal renderer uses
    // (Title Cased here, since markdown headers are Title Case) so a pasted
    // subscription-basis digest doesn't call the same number "Cost" here and
    // "API-equivalent value" in the terminal.
    const costNounLabel = costNoun(d.costBasis);
    const costLabel = `${costNounLabel[0]?.toUpperCase() ?? ""}${costNounLabel.slice(1)}`;
    out.push(
      mdTable(
        ["Metric", "This period", "Prior", "Change"],
        ["left", "right", "right", "right"],
        digestSummaryRows(d, [
          costLabel,
          "Sessions",
          "Active time",
          "Input+output tokens",
          "Cache tokens",
        ]),
      ),
    );
    out.push("");

    if (d.projects.length > 0) {
      // Two roots can hold a project for the same cwd, so the table gets a
      // root column the moment more than one root is in play — same rule the
      // terminal renderer and `cmdProjects` apply.
      const { multiRoot, rootLabel } = labelProjects(
        d.projects,
        (p) => projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
        (p) => p.claudeDir,
        known,
      );
      out.push("### Top projects");
      out.push("");
      const cells = (
        name: string,
        row: Pick<DigestProjectRow, "cost" | "sessions" | "delta">,
        root: string,
      ): string[] => {
        const base = [
          mdText(name),
          formatUSD(row.cost),
          String(row.sessions),
          formatDigestDelta(row.delta, formatUSD),
        ];
        return multiRoot ? [...base, mdText(root)] : base;
      };
      const rows = d.projects.map((p) =>
        cells(
          projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
          p,
          rootLabel(p.claudeDir),
        ),
      );
      if (d.otherProjects) {
        rows.push(cells(otherProjectsLabel(d.otherProjects), d.otherProjects, ""));
      }
      out.push(
        mdTable(
          multiRoot
            ? ["Project", "Cost", "Sessions", "Change", "Claude dir"]
            : ["Project", "Cost", "Sessions", "Change"],
          multiRoot
            ? ["left", "right", "right", "right", "left"]
            : ["left", "right", "right", "right"],
          rows,
        ),
      );
      out.push("");
    }

    if (d.models.length > 0) {
      out.push("### Models");
      out.push("");
      out.push(
        mdTable(
          ["Model", "Calls", "Cost", "Prior"],
          ["left", "right", "right", "right"],
          d.models.map((m) => [
            mdText(m.model),
            formatSignedCount(m.calls),
            formatUSD(m.cost),
            formatUSD(m.priorCost),
          ]),
        ),
      );
      out.push("");
    }

    out.push("### Cache");
    out.push("");
    out.push(
      `- Writes ${formatUSD(d.cache.writeCost)}, reads ${formatUSD(d.cache.readCost)}, ` +
        `about ${formatUSD(d.cache.waste)} of the writes wasted (cached again, or never read back).`,
    );
    out.push("");

    const r = d.reliability;
    out.push("### Reliability");
    out.push("");
    out.push(
      `- Tool calls: ${formatSignedCount(r.toolCalls)} (${formatSignedCount(r.toolErrors)} errors, ` +
        `${(r.toolErrorRate * 100).toFixed(1)}%)`,
    );
    out.push(
      r.testRuns > 0
        ? `- Test runs: ${formatSignedCount(r.testRuns)} (${formatSignedCount(r.testFailures)} failed); ` +
            `worst failing streak ${r.worstTestFailStreak}`
        : "- Test runs: none detected",
    );
    out.push(
      `- Repeated identical tool calls: ${formatSignedCount(r.retries)} · ` +
        `redundant file reads: ${formatSignedCount(r.redundantReads)}`,
    );
    out.push(
      `- Corrections: ${formatSignedCount(r.correctionTurns)} of ${formatSignedCount(r.turns)} turns ` +
        `(${(r.correctionShare * 100).toFixed(0)}%) · ${formatSignedCount(r.interruptionTurns)} interrupted`,
    );
    out.push("");
    // Printed whenever the corrections line is, zero counts included: a "0 of N"
    // reads as "none happened", which an undercounting heuristic cannot claim.
    out.push(`_${CORRECTION_CAVEAT}_`);
    out.push("");

    if (d.skills.length > 0) {
      out.push("### Skills");
      out.push("");
      out.push(
        mdTable(
          ["Skill", "Invocations", "Turns", "Turn $"],
          ["left", "right", "right", "right"],
          d.skills.map((s) => [
            mdText(s.name),
            formatSignedCount(s.invocations),
            formatSignedCount(s.attributedTurns),
            formatUSD(s.attributedCost),
          ]),
        ),
      );
      out.push("");
      out.push(`_${SKILL_COST_CAVEAT}_`);
      out.push("");
    }
  }

  out.push("### Insights (current state, whole portfolio)");
  out.push("");
  if (d.insights.length === 0) {
    out.push("No findings — the portfolio looks healthy by every rule.");
  } else {
    for (const f of d.insights) {
      out.push(
        `- **${f.severity === "warning" ? "!" : "·"} ${mdProse(f.title)}** — ${mdText(f.evidence)}`,
      );
      out.push(`  - Next: ${mdProse(f.action)}`);
    }
  }
  out.push("");
  out.push("---");
  out.push("");
  out.push(
    `${ATTRIBUTION_NOTE} Insights above are current state across the whole portfolio, not ` +
      "period-scoped.",
  );
  out.push("");
  out.push(
    d.redacted
      ? "Generated by `cc-analyzer report --redact`."
      : "Generated by `cc-analyzer report`.",
  );
  return out.join("\n");
}
