import { useEffect, useMemo, useRef, useState } from "react";
import { EmptyNotice, ErrorNotice, LoadingNotice } from "../AsyncNotice.tsx";
import { useFilterStatus } from "../announce.tsx";
import {
  ATTRIBUTION_NOTE,
  api,
  buildDigestMarkdown,
  CORRECTION_CAVEAT,
  type CostBasis,
  type CostDistribution,
  type CostWords,
  costFramingNote,
  costNoun,
  costWords,
  errorText,
  fillMonthGaps,
  formatDigestDelta,
  formatUSD,
  INDEXED_COST_CAVEAT,
  isDayString,
  isEmptyPeriod,
  isPeriodInProgress,
  lastCompleteWeek,
  type ModelRow,
  type MonthRow,
  type ProjectRow,
  pctEstimated,
  type SessionRankRow,
  type SessionSearchResult,
  type SessionWithProject,
  type StatsResponse,
  shiftDay,
  unpricedNote,
  WEEK_IN_PROGRESS_NOTE,
  type WeeklyDigest,
  weekPeriod,
} from "../api.ts";
import { Card } from "../Card.tsx";
import {
  activeAt,
  barLocate,
  ChartTip,
  clamp,
  TipHead,
  TipRow,
  usePointerIndex,
} from "../chart-hover.tsx";
import { copyText } from "../clipboard.ts";
import { ExportMenu } from "../ExportMenu.tsx";
import { callDaysHref } from "../evidence-link.ts";
import { maxOf } from "../extent.ts";
import { focusPage } from "../focus-new.ts";
import { count, date, duration, plural, tokens, usd } from "../format.ts";
import { Histogram } from "../Histogram.tsx";
import { checkLive, costBasisSaved, useEpoch } from "../live-store.ts";
import { MiniBar } from "../MiniBar.tsx";
import { PathText } from "../PathText.tsx";
import {
  digestKnownLabels,
  projectMatches,
  rootLabeller,
  sessionProjectRow,
  shortRootLabeller,
} from "../project-label.ts";
import { ReadOnlyNote, useReadOnly } from "../ReadOnlyNote.tsx";
import { link, useHashParam } from "../router.ts";
import { SearchField } from "../SearchField.tsx";
import { Seg } from "../Seg.tsx";
import { SessionCopies } from "../SessionCopies.tsx";
import { SessionLink } from "../SessionLink.tsx";
import { SortTh } from "../SortTh.tsx";
import { sessionRefFromInput } from "../session-ref.ts";
import { CHART_PAD, CHART_W, chartBox, useChartFrame, YAxis } from "../trend-charts.tsx";
import { useAsync } from "../useAsync.ts";
import { usePageTitle } from "../usePageTitle.ts";
import { useProjects } from "../useProjects.ts";
import { type Accessors, useSort } from "../useSort.ts";

const COST_BASIS_LABEL: Record<CostBasis, "API bill" | "Subscription"> = {
  api: "API bill",
  subscription: "Subscription",
};
const LABEL_COST_BASIS: Record<"API bill" | "Subscription", CostBasis> = {
  "API bill": "api",
  Subscription: "subscription",
};

const MONTH_SORT: Accessors<MonthRow> = {
  month: (m) => m.month,
  cost: (m) => m.cost,
  tokens: (m) => m.ioTokens + m.cacheTokens,
  sessions: (m) => m.sessions,
};
/** Sorting the project column must order by the same string the cell renders —
 *  the root-qualified label, not the bare path two roots can collide on. */
const projectAccessors = (label: (row: ProjectRow) => string): Accessors<ProjectRow> => ({
  cost: (p) => p.cost,
  tokens: (p) => p.ioTokens + p.cacheTokens,
  sessions: (p) => p.sessions,
  project: label,
});
const MODEL_SORT: Accessors<ModelRow> = {
  model: (m) => m.model,
  calls: (m) => m.calls,
  cost: (m) => m.cost,
  tokens: (m) => m.ioTokens + m.cacheTokens,
};
const TOP_SORT: Accessors<SessionRankRow> = {
  cost: (s) => s.cost,
  tokens: (s) => s.ioTokens + s.cacheTokens,
  date: (s) => s.startTime ?? "",
  title: (s) => s.title ?? s.sessionId ?? "",
};

export function Dashboard() {
  const { data, error, loading, retry } = useAsync(() => api.stats(), []);
  const [projectQuery, setProjectQuery] = useHashParam<string>("projects", "");
  usePageTitle("Dashboard");
  const [basisPending, setBasisPending] = useState(false);
  const [basisError, setBasisError] = useState<string | null>(null);
  const readOnly = useReadOnly();
  const handleCostBasisChange = (next: CostBasis) => {
    if (basisPending) return;
    setBasisPending(true);
    setBasisError(null);
    api
      .setCostBasis(next)
      .then((saved) => costBasisSaved(saved.costBasis))
      .catch((err) => setBasisError(errorText(err)))
      .finally(() => setBasisPending(false));
  };
  const byMonth = data?.byMonth ?? [];
  const byProject = data?.byProject ?? [];
  // Two Claude roots can hold a project for the same working directory; the
  // shared labeller names the root only on the rows that actually collide.
  // `known` is the full project list, so a row cut by a LIMIT still counts
  // toward collisions; undefined while it loads (rows-only labels).
  const known = useProjects().data;
  const projectLabel = rootLabeller(byProject, known);
  const estimatedLabel = shortRootLabeller(data?.estimatedByProject ?? [], known);
  const byModel = data?.byModel ?? [];
  const top = data?.top ?? [];
  const pq = projectQuery.toLowerCase();
  const projectFiltered = pq
    ? byProject.filter((p) => projectMatches(pq, p, projectLabel(p)))
    : byProject;
  const monthSort = useSort(byMonth, MONTH_SORT, "month", "asc");
  const projectSort = useSort(projectFiltered, projectAccessors(projectLabel), "cost");
  useFilterStatus(pq, `${projectFiltered.length} of ${plural(byProject.length, "project")}`);
  const modelSort = useSort(byModel, MODEL_SORT, "cost");
  const topSort = useSort(top, TOP_SORT, "cost");
  if (loading) return <LoadingNotice>Loading portfolio…</LoadingNotice>;
  if (error)
    return <ErrorNotice error={error} retry={retry} label="Couldn’t load the portfolio." page />;
  if (!data) return null;

  const { summary } = data;
  if (summary.sessions === 0) return <EmptyDashboard />;
  const words = costWords(data.costBasis);
  const maxMonth = Math.max(1, ...byMonth.map((m) => m.cost));
  const totalIo = summary.inputTokens + summary.outputTokens;
  const totalCache = summary.cacheWriteTokens + summary.cacheReadTokens;
  const share = summary.estimatedShare;
  const range =
    summary.firstDay && summary.lastDay ? `${summary.firstDay} → ${summary.lastDay}` : "—";
  const projectRows = pq ? projectSort.sorted : projectSort.sorted.slice(0, 15);
  const framingNote = costFramingNote(data.costBasis);
  const unpriced = unpricedNote(summary.unpriced);

  return (
    <>
      <h1 className="sr-only">Dashboard</h1>
      <div className="page-actions">
        <ExportMenu />
      </div>
      <section className="hero">
        <div className="hero-main">
          {/* The basis never changes the number — only the noun for it. */}
          <div className="hero-label">Est. {costNoun(data.costBasis)} (API rates)</div>
          <div className="hero-figure">{usd(summary.cost)}</div>
          <div className="hero-sub">
            {count(totalIo)} input and output tokens · {count(totalCache)} cache tokens
          </div>
          <div className="hero-sub">
            {range} · {plural(summary.sessions, "session")}
          </div>
          {share > 0 && (
            <div className="hero-sub">
              <span className="est">{pctEstimated(share)} estimated</span>: priced at a related
              model’s rate, because the model’s own price isn’t known yet.
            </div>
          )}
          {unpriced && (
            <div className="hero-sub">
              <span className="est">{unpriced}</span> Run <code>cc-analyzer pricing update</code>,
              then <code>cc-analyzer index</code>.
            </div>
          )}
          {framingNote && <div className="hero-sub">{framingNote}</div>}
          <div className="hero-sub">{INDEXED_COST_CAVEAT}</div>
          <div className="hero-sub cost-basis-control">
            <span title="Changes the wording only. Every figure stays the same.">How you pay</span>
            <Seg
              label="How you pay (changes the wording, not the numbers)"
              options={["API bill", "Subscription"] as const}
              value={COST_BASIS_LABEL[data.costBasis]}
              onChange={(label) => handleCostBasisChange(LABEL_COST_BASIS[label])}
              disabled={readOnly !== undefined}
            />
            {readOnly && (
              <ReadOnlyNote
                access={readOnly}
                what="Changing this"
                command={`cc-analyzer cost-basis ${data.costBasis === "api" ? "subscription" : "api"}`}
              />
            )}
            {basisError && <span className="cost-basis-error">Couldn’t save: {basisError}</span>}
          </div>
        </div>
        <dl className="hero-stats">
          <div>
            <dt>Projects</dt>
            <dd>{summary.projects}</dd>
          </div>
          <div>
            <dt>Sessions</dt>
            <dd>{count(summary.sessions)}</dd>
          </div>
          <div>
            <dt>Output tokens</dt>
            <dd>
              {count(summary.outputTokens)} <small>{count(summary.inputTokens)} input</small>
            </dd>
          </div>
          <div>
            <dt>Cache tokens read</dt>
            <dd>
              {count(summary.cacheReadTokens)}{" "}
              <small>{count(summary.cacheWriteTokens)} written</small>
            </dd>
          </div>
        </dl>
      </section>

      <SessionIdSearch />

      <GlobalSearch />

      <WeeklyDigestCard costBasis={data.costBasis} />

      <StatCards data={data} words={words} />

      <section>
        <h2>Session cost distribution</h2>
        <Distribution dist={data.distribution} words={words} />
      </section>

      <section>
        <h2>{words.Spend} by month</h2>
        {/* On this data the SHAPE (a flat year, then a ramp) is the story — a
            table alone hides it. The sortable table below stays as the exact-
            values / accessible fallback. */}
        <MonthBarChart rows={byMonth} title={`${words.Spend} by month`} />
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <SortTh label="Month" col="month" sort={monthSort} />
                <SortTh label="Cost" col="cost" sort={monthSort} className="num" />
                <SortTh label="Tokens" col="tokens" sort={monthSort} className="num" />
                <SortTh label="Sessions" col="sessions" sort={monthSort} className="num" />
                <th style={{ width: "34%" }}>
                  <span className="sr-only">Cost bar</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {monthSort.sorted.map((m) => (
                <tr key={m.month}>
                  <td>{m.month}</td>
                  <td className="num">{usd(m.cost)}</td>
                  <td className="num">{tokens(m.ioTokens, m.cacheTokens)}</td>
                  <td className="num">{m.sessions}</td>
                  <td>
                    <MiniBar value={m.cost} max={maxMonth} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <div className="trend-head">
          <h2>Top projects</h2>
          <a href={link.projects()}>View all projects →</a>
        </div>
        <SearchField
          label="Filter Projects"
          placeholder="Filter projects by path…"
          value={projectQuery}
          onChange={setProjectQuery}
        />
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <SortTh label="Project" col="project" sort={projectSort} />
                <SortTh label="Cost" col="cost" sort={projectSort} className="num" />
                <SortTh label="Tokens" col="tokens" sort={projectSort} className="num" />
                <SortTh label="Sessions" col="sessions" sort={projectSort} className="num" />
              </tr>
            </thead>
            <tbody>
              {projectRows.map((p) => (
                <tr key={p.projectId}>
                  <td className="ident">
                    <a href={link.project(p.projectId)}>
                      <PathText path={projectLabel(p)} />
                    </a>
                  </td>
                  <td className="num">{usd(p.cost)}</td>
                  <td className="num">{tokens(p.ioTokens, p.cacheTokens)}</td>
                  <td className="num">{p.sessions}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {projectRows.length === 0 && <EmptyNotice>No projects match this filter.</EmptyNotice>}
        {!pq && projectSort.sorted.length > projectRows.length && (
          <p className="muted">
            Showing the 15 highest-cost projects. Filter by path, or{" "}
            <a href={link.projects()}>view all projects</a>.
          </p>
        )}
      </section>

      <section>
        <h2>{words.Spend} by model</h2>
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <SortTh label="Model" col="model" sort={modelSort} />
                <SortTh label="Calls" col="calls" sort={modelSort} className="num" />
                <SortTh label="Cost" col="cost" sort={modelSort} className="num" />
                <SortTh label="Tokens" col="tokens" sort={modelSort} className="num" />
              </tr>
            </thead>
            <tbody>
              {modelSort.sorted.map((m) => (
                <tr key={m.model}>
                  <td>{m.model}</td>
                  <td className="num">{count(m.calls)}</td>
                  <td className="num">{usd(m.cost)}</td>
                  <td className="num">{tokens(m.ioTokens, m.cacheTokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>Most expensive sessions</h2>
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <SortTh label="Title" col="title" sort={topSort} />
                <SortTh label="Cost" col="cost" sort={topSort} className="num" />
                <SortTh label="Tokens" col="tokens" sort={topSort} className="num" />
                <SortTh label="Date" col="date" sort={topSort} />
              </tr>
            </thead>
            <tbody>
              {topSort.sorted.map((t) => (
                <tr key={`${link.sessionRow(t)}-${t.startTime}`}>
                  <td className="ident">
                    <SessionLink row={t} />
                  </td>
                  <td className="num">{usd(t.cost)}</td>
                  <td className="num">{tokens(t.ioTokens, t.cacheTokens)}</td>
                  <td className="muted">{t.startTime ? date(t.startTime) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {data.estimatedByProject.length > 0 && (
        <section>
          <h2>Heuristically priced {words.spend}</h2>
          <p className="muted">
            Projects with calls priced at a related model’s rate, because their own model’s price
            isn’t known yet. Treat these numbers as soft.
          </p>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Project</th>
                  <th className="num">Estimated $</th>
                  <th className="num">Share</th>
                  <th className="num">Total $</th>
                </tr>
              </thead>
              <tbody>
                {data.estimatedByProject.map((r) => (
                  <tr key={r.projectId}>
                    <td className="ident">
                      <a href={link.project(r.projectId)}>
                        <PathText path={estimatedLabel(r)} />
                      </a>
                    </td>
                    <td className="num">{usd(r.estimatedCost)}</td>
                    <td className="num">{(r.share * 100).toFixed(0)}%</td>
                    <td className="num">{usd(r.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

/** A single month would otherwise fill the whole chart. */
const MAX_BAR_W = 90;

/**
 * Monthly spend as bars. `rows` arrives in ascending `month` order (the
 * `spendByMonth` query's `ORDER BY month`) — the ramp this chart exists to
 * show only reads correctly chronologically, never re-sorted by the table
 * below. Months without sessions are drawn as empty slots, so the bars stay
 * evenly spaced in time. A discrete per-month total is a bar-chart quantity, not a line: with
 * ~14 points a bar per month stays individually readable, which is why this
 * doesn't reuse the continuous `LineChart`.
 */
function MonthBarChart({ rows: monthsWithSessions, title }: { rows: MonthRow[]; title: string }) {
  const rows = useMemo(() => fillMonthGaps(monthsWithSessions), [monthsWithSessions]);
  const n = rows.length;
  const { ref, scale, H } = useChartFrame(160);
  const max = maxOf(
    rows.map((r) => r.cost),
    1e-9,
  );
  // Guard div-by-zero for the empty series; the early return below (after
  // every hook has run — rules of hooks) is what actually degrades it.
  const slot = (CHART_W - CHART_PAD * 2) / Math.max(n, 1);
  const gap = Math.min(4, slot * 0.25);
  const y = (v: number) => H - CHART_PAD - (v / max) * (H - CHART_PAD * 2);
  const xCenter = (i: number) => CHART_PAD + i * slot + slot / 2;
  const { hover, pinned, bind } = usePointerIndex(n, barLocate(n, slot));
  const active = activeAt(hover, rows, n, xCenter);
  if (n === 0) return null;
  return (
    <>
      <div className="chart-wrap">
        <svg
          ref={ref}
          className="burnchart"
          viewBox={`0 0 ${CHART_W} ${H}`}
          style={chartBox(CHART_W, H)}
          role="img"
          aria-label={`${title} bar chart across ${n} months, peak ${usd(max)}`}
          {...bind}
        >
          <title>{title}</title>
          {rows.map((r, i) => {
            const h = r.cost > 0 ? Math.max((r.cost / max) * (H - CHART_PAD * 2), 1.5) : 0;
            const bw = clamp(slot - gap, 1, MAX_BAR_W);
            const bx = xCenter(i) - bw / 2;
            const hot = i === hover?.i ? " hot" : "";
            return (
              <rect
                key={r.month}
                className={`turnbar${hot}`}
                x={bx}
                y={H - CHART_PAD - h}
                width={bw}
                height={h}
              />
            );
          })}
          {/* After the bars, so a label's backdrop sits on top — see YAxis's doc. */}
          <YAxis max={max} y={y} format={usd} scale={scale} />
        </svg>
        {active && (
          <ChartTip x={xCenter(active.i)} pinned={pinned}>
            <TipHead>{active.p.month}</TipHead>
            <TipRow label="cost" value={usd(active.p.cost)} color="var(--signal)" />
            <TipRow label="sessions" value={count(active.p.sessions)} />
            <TipRow label="tokens" value={tokens(active.p.ioTokens, active.p.cacheTokens)} />
          </ChartTip>
        )}
      </div>
      <div className="axis">
        <span>{rows[0]?.month}</span>
        <span>{rows[n - 1]?.month}</span>
      </div>
    </>
  );
}

const DIGEST_CONTENTS = ["Full", "Redacted"] as const;
const DIGEST_CONTENTS_NOTE: Record<(typeof DIGEST_CONTENTS)[number], string> = {
  Full: "Full includes project names and paths, skill names, and file and server names in the insights.",
  Redacted:
    "Redacted replaces project, skill, tool, MCP server and file names (Project 1, skill-1) and " +
    "private model ids. It keeps dollar figures, counts, dates and public model names.",
};

/**
 * Compact weekly digest: one week at a glance (the last complete one unless the
 * reader steps to another), plus a "copy as markdown" button for that week. The markdown is built client-side with the same bun-free
 * `buildDigestMarkdown` the CLI's `report --md` uses — identical output, no
 * extra endpoint. The redacted choice copies what `report --md --redact` prints;
 * the server does the redacting. The full report lives in `cc-analyzer report`.
 */
function WeeklyDigestCard({ costBasis }: { costBasis: CostBasis }) {
  // Refetch when the hero's cost-basis toggle flips: the digest carries the
  // framing sentence, and the copied markdown must not go out with the old one.
  // `insights: false` keeps first paint cheap — the card below renders no
  // finding; only the copied markdown has an insights section, and that pays
  // for the full report at click time.
  const [weekParam, setWeekParam] = useHashParam<string>("week", "");
  const week = isDayString(weekParam) ? weekParam : undefined;
  const { data, error, loading, refreshing, retry } = useAsync(
    (signal) => api.report(week, { insights: false }, signal),
    [costBasis, week],
  );
  const [copied, setCopied] = useState<"idle" | "copying" | "ok" | "failed">("idle");
  // Which digest the status speaks of: another week may be on screen by then.
  const [copiedName, setCopiedName] = useState("");
  // The digest payload carries no `knownLabels`; the markdown's "claude dir"
  // column is decided over the whole portfolio, which `/api/projects` (cached,
  // shared with the other views) already holds. Absent while loading = judge by
  // the rendered rows only, exactly as a hand-built digest does.
  const allProjects = useProjects().data;
  const [contents, setContents] = useState<(typeof DIGEST_CONTENTS)[number]>("Full");
  // The digests to copy, each fetched once per week, index and cost basis and
  // reused across clicks.
  const epoch = useEpoch();
  const version = `${costBasis}:${epoch}`;
  const fetched = useRef({ version, digests: new Map<string, WeeklyDigest>() });
  // Settle back to idle so a stale "Copied" doesn't sit next to the button for
  // the rest of the session.
  useEffect(() => {
    if (copied !== "ok" && copied !== "failed") return;
    const timer = window.setTimeout(() => setCopied("idle"), 4000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // `useAsync` keeps the previous data while refetching, so after a cost-basis
  // flip the old digest (with the old framing sentence) is still in `data`.
  // Treat a basis mismatch as loading rather than showing or copying it.
  const stale = data !== null && data.costBasis !== costBasis;
  if (loading) return <LoadingNotice>Loading the weekly digest…</LoadingNotice>;
  if (error)
    return (
      <>
        <ErrorNotice error={error} retry={retry} label="Couldn’t load the weekly digest." />
        {week && (
          <button
            type="button"
            className="row-button"
            onClick={() => {
              focusPage();
              setWeekParam("");
            }}
          >
            Show the last complete week
          </button>
        )}
      </>
    );
  if (!data) return null;
  if (stale) return <LoadingNotice>Loading the weekly digest…</LoadingNotice>;

  const h = data.headline;
  const top = data.projects[0];
  const inProgress = isPeriodInProgress(data);
  // Steps from the week asked for, so quick clicks add up while one still loads.
  const asked = weekPeriod(week ?? data.period.start);
  // Not `disabled` there: the click that reaches it would lose the keyboard's focus.
  const newest = asked.end >= data.today;
  const show = (day: string) => {
    const { start } = weekPeriod(day);
    setWeekParam(start === lastCompleteWeek(data.today).start ? "" : start);
    setCopied("idle");
  };
  // Same labelling rule as every other table: tag a name with its root when
  // another root holds a project of that name (judged over the whole portfolio).
  const digestLabel = shortRootLabeller(data.projects, allProjects);
  const r = data.reliability;
  // `copyText` feature-detects `navigator.clipboard` (absent outside a secure
  // context — exactly what `serve --host 0.0.0.0` over plain http gives a phone
  // on the LAN) and reports failure rather than throwing.
  const copy = () => {
    // The first click per cost basis pays for the full report; re-entering
    // while that request is in flight would fetch it twice.
    if (copied === "copying") return;
    setCopied("copying");
    const name = `${contents} digest of ${data.period.start} → ${data.period.end}`;
    const settle = (result: "ok" | "failed") => {
      setCopiedName(name);
      setCopied(result);
    };
    void (async () => {
      try {
        if (fetched.current.version !== version) fetched.current = { version, digests: new Map() };
        const slots = fetched.current.digests;
        const slot = `${data.period.start}:${contents}`;
        const digest =
          slots.get(slot) ??
          (await api.report(data.period.start, { redact: contents === "Redacted" }));
        slots.set(slot, digest);
        // The basis was changed elsewhere since this page loaded: what gets copied
        // is current, so bring the page along.
        if (digest.costBasis !== costBasis) void checkLive("focus");
        // A redacted digest is labelled by its own rows: real root names stay out.
        const known = digest.redacted ? [] : (digestKnownLabels(allProjects) ?? []);
        settle((await copyText(buildDigestMarkdown(digest, known))) ? "ok" : "failed");
      } catch {
        settle("failed");
      }
    })();
  };

  return (
    <section aria-busy={refreshing}>
      <h2>Weekly digest</h2>
      <div className="digest-actions digest-weeks">
        <button type="button" onClick={() => show(shiftDay(asked.start, -7))}>
          ← Previous week
        </button>
        <button
          type="button"
          onClick={() => {
            if (!newest) show(shiftDay(asked.start, 7));
          }}
          aria-disabled={newest}
        >
          Next week →
        </button>
        <span className="muted" aria-live="polite">
          {data.period.start} → {data.period.end} · vs {data.prior.start} → {data.prior.end}
        </span>
      </div>
      {weekParam && !week && (
        <p className="muted">
          “{weekParam}” in the address is not a date (YYYY-MM-DD). This is the last complete week.
        </p>
      )}
      {inProgress && <p className="muted">{WEEK_IN_PROGRESS_NOTE}</p>}
      <p className="muted">{ATTRIBUTION_NOTE}</p>
      {isEmptyPeriod(data) ? (
        <>
          <EmptyNotice>No sessions in this period.</EmptyNotice>
          {data.newestDay && (
            <button
              type="button"
              className="row-button"
              onClick={() => {
                focusPage();
                show(data.newestDay as string);
              }}
            >
              Show the newest week with sessions ({weekPeriod(data.newestDay).start} →{" "}
              {weekPeriod(data.newestDay).end})
            </button>
          )}
        </>
      ) : (
        <div className="cards">
          <Card
            label="Cost"
            value={usd(h.cost.current)}
            sub={formatDigestDelta(h.cost, formatUSD)}
          />
          <Card
            label="Sessions"
            value={String(h.sessions.current)}
            sub={formatDigestDelta(h.sessions, (n) => String(n))}
          />
          <Card
            label="Top project"
            text
            value={top ? digestLabel(top) : "—"}
            sub={
              top && (
                <>
                  {usd(top.cost)} ·{" "}
                  <a href={callDaysHref(data.period, top.projectId)}>its&nbsp;sessions&nbsp;→</a>
                </>
              )
            }
          />
          <Card
            label="Corrections"
            value={`${(r.correctionShare * 100).toFixed(0)}%`}
            sub={`${count(r.correctionTurns)} of ${plural(r.turns, "turn")}`}
          />
        </div>
      )}
      {!isEmptyPeriod(data) && (
        <>
          <p>
            <a href={callDaysHref(data.period)}>
              Show the {plural(h.sessions.current, "session")} of this week →
            </a>
          </p>
          <p className="muted spark-cap">{CORRECTION_CAVEAT}</p>
        </>
      )}
      <div className="digest-actions">
        <Seg
          label="Contents of the copied digest"
          options={DIGEST_CONTENTS}
          value={contents}
          onChange={(next) => {
            setContents(next);
            setCopied("idle");
          }}
          disabled={copied === "copying"}
        />
        {/* Not `disabled` while it works: that would drop the keyboard's focus. */}
        <button type="button" onClick={copy} aria-disabled={copied === "copying"}>
          {copied === "copying" ? "Copying…" : "Copy as markdown"}
        </button>
        <span className="status" role="status" aria-live="polite">
          {copied === "copying" && "Building the full report…"}
          {copied === "ok" && `${copiedName} copied to the clipboard.`}
          {copied === "failed" &&
            `${copiedName}: couldn’t copy — the browser blocked clipboard access.`}
        </span>
      </div>
      <p className="muted digest-contents" aria-live="polite">
        {DIGEST_CONTENTS_NOTE[contents]}
      </p>
    </section>
  );
}

/** An index without sessions: a page of zeros would not say what to do. */
function EmptyDashboard() {
  return (
    <>
      <h1>Dashboard</h1>
      <div className="notice empty-notice" role="status">
        <strong>The index holds no sessions.</strong> Run <code>cc-analyzer index</code> on the
        computer that runs cc-analyzer; this page then updates by itself. If your sessions live
        somewhere else, run <code>cc-analyzer claude-dir</code> to see where it looks.
      </div>
    </>
  );
}

/** The tier-1 headline metrics: time, percentiles, cadence, forecast, subagents. */
function StatCards({ data, words }: { data: StatsResponse; words: CostWords }) {
  const d = data.duration;
  const dist = data.distribution;
  const st = data.streaks;
  const rr = data.runRate;
  const sc = data.sidechain;
  return (
    <div className="cards">
      <Card
        label="Time with Claude"
        value={duration(d.totalMs)}
        sub={`${duration(d.totalActiveMs)} active (${(d.activeShare * 100).toFixed(0)}%)`}
      />
      <Card
        label="Session length"
        value={duration(d.medianMs)}
        sub={`median · p90 ${duration(d.p90Ms)}`}
      />
      <Card
        label="Session cost"
        value={usd(dist.p50)}
        sub={`median · p90 ${usd(dist.p90)} · p99 ${usd(dist.p99)}`}
      />
      <Card
        label="Streak"
        value={`${st.currentStreak}d`}
        sub={`longest ${st.longestStreak}d · ${st.last30ActiveDays}/30 days active`}
      />
      <Card
        label={`Projected ${rr.month}`}
        value={usd(rr.projected)}
        sub={`${usd(rr.monthToDate)} so far · ${rr.prevMonth} was ${usd(rr.prevMonthTotal)}`}
      />
      <Card
        label={`Subagent ${words.spend}`}
        value={usd(sc.cost)}
        sub={
          sc.cost > 0
            ? `${(sc.share * 100).toFixed(0)}% of total · ${plural(sc.calls, "call")}`
            : "—"
        }
      />
    </div>
  );
}

/** Histogram of per-session cost plus the spend-concentration headline. */
function Distribution({ dist, words }: { dist: CostDistribution; words: CostWords }) {
  return (
    <>
      <p className="muted">
        {plural(dist.sessions, "costed session")} · mean {usd(dist.mean)}
        {dist.topDecileShare !== null && (
          <>
            {" "}
            · the top 10% of sessions carry{" "}
            <strong>{(dist.topDecileShare * 100).toFixed(0)}%</strong> of all {words.spend}
          </>
        )}
      </p>
      <Histogram rows={dist.buckets.map((b) => ({ label: b.label, count: b.count }))} />
    </>
  );
}

function SessionIdSearch() {
  const [input, setInput] = useState("");
  const [copies, setCopies] = useState<SessionWithProject[]>([]);
  const [busy, setBusy] = useState(false);
  // Only the newest lookup may navigate, and none after the page is left.
  const lookup = useRef<AbortController | null>(null);
  useEffect(() => () => lookup.current?.abort(), []);
  const ref = sessionRefFromInput(input);
  const change = (next: string) => {
    lookup.current?.abort();
    setBusy(false);
    setCopies([]);
    setInput(next);
  };
  // The server is asked first, because only it can tell a path that names one
  // file from an id that several copies share. An id it does not know, or a
  // lookup that fails, goes to the session page, which says what is wrong.
  const open = async () => {
    lookup.current?.abort();
    const controller = new AbortController();
    lookup.current = controller;
    setBusy(true);
    const found = await api
      .resolveSession(input, controller.signal)
      .then((r) => r.sessions)
      .catch(() => []);
    if (controller.signal.aborted) return;
    setBusy(false);
    if (found.length > 1) setCopies(found);
    else window.location.hash = (found[0] && link.sessionRow(found[0])) ?? link.session(ref);
  };

  return (
    <section aria-labelledby="session-id-search-title">
      <h2 id="session-id-search-title">Open session by ID or path</h2>
      <p className="muted">
        Paste a session UUID, or the path of its .jsonl file, to go straight to that session.
      </p>
      <form
        className="session-id-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (ref && !busy) void open();
        }}
      >
        <SearchField
          label="Session ID or file path"
          placeholder="e.g., 01a03650-f38d-7d62-8890-78a99b65b93a or /path/to/session.jsonl"
          value={input}
          onChange={change}
        />
        <button type="submit" disabled={!ref} aria-disabled={busy}>
          Open
        </button>
      </form>
      <div aria-live="polite">
        {copies.length > 0 && (
          <>
            <p>{plural(copies.length, "session")} have this id. Choose the one to open:</p>
            <SessionCopies rows={copies} />
          </>
        )}
      </div>
    </section>
  );
}

const NO_RESULTS: SessionSearchResult = { rows: [], total: 0 };

/** How many sessions matched, and whether the list below is all of them. */
function searchSummary({ rows, total }: SessionSearchResult): string {
  if (total === rows.length) {
    return `${plural(total, "session")} ${total === 1 ? "matches" : "match"} this search.`;
  }
  return total === undefined
    ? `Showing the ${rows.length} most recent matches; there may be more. Add words to narrow it.`
    : `Showing the ${rows.length} most recent of ${count(total)} matches. Add words to narrow it.`;
}

function GlobalSearch() {
  const [q, setQ] = useHashParam<string>("search", "");
  const [found, setFound] = useState<SessionSearchResult>(NO_RESULTS);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState("");
  const results = found.rows;
  // Same labelling rule as the project tables: two roots can hold the same path.
  const projectLabel = shortRootLabeller(results.map(sessionProjectRow), useProjects().data);
  const query = q.trim();
  const epoch = useEpoch();

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new index (epoch) asks again
  useEffect(() => {
    if (query.length < 2) {
      setFound(NO_RESULTS);
      setStatus("idle");
      return;
    }
    let cancelled = false;
    setStatus("loading");
    const timer = window.setTimeout(() => {
      api
        .searchSessions(query)
        .then((r) => {
          if (!cancelled) {
            setFound(r);
            setStatus("ready");
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setFound(NO_RESULTS);
            setError(errorText(err));
            setStatus("error");
          }
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, epoch]);

  return (
    <section>
      <h2>Search sessions</h2>
      <SearchField
        label="Search Sessions"
        hideLabel
        placeholder="Search all sessions by title, id, or project…"
        value={q}
        onChange={setQ}
        describedBy="session-search-status"
      />
      <div id="session-search-status" aria-live="polite">
        {status === "loading" && <p className="muted">Searching…</p>}
        {status === "ready" && results.length > 0 && (
          <p className="muted">{searchSummary(found)}</p>
        )}
        {status === "ready" && results.length === 0 && (
          <EmptyNotice>No sessions match this search.</EmptyNotice>
        )}
        {status === "error" && <p className="notice error-notice">Search failed. {error}</p>}
      </div>
      {results.length > 0 && (
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <th>Title</th>
                <th>Project</th>
                <th className="num">Cost</th>
                <th className="num">Tokens</th>
              </tr>
            </thead>
            <tbody>
              {results.map((s) => (
                <tr key={s.path}>
                  <td className="ident">
                    <SessionLink row={s} />
                  </td>
                  <td className="muted">
                    {s.projectPath ? projectLabel(sessionProjectRow(s)) : "—"}
                  </td>
                  <td className="num">{usd(s.cost)}</td>
                  <td className="num">{tokens(s.ioTokens, s.cacheTokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
