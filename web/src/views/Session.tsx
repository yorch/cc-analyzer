import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { EmptyNotice, ErrorNotice, GoneNotice, goneFrom, LoadingNotice } from "../AsyncNotice.tsx";
import {
  api,
  buildContextGrowth,
  buildSessionDiagnostics,
  buildTurnSeries,
  burstAttributionNote,
  CACHE_WASTE_NOTE,
  CONTEXT_GROWTH_CAVEAT,
  CORRECTION_CAVEAT,
  type ContextGrowthEntry,
  type CostRankCohort,
  cacheWasteText,
  costFramingNote,
  cumulativeShares,
  errorRate,
  errorText,
  formatSignedUSD,
  groupSidechainBursts,
  indexedCostNote,
  isLargeGrowth,
  largestGrowth,
  MIN_RANK_COHORT,
  OUTCOME_CAVEAT,
  outcomeRows,
  ownValue,
  parseCoverageNote,
  pct,
  retriesText,
  type SessionAnalysis,
  type SessionResponse,
  SIGNAL_INFO,
  type SidechainBurst,
  SKILL_COST_CAVEAT,
  sessionOutcomes,
  shareOf,
  type TranscriptData,
  type TranscriptItem,
  type Turn,
  type TurnStep,
  topEntries,
  turnCostShape,
  turnFlags,
  unpricedNote,
  WHATIF_CAVEAT,
  whatIfNotes,
} from "../api.ts";
import { Card } from "../Card.tsx";
import { CodeText } from "../CodeText.tsx";
import { DiagnosticList } from "../DiagnosticList.tsx";
import { ExportMenu } from "../ExportMenu.tsx";
import { useFocusNew } from "../focus-new.ts";
import { cacheOf, callTokens, count, duration, ioOf, plural, tokensOf, usd } from "../format.ts";
import { tabTitle } from "../page-title.ts";
import { link, scrollHistory, useHashParam } from "../router.ts";
import { Seg } from "../Seg.tsx";
import { SessionCharts } from "../SessionCharts.tsx";
import { ClaudeRunNotice, SessionClaude, useClaudeRun } from "../SessionClaude.tsx";
import { SessionCopies } from "../SessionCopies.tsx";
import { SessionTimeline } from "../SessionTimeline.tsx";
import {
  clampWindow,
  restoredWindow,
  showEarlier,
  showLater,
  windowAt,
} from "../transcript-window.ts";
import { useAsync } from "../useAsync.ts";
import { usePageTitle } from "../usePageTitle.ts";
import { useProjects } from "../useProjects.ts";
import { type Accessors, useSort } from "../useSort.ts";
import { useWindowed } from "../useWindowed.tsx";
import { ViewPanel, ViewTabs } from "../ViewTabs.tsx";

type Tab = "summary" | "charts" | "timeline" | "turns" | "transcript" | "claude";
const SESSION_TABS = ["summary", "charts", "timeline", "turns", "transcript", "claude"] as const;

const NO_ITEMS: TranscriptItem[] = [];

/** A turn the page was asked to reveal. The nonce makes a repeat request for
 *  the same turn a new event, so clicking the same anchor twice still scrolls. */
interface TurnFocus {
  turn: number;
  nonce: number;
}

/**
 * Bring the requested turn's anchor into view and hand it the keyboard, once
 * per request. Focus matters as much as the scroll: the control that asked is
 * gone with its tab, and without this the next Tab press starts over at the top
 * of the page. `handled` lives in the page, not in the tab, so coming back to a
 * tab later does not replay an old jump. Runs after every render because a deep
 * link arrives before its anchor exists (data still loading, window not yet
 * widened).
 */
function useTurnFocus(
  focus: TurnFocus | null | undefined,
  handled: RefObject<TurnFocus | null>,
  anchorId: (turnIndex: number) => string,
) {
  useEffect(() => {
    if (!focus || handled.current === focus) return;
    const el = document.getElementById(anchorId(focus.turn));
    if (!el) return;
    handled.current = focus;
    el.scrollIntoView({ block: "start" });
    el.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  });
}

/** The anchor id every turn header carries, so charts and tables elsewhere in
 *  the page can point at one turn. */
export const turnAnchorId = (turnIndex: number): string => `turn-${turnIndex + 1}`;

export function Session({ id }: { id: string }) {
  const [tab, setTab] = useHashParam<Tab>("tab", "summary", SESSION_TABS);
  const claude = useClaudeRun(id);
  const handledFocus = useRef<TurnFocus | null>(null);
  const handledTranscriptFocus = useRef<TurnFocus | null>(null);
  const [focus, setFocus] = useState<TurnFocus | null>(null);
  // Cross-tab navigation: switch to Turns, then let `Turns` widen its window to
  // cover the turn and scroll to it once it has actually rendered.
  const goToTurn = (turnIndex: number) => {
    setFocus((prev) => ({ turn: turnIndex, nonce: (prev?.nonce ?? 0) + 1 }));
    setTab("turns");
  };
  // The other half of the trail: a chart or a turn row can hand the reader
  // straight to the words, at the expensive spot, instead of dead-ending in a
  // table. Same focus protocol as `goToTurn`, against the transcript's own
  // window and anchors.
  const [transcriptFocus, setTranscriptFocus] = useState<TurnFocus | null>(null);
  const goToTranscript = (turnIndex: number) => {
    setTranscriptFocus((prev) => ({ turn: turnIndex, nonce: (prev?.nonce ?? 0) + 1 }));
    setTab("transcript");
  };
  // Sticky once the transcript tab has been opened, so switching tabs doesn't
  // refetch — but the (potentially huge) transcript is never fetched eagerly.
  // `wanted` is derived during render so the very render that selects the tab
  // already asks for the data (no one-frame "0 items"); the latch keeps it on.
  const [transcriptWanted, setTranscriptWanted] = useState(false);
  const wanted = tab === "transcript" || transcriptWanted;
  useEffect(() => {
    if (tab === "transcript") setTranscriptWanted(true);
  }, [tab]);
  // Shared across every page that needs the project list — see useProjects.ts
  // — so this doesn't refetch the whole portfolio just to resolve one id. Only
  // the breadcrumb link reads it, so it never blocks the page.
  const projects = useProjects();
  // What each request says it already has, so a refresh does not make the server
  // read a huge session again only because something else was indexed.
  const held = useRef<{ session?: SessionResponse; transcript?: TranscriptData }>({});
  const analysis = useAsync(
    async (signal) => {
      const next = await api.session(id, signal, held.current.session);
      held.current.session = next;
      return next;
    },
    [id],
  );
  const transcript = useAsync(
    async (signal) => {
      if (!wanted) return null;
      const next = await api.transcript(id, signal, held.current.transcript);
      held.current.transcript = next;
      return next;
    },
    [id, wanted],
  );
  // Between the render that selects the tab and the effect that starts the
  // fetch, `transcript` still holds the idle null — treat that as loading.
  const transcriptLoading =
    transcript.loading || (wanted && transcript.data === null && !transcript.error);

  usePageTitle(
    analysis.data && (analysis.data.title ?? analysis.data.sessionId ?? id),
    tabTitle(tab),
    "Session",
  );

  if (analysis.loading) return <LoadingNotice>Loading session…</LoadingNotice>;
  if (analysis.error)
    return (
      <ErrorNotice
        error={analysis.error}
        cause={analysis.errorCause}
        retry={analysis.retry}
        label="Couldn’t load this session."
        page
      />
    );
  const a = analysis.data;
  if (!a) return null;
  // By id, not by path: two Claude roots can hold a project for the same
  // working directory, and a path match would link to whichever sorted first.
  const project = projects.data?.find((row) => row.projectId === a.projectId);
  const c = a.totals.cost;
  const unpriced = unpricedNote(a.pricingGaps.filter((g) => g.quality === "unpriced"));
  const gone = goneFrom(analysis.staleCause);
  // Lists and totals count nothing for a session the index dropped.
  const indexedNote = gone === "index" ? undefined : indexedCostNote(a.insights?.indexed, a.totals);
  const framing = costFramingNote(a.insights?.costBasis ?? "api");
  const unread = parseCoverageNote(a.parseCoverage);
  const rankCard = gone === "index" ? undefined : pickRankCohort(a.insights?.rank ?? null);

  return (
    <>
      <div className="crumbs">
        <a href={link.dashboard()}>Dashboard</a>
        {a.projectPath && " · "}
        {project ? (
          <a href={link.project(project.projectId)}>{a.projectPath}</a>
        ) : (
          <span className="muted">{a.projectPath}</span>
        )}
      </div>
      {/* The session itself loaded fine — this is only the shared project-list
          fetch (used solely for the breadcrumb link above) failing on its
          own. Non-blocking: surfaced with a retry rather than hidden. */}
      {projects.error && (
        <ErrorNotice
          error={errorText(projects.error)}
          retry={projects.retry}
          label="Couldn’t load the project link."
        />
      )}
      <header className="top">
        <h1>{a.title ?? a.sessionId ?? "(untitled)"}</h1>
        <ExportMenu sessionId={id} />
      </header>
      <GoneNotice what="session" cause={analysis.staleCause} />
      {a.parentMissing && (
        <div className="notice empty-notice" role="note">
          <strong>The main transcript of this session is gone.</strong> Only its subagent
          transcripts are left on disk, so there are no prompts and no turns to show. The cost and
          tokens below are what those subagents used. If the main file comes back, run{" "}
          <code>cc-analyzer index</code> and the full session returns.
        </div>
      )}
      {a.copies && a.copies.length > 0 && (
        <div className="notice empty-notice" role="note">
          <strong>This id has {plural(a.copies.length, "other copy", "other copies")}.</strong> You
          are looking at the preferred one. To see another, open it here:
          <SessionCopies rows={a.copies} />
        </div>
      )}
      {unread && (
        <div className="notice empty-notice" role="note">
          <strong>{unread}</strong>{" "}
          {a.sessionId && (
            <>
              For details, run <code>cc-analyzer doctor {a.sessionId}</code>.
            </>
          )}
        </div>
      )}
      {unpriced && <p className="est">{unpriced}</p>}

      <div className="cards">
        <Card label="Cost" value={usd(c.total)} sub={c.estimated ? "estimated" : undefined} />
        <Card label="Tokens" value={tokensOf(a.totals.tokens)} />
        <Card label="Turns" value={String(a.totals.turns)} sub={`${a.totals.apiCalls} api calls`} />
        <Card label="Tool calls" value={String(a.totals.toolCalls)} />
        <Card
          label="Duration"
          value={duration(a.durationMs)}
          sub={`${duration(a.totals.activeMs)} active`}
        />
        {a.totals.sidechainCost > 0 && (
          <Card
            label="Subagents"
            value={usd(a.totals.sidechainCost)}
            sub={`${a.totals.sidechainApiCalls} sidechain calls`}
          />
        )}
        {rankCard && (
          <Card label="Cost rank" value={`p${rankCard.cohort.pct}`} sub={rankCard.sub} />
        )}
      </div>
      {indexedNote && (
        <p className="muted">
          <CodeText text={indexedNote} />
        </p>
      )}
      {framing && <p className="muted">{framing}</p>}

      <ViewTabs
        items={SESSION_TABS}
        value={tab}
        onChange={setTab}
        label="Session Views"
        id="session"
        className="tabs"
      />

      {tab !== "claude" && <ClaudeRunNotice run={claude} onOpen={() => setTab("claude")} />}

      <ViewPanel id="session" view={tab}>
        {tab === "summary" && (
          <Summary a={a} onGoToTurn={goToTurn} onGoToTranscript={goToTranscript} />
        )}
        {tab === "charts" && (
          <SessionCharts a={a} onGoToTurn={goToTurn} onGoToTranscript={goToTranscript} />
        )}
        {tab === "timeline" && <SessionTimeline a={a} />}
        {tab === "turns" && (
          <Turns a={a} focus={focus} handled={handledFocus} onGoToTranscript={goToTranscript} />
        )}
        {tab === "transcript" && (
          <Transcript
            loading={transcriptLoading}
            error={transcript.error}
            retry={transcript.retry}
            items={transcript.data?.items ?? NO_ITEMS}
            focus={transcriptFocus}
            handled={handledTranscriptFocus}
            turns={a.turns}
            sessionCost={a.totals.cost.total}
            onGoToTurn={goToTurn}
          />
        )}
        {tab === "claude" && <SessionClaude run={claude} id={id} />}
      </ViewPanel>
    </>
  );
}

/**
 * Which cohort the Cost-rank card shows: the project's when it is big enough
 * to mean something (`MIN_RANK_COHORT`), else the portfolio's; no card at all
 * when both are tiny — "p50 of 2 sessions" is noise, not signal. When the
 * project cohort is shown, the portfolio rank rides along in the sub-line.
 */
function pickRankCohort(
  rank: { portfolio: CostRankCohort; project?: CostRankCohort } | null,
): { cohort: CostRankCohort; sub: string } | undefined {
  if (!rank) return undefined;
  const { portfolio, project } = rank;
  if (project && project.sessions >= MIN_RANK_COHORT) {
    const overall =
      portfolio.sessions > project.sessions ? ` · p${portfolio.pct} of all sessions` : "";
    return { cohort: project, sub: `of ${project.sessions} project sessions${overall}` };
  }
  if (portfolio.sessions >= MIN_RANK_COHORT) {
    return { cohort: portfolio, sub: `of ${portfolio.sessions} sessions` };
  }
  return undefined;
}

/** Rows in the Summary tab's "Costliest turns" block. Enough to answer "where
 *  did the money go" at a glance without turning the summary into a second
 *  Turns tab — the link into Turns is there for the rest. */
const COSTLIEST_TURNS = 5;

/**
 * The few turns that dominate the session's spend, as an entry point rather
 * than a report: every row jumps into the Turns tab at that turn. Ordered by
 * cost, so a session whose expensive turn sits at #480 still leads with it.
 */
function CostliestTurns({
  a,
  onGoToTurn,
  onGoToTranscript,
}: {
  a: SessionAnalysis;
  onGoToTurn: (turnIndex: number) => void;
  onGoToTranscript: (turnIndex: number) => void;
}) {
  const rows = useMemo(
    () => [...a.turns].sort((x, y) => y.cost.total - x.cost.total).slice(0, COSTLIEST_TURNS),
    [a],
  );
  const sessionCost = a.totals.cost.total;
  // Rows are already cost-descending, which is what makes the running share a
  // Pareto reading ("the top 3 are 61% of the spend") rather than a burn curve.
  const cum = useMemo(
    () =>
      cumulativeShares(
        rows.map((t) => t.cost.total),
        sessionCost,
      ),
    [rows, sessionCost],
  );
  if (rows.length === 0 || (rows[0]?.cost.total ?? 0) <= 0) return null;
  return (
    <section className="summary-group mt-3">
      <h2>Costliest turns</h2>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th className="num">#</th>
              <th className="num">Cost</th>
              <th className="num">Share</th>
              <th className="num">Cumulative</th>
              <th className="num">Calls</th>
              <th>Prompt</th>
              <th>Read</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t, i) => (
              <tr key={t.index}>
                <td className="num">
                  <button
                    type="button"
                    className="row-button"
                    title={`Open turn #${t.index + 1} in the Turns tab`}
                    onClick={() => onGoToTurn(t.index)}
                  >
                    #{t.index + 1}
                  </button>
                </td>
                <td className="num">{usd(t.cost.total)}</td>
                <td className="num">{pct(shareOf(t.cost.total, sessionCost))}</td>
                <td className="num">{pct(cum[i] ?? 0)}</td>
                <td className="num">{t.apiCalls.length}</td>
                <td className="muted">{t.prompt.slice(0, 80) || "(no text)"}</td>
                <td>
                  <button
                    type="button"
                    className="row-button"
                    title={`Read turn #${t.index + 1} in the transcript`}
                    onClick={() => onGoToTranscript(t.index)}
                  >
                    transcript
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Rows in the Summary tab's "Largest context additions" block. */
const LARGEST_ADDITIONS = 5;

/** The calls that put the most into the context, each leading to its turn. Only
 *  for a session that has a large one. */
function LargestAdditions({
  a,
  onGoToTurn,
  onGoToTranscript,
}: {
  a: SessionAnalysis;
  onGoToTurn: (turnIndex: number) => void;
  onGoToTranscript: (turnIndex: number) => void;
}) {
  const rows = useMemo(() => largestGrowth(buildContextGrowth(a), LARGEST_ADDITIONS), [a]);
  if (rows.length === 0) return null;
  return (
    <section className="summary-group mt-3">
      <h2>Largest context additions</h2>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th className="num">Turn</th>
              <th className="num">Call</th>
              <th className="num">Tokens added</th>
              <th className="num">Share of growth</th>
              <th>After</th>
              <th>Read</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr key={`${e.turnIndex}.${e.callIndex}`}>
                <td className="num">
                  <button
                    type="button"
                    className="row-button"
                    title={`Open turn #${e.turnIndex + 1} in the Turns tab`}
                    onClick={() => onGoToTurn(e.turnIndex)}
                  >
                    #{e.turnIndex + 1}
                  </button>
                </td>
                <td className="num">{e.callIndex + 1}</td>
                <td className="num">{count(e.deltaTokens)}</td>
                <td className="num">{pct(e.share)}</td>
                <td>{e.steps.join(", ") || "no tool call"}</td>
                <td>
                  <button
                    type="button"
                    className="row-button"
                    title={`Read turn #${e.turnIndex + 1} in the transcript`}
                    onClick={() => onGoToTranscript(e.turnIndex)}
                  >
                    transcript
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted">{CONTEXT_GROWTH_CAVEAT}</p>
    </section>
  );
}

function testRunsText(a: SessionAnalysis): string {
  if (a.testRuns === 0) return "none detected";
  const streak = a.testFailStreak > 1 ? `, up to ${a.testFailStreak} in a row` : "";
  return `${a.testRuns} (${a.testFailures} failed${streak})`;
}

function correctionsText(a: SessionAnalysis): string {
  const share = pct(shareOf(a.correctionTurns, a.totals.turns));
  return [
    ...(a.correctionTurns > 0 ? [`${plural(a.correctionTurns, "turn")} (${share})`] : []),
    ...(a.interruptionTurns > 0 ? [`${a.interruptionTurns} interrupted`] : []),
  ].join(" · ");
}

export function Summary({
  a,
  onGoToTurn,
  onGoToTranscript,
}: {
  a: SessionResponse;
  onGoToTurn: (i: number) => void;
  onGoToTranscript: (i: number) => void;
}) {
  const c = a.totals.cost;
  const t = a.totals.tokens;
  const diagnostics = useMemo(() => buildSessionDiagnostics(a), [a]);
  // The shared row set (labels, order, absent-not-$0 rule) — same list the
  // CLI report and TUI summary render; only the leading capital is local.
  const outcomes = useMemo(() => outcomeRows(sessionOutcomes(a)), [a]);
  const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const whatIf = a.insights?.whatIf;
  const cacheWaste = cacheWasteText(a);
  const corrected = a.correctionTurns > 0 || a.interruptionTurns > 0;
  // That finding already carries the caveat, right above.
  const correctionFinding = diagnostics.some((d) => d.code === "correction-loop");
  return (
    <section>
      <section className="session-diagnostics" aria-labelledby="session-diagnostics-title">
        <h2 id="session-diagnostics-title">Actionable diagnostics</h2>
        {diagnostics.length === 0 ? (
          <p className="muted">
            No notable context or cost patterns crossed the current diagnostic thresholds.
          </p>
        ) : (
          <DiagnosticList items={diagnostics} keyOf={(d) => d.code} />
        )}
      </section>
      <div className="summary-grid">
        <SummaryGroup title="Cost & Tokens" note={cacheWaste && CACHE_WASTE_NOTE}>
          <Row k="Cost (input/output)" v={`${usd(c.input)} / ${usd(c.output)}`} />
          <Row k="Cost (cache write/read)" v={`${usd(c.cacheWrite)} / ${usd(c.cacheRead)}`} />
          <Row k="Tokens (input/output)" v={`${count(t.inputTokens)} / ${count(t.outputTokens)}`} />
          <Row
            k="Tokens (cache write/read)"
            v={`${count(t.cacheWrite5mTokens + t.cacheWrite1hTokens)} / ${count(t.cacheReadTokens)}`}
          />
          {cacheWaste && <Row k={SIGNAL_INFO["cache-waste"].name} v={cacheWaste} />}
          {a.firstPromptTokens !== undefined && (
            <Row k={SIGNAL_INFO["context-tax"].name} v={count(a.firstPromptTokens)} />
          )}
          <Row
            k="Active / wall time"
            v={`${duration(a.totals.activeMs)} / ${duration(a.durationMs)}`}
          />
        </SummaryGroup>
        <SummaryGroup title="Execution" note={corrected && !correctionFinding && CORRECTION_CAVEAT}>
          <Row k="Models" v={Object.keys(a.models).join(", ") || "-"} />
          <Row k="Web search / fetch" v={`${a.totals.webSearches} / ${a.totals.webFetches}`} />
          <Row k="Stop reasons" v={topEntries(a.stopReasons) || "-"} />
          <Row k="Permission modes" v={topEntries(a.permissionModes) || "-"} />
          <Row k="Test runs" v={testRunsText(a)} />
          <Row k="Tool-call churn" v={retriesText(a)} />
          {a.redundantReads > 0 && (
            <Row k="Redundant file reads" v={`${a.redundantReads} (3rd or later read of a file)`} />
          )}
          {corrected && <Row k="Corrections" v={correctionsText(a)} />}
          <Row
            k="Compactions"
            v={
              a.compactions.length > 0
                ? `${a.compactions.length} (${a.compactions
                    .map(
                      (c) =>
                        `${c.trigger ?? "unknown"}${c.isSidechain ? " subagent" : ""}${c.inherited ? " inherited" : ""}`,
                    )
                    .join(", ")})`
                : "none"
            }
          />
        </SummaryGroup>
        <SummaryGroup title="Environment">
          <Row k="Git branches" v={a.gitBranches.join(", ") || "-"} />
          <Row k="CC versions" v={a.versions.join(", ") || "-"} />
          <Row k="Files touched" v={String(a.filesTouched.length)} />
          <Row k="Shell commands" v={topEntries(a.bashCommands, 8) || "-"} />
        </SummaryGroup>
        {outcomes.length > 0 && (
          <SummaryGroup title="Cost per outcome" note={OUTCOME_CAVEAT}>
            {outcomes.map((r) => (
              <Row key={r.label} k={capitalize(r.label)} v={usd(r.cost)} />
            ))}
          </SummaryGroup>
        )}
      </div>
      <CostliestTurns a={a} onGoToTurn={onGoToTurn} onGoToTranscript={onGoToTranscript} />
      <LargestAdditions a={a} onGoToTurn={onGoToTurn} onGoToTranscript={onGoToTranscript} />
      <Subagents bursts={a.sidechainBursts} onGoToTurn={onGoToTurn} />
      {whatIf?.summary.bestModel && (
        <section className="summary-group mt-3">
          <h2>What-if repricing</h2>
          <p>
            cheapest single model: {whatIf.summary.bestModel} at {usd(whatIf.summary.bestCost)} (
            {formatSignedUSD(whatIf.summary.bestDelta)} vs actual {usd(whatIf.summary.actualCost)})
          </p>
          <p className="muted">
            {whatIfNotes(whatIf.summary).join(" ")} {WHATIF_CAVEAT}
          </p>
        </section>
      )}
      {/* Detailed tools & skills breakdown — session-level, with error rates and turn-scoped cost */}
      {Object.keys(a.tools).length > 0 && (
        <section className="summary-group mt-3">
          <h2>Tools</h2>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Tool</th>
                  <th className="num">Count</th>
                  <th className="num">Errors</th>
                  <th className="num">Err %</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(a.tools)
                  .sort((x, y) => y[1] - x[1])
                  .map(([tool, n]) => {
                    const errs = ownValue(a.toolErrors, tool) ?? 0;
                    return (
                      <tr key={tool}>
                        <td>{tool}</td>
                        <td className="num">{n}</td>
                        <td className="num">{errs}</td>
                        <td className="num">{errorRate(errs, n)}</td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {Object.keys(a.skills).length > 0 && (
        <section className="summary-group mt-3">
          <h2>Skills</h2>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Skill</th>
                  <th className="num">Uses</th>
                  <th className="num">Turns</th>
                  <th className="num">Turn $</th>
                  <th className="num">Errors</th>
                  <th className="num">Err %</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(a.skills)
                  .sort((x, y) => y[1] - x[1])
                  .map(([skill, uses]) => {
                    const attr = ownValue(a.skillTurnCosts, skill);
                    const errs = ownValue(a.skillErrors, skill) ?? 0;
                    return (
                      <tr key={skill}>
                        <td>{skill}</td>
                        <td className="num">{uses}</td>
                        <td className="num">{attr?.turns ?? 0}</td>
                        <td className="num">{usd(attr?.cost ?? 0)}</td>
                        <td className="num">{errs}</td>
                        <td className="num">{errorRate(errs, uses)}</td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
          <p className="muted">{SKILL_COST_CAVEAT}</p>
        </section>
      )}
      {a.subagents.length > 0 && <p className="muted">Subagents: {a.subagents.join(", ")}</p>}
    </section>
  );
}

/**
 * Per-burst subagent spend: which agent ran, in which turn, and what it cost.
 *
 * The per-type rollup answers "what do my reviewers cost"; this answers "which
 * burst cost $3", which is the question a session view is actually asked. Both
 * render, rollup first, because a session with many same-type agents is
 * unreadable as bursts alone.
 */
function Subagents({
  bursts,
  onGoToTurn,
}: {
  bursts: SidechainBurst[];
  onGoToTurn?: (turnIndex: number) => void;
}) {
  const rows = useMemo(() => groupSidechainBursts(bursts), [bursts]);
  const note = burstAttributionNote(bursts);
  if (bursts.length === 0) return null;
  return (
    <section className="summary-group mt-3">
      <h2>Subagents</h2>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th className="num">Bursts</th>
              <th className="num">Calls</th>
              <th className="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.type}>
                <td>{r.type}</td>
                <td className="num">{r.bursts}</td>
                <td className="num">{r.apiCalls}</td>
                <td className="num">{usd(r.cost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="tablewrap mt-2">
        <table>
          <thead>
            <tr>
              <th className="num">#</th>
              <th>Type</th>
              <th>Agent</th>
              <th className="num">Turn</th>
              <th className="num">Calls</th>
              <th className="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {bursts.map((b, i) => (
              <tr key={b.agentId ?? `${b.startTime ?? "?"}-${i}`}>
                <td className="num">{i + 1}</td>
                <td>
                  {b.subagentType ?? "(unmatched)"}
                  {b.spawnDepth !== undefined && b.spawnDepth > 1 && (
                    <span className="muted"> · nested ×{b.spawnDepth}</span>
                  )}
                </td>
                <td className="muted">{b.agentId ?? "-"}</td>
                <td className="num">
                  <BurstTurnCell turnIndex={b.turnIndex} onGoToTurn={onGoToTurn} />
                </td>
                <td className="num">{b.apiCalls}</td>
                <td className="num">{usd(b.cost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {note && <p className="muted">{note}</p>}
    </section>
  );
}

/** A burst's turn number as a control into the Turns tab. `SidechainBurst`
 *  has carried `turnIndex` all along; this is the link it never had. */
function BurstTurnCell({
  turnIndex,
  onGoToTurn,
}: {
  turnIndex?: number;
  onGoToTurn?: (turnIndex: number) => void;
}) {
  if (turnIndex === undefined) return <>-</>;
  if (!onGoToTurn) return <>#{turnIndex + 1}</>;
  return (
    <button
      type="button"
      className="row-button"
      title={`Open turn #${turnIndex + 1} in the Turns tab`}
      onClick={() => onGoToTurn(turnIndex)}
    >
      #{turnIndex + 1}
    </button>
  );
}

/** `note`: what a reader must know about these rows, in their own box. */
function SummaryGroup({
  title,
  note,
  children,
}: {
  title: string;
  note?: string | false;
  children: ReactNode;
}) {
  return (
    <section className="summary-group">
      <h2>{title}</h2>
      <div className="tablewrap">
        <table>
          <tbody>{children}</tbody>
        </table>
      </div>
      {note && <p className="muted summary-note">{note}</p>}
    </section>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <tr>
      <td className="muted kv-key">{k}</td>
      <td>{v}</td>
    </tr>
  );
}

const TURNS_WINDOW = 100;
/** API calls shown per expanded turn: one autonomous turn can hold thousands. */
const CALLS_WINDOW = 100;

/** Wall-clock span of a turn, when both ends are timestamped. */
function turnWallMs(t: Turn): number | undefined {
  const start = t.startTime ? Date.parse(t.startTime) : Number.NaN;
  const end = t.endTime ? Date.parse(t.endTime) : Number.NaN;
  return Number.isNaN(start) || Number.isNaN(end) ? undefined : end - start;
}

const TURN_SORT_KEYS = ["index", "cost", "tokens", "calls", "time"] as const;

const TURN_ACCESSORS: Accessors<Turn> = {
  index: (t) => t.index,
  cost: (t) => t.cost.total,
  tokens: (t) => ioOf(t.tokens) + cacheOf(t.tokens),
  calls: (t) => t.apiCalls.length,
  time: (t) => turnWallMs(t) ?? 0,
};

function Turns({
  a,
  focus,
  handled,
  onGoToTranscript,
}: {
  a: SessionAnalysis;
  focus?: TurnFocus | null;
  handled: RefObject<TurnFocus | null>;
  onGoToTranscript?: (turnIndex: number) => void;
}) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  // Index-ascending by default: a session is a narrative, and ranking is an
  // added lens rather than a replacement. Clicking the active key flips the
  // direction, exactly as `SortTh` does for the tabled views.
  const sort = useSort(a.turns, TURN_ACCESSORS, "index", "asc");
  const rows = sort.sorted;
  const sessionCost = a.totals.cost.total;
  // `turnCostShape` is a pure function of the shared `TurnPoint`, so it is
  // derived from the same series the charts use and joined by turn index.
  const series = useMemo(() => buildTurnSeries(a), [a]);
  const shapes = useMemo(() => new Map(series.map((p) => [p.index, turnCostShape(p)])), [series]);
  const flags = useMemo(() => new Map(series.map((p) => [p.index, turnFlags(p)])), [series]);
  // Per-call context growth, keyed by the (turn, call-position) pair this view
  // already iterates — so the expanded call blocks below can say what each
  // call's steps put into the context.
  const growth = useMemo(() => buildContextGrowth(a), [a]);
  const growthByCall = useMemo(
    () => new Map(growth.entries.map((e) => [`${e.turnIndex}.${e.callIndex}`, e])),
    [growth],
  );
  // A requested turn widens the window before the scroll runs, so the anchor
  // exists by the time the effect below looks for it. Its POSITION, not its
  // number: under a cost sort turn #480 can be the first row.
  const focusPos = focus ? rows.findIndex((t) => t.index === focus.turn) : -1;
  // Plus a page after it: as the last row on the page it could not be scrolled
  // to the top.
  const { limit, more } = useWindowed(
    "turns",
    rows.length,
    TURNS_WINDOW,
    focusPos < 0 ? 0 : focusPos + TURNS_WINDOW,
  );
  useTurnFocus(focus, handled, turnAnchorId);
  const toggle = (i: number) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  if (a.turns.length === 0)
    return <EmptyNotice>No turns: this session holds no prompt from you.</EmptyNotice>;
  return (
    <div>
      <div className="trend-head">
        <span className="seg-group">
          sort{" "}
          <Seg
            label="Turn sort key"
            options={TURN_SORT_KEYS}
            value={sort.key as (typeof TURN_SORT_KEYS)[number]}
            onChange={sort.toggle}
          />{" "}
          <span className="muted" aria-hidden="true">
            {sort.dir === "asc" ? "▲" : "▼"}
          </span>
          <span className="sr-only">
            sorted by {sort.key}, {sort.dir === "asc" ? "ascending" : "descending"}; activate the
            active key again to reverse
          </span>
        </span>
      </div>
      {rows.slice(0, limit).map((t) => {
        const expanded = open.has(t.index);
        const shape = shapes.get(t.index);
        return (
          <div className="item" id={turnAnchorId(t.index)} key={t.index}>
            <button
              type="button"
              className="turnhead"
              onClick={() => toggle(t.index)}
              aria-expanded={expanded}
            >
              <span className="muted">{expanded ? "▾" : "▸"}</span>{" "}
              <span className="num">#{t.index + 1}</span> · {usd(t.cost.total)} ·{" "}
              <span className="muted">{pct(shareOf(t.cost.total, sessionCost))} of session</span> ·{" "}
              <span className="muted">{tokensOf(t.tokens)}</span> · {t.apiCalls.length} calls ·{" "}
              {shape ? (
                <>
                  <span className="turnshape" title={shape.detail}>
                    {shape.label}
                  </span>{" "}
                  ·{" "}
                </>
              ) : null}
              <span className="muted">
                {Object.entries(t.toolCounts)
                  .map(([n, c]) => `${n}:${c}`)
                  .join(" ") || "no tools"}
              </span>
              {flags.get(t.index)?.length ? (
                <span className="turnflags"> · {flags.get(t.index)?.join(" · ")}</span>
              ) : null}
              <div className="turnprompt">{t.prompt.slice(0, 140) || "(no text)"}</div>
            </button>
            {onGoToTranscript && (
              // Outside the expand button: a nested button would be invalid
              // markup and would swallow the expand click.
              <button
                type="button"
                className="row-button turnjump"
                title={`Read turn #${t.index + 1} in the transcript`}
                onClick={() => onGoToTranscript(t.index)}
              >
                read in transcript →
              </button>
            )}
            {/* The tag's reason, in text: its hover title reaches neither the
                keyboard nor a touch screen. */}
            {expanded && shape && <p className="muted turnwhy">{shape.detail}</p>}
            {expanded && <TurnCalls turn={t} growthByCall={growthByCall} />}
          </div>
        );
      })}
      {more}
      {growth.entries.length > 0 && <p className="muted">{CONTEXT_GROWTH_CAVEAT}</p>}
      {(a.correctionTurns > 0 || a.interruptionTurns > 0) && (
        <p className="muted">{CORRECTION_CAVEAT}</p>
      )}
    </div>
  );
}

/** The API calls of one expanded turn, in chunks. */
function TurnCalls({
  turn,
  growthByCall,
}: {
  turn: Turn;
  growthByCall: Map<string, ContextGrowthEntry>;
}) {
  const { limit, more } = useWindowed(`calls:${turn.index}`, turn.apiCalls.length, CALLS_WINDOW);
  return (
    <div className="turncalls">
      {turn.apiCalls.slice(0, limit).map((call, ci) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: API calls within a turn have no stable id; order is fixed
        <div key={`${turn.index}.${ci}`} className="callblock">
          <div className="calldivider">
            <span className="muted">{call.model ?? "?"}</span>
            <span className="muted">
              {usd(call.cost.total)} · {callTokens(call.tokens)}
              {call.cacheRewrite && (
                <span
                  className="turnflags"
                  title={`${count(call.cacheRewrite.tokens)} of the tokens written were already cached and had to be written again`}
                >
                  {" "}
                  (rewritten)
                </span>
              )}
              <ContextGrowthTag entry={growthByCall.get(`${turn.index}.${ci}`)} />
            </span>
          </div>
          {call.steps.map((step, si) => (
            <StepRow key={step.toolUseId ?? `${turn.index}.${ci}.${si}`} step={step} />
          ))}
        </div>
      ))}
      {more}
    </div>
  );
}

/**
 * "+47.0k ctx" beside an API call: what the steps that call issued put into
 * the context, from the shared `buildContextGrowth`. Flagged when the call is
 * a large share of everything that entered the context this session — a token
 * delta only, never a derived dollar (see `CONTEXT_GROWTH_CAVEAT`).
 */
function ContextGrowthTag({ entry }: { entry?: ContextGrowthEntry }) {
  if (!entry) return null;
  const big = isLargeGrowth(entry);
  return (
    <>
      {" · "}
      <span
        className={big ? "ctxgrowth big" : "ctxgrowth"}
        title={`${entry.steps.join(", ") || "this call"} added ${count(
          entry.deltaTokens,
        )} tokens to the context — ${pct(entry.share)} of this session's context growth`}
      >
        +{count(entry.deltaTokens)} ctx
      </span>
    </>
  );
}

function StepRow({ step }: { step: TurnStep }) {
  const [open, setOpen] = useState(false);
  const hasDetail = Boolean(step.detail?.input || step.detail?.result);
  const icon = STEP_ICON[step.kind] ?? "·";
  const content = (
    <>
      <span className="stepicon" aria-hidden="true">
        {icon}
      </span>
      <span className="steplabel">{step.label}</span>
      {step.summary && <span className="stepsummary">{step.summary}</span>}
      {step.status === "error" && <span className="err"> ✗</span>}
      {step.status === "ok" && <span className="ok"> ✓</span>}
      {step.resultHint && <span className="stephint">{step.resultHint}</span>}
    </>
  );
  return (
    <div className={`step k-${step.kind}`}>
      {hasDetail ? (
        <button
          type="button"
          className="steprow"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
        >
          {content}
        </button>
      ) : (
        <div className="steprow static">{content}</div>
      )}
      {open && hasDetail && (
        <div className="stepdetail">
          {step.detail?.input && step.kind !== "note" && step.kind !== "thinking" && (
            <>
              <div className="stepdetaillabel">input</div>
              <pre>{step.detail.input}</pre>
            </>
          )}
          {step.detail?.result && (
            <>
              <div className="stepdetaillabel">
                {step.kind === "note" || step.kind === "thinking" ? "full text" : "result"}
              </div>
              <pre>{step.detail.result}</pre>
            </>
          )}
          {step.detail?.truncated && (
            <div className="muted">truncated · see Transcript for full</div>
          )}
        </div>
      )}
    </div>
  );
}

const STEP_ICON: Record<string, string> = {
  note: "»",
  thinking: "◦",
  run: "$",
  read: "▤",
  edit: "✎",
  search: "⌕",
  skill: "◆",
  subagent: "⌥",
  web: "◍",
  task: "☑",
  ask: "?",
  tool: "·",
};

/** The anchor id every transcript turn divider carries, so a chart or a turn
 *  row can point the reader at where a turn's words start. Distinct from
 *  `turnAnchorId` — both tabs can be mounted in the same document. */
export const transcriptTurnAnchorId = (turnIndex: number): string =>
  `transcript-turn-${turnIndex + 1}`;

function Transcript({
  loading,
  error,
  retry,
  items,
  focus,
  handled,
  turns,
  sessionCost,
  onGoToTurn,
}: {
  loading: boolean;
  error: string | null;
  retry: () => void;
  items: TranscriptItem[];
  focus?: TurnFocus | null;
  handled: RefObject<TurnFocus | null>;
  turns: Turn[];
  sessionCost: number;
  onGoToTurn?: (turnIndex: number) => void;
}) {
  // `TranscriptItem.turnIndex` has always been there and nothing read it. It
  // is what lets the reader's position in the words carry a price tag.
  const costByTurn = useMemo(() => new Map(turns.map((t) => [t.index, t.cost.total])), [turns]);
  // First item of each turn — where a divider goes, and what a focus request
  // resolves to. Positional, so the window can be widened to reach it.
  const turnStarts = useMemo(() => {
    const starts = new Map<number, number>();
    items.forEach((item, i) => {
      if (!starts.has(item.turnIndex)) starts.set(item.turnIndex, i);
    });
    return starts;
  }, [items]);
  const [stored, setStored] = useState(() =>
    restoredWindow(scrollHistory.shown("transcript:from"), scrollHistory.shown("transcript:to")),
  );
  // A request to see a turn starts a page at that turn: everything before it
  // stays unmounted, and the turn is at the top with its own items below it.
  // Applied during render, so the anchor exists when `useTurnFocus` looks.
  const [applied, setApplied] = useState(handled.current);
  const focusPos = focus ? turnStarts.get(focus.turn) : undefined;
  if (focus && focus !== applied && focusPos !== undefined) {
    setApplied(focus);
    setStored(windowAt(focusPos));
  }
  const { from, to } = clampWindow(stored, items.length);
  const loaded = items.length > 0;
  useEffect(() => {
    if (!loaded) return;
    scrollHistory.setShown("transcript:from", from);
    scrollHistory.setShown("transcript:to", to);
  }, [loaded, from, to]);
  useTurnFocus(focus, handled, transcriptTurnAnchorId);
  // Items added above push the rest down. Put the one that was first back where
  // the reader saw it; not every browser anchors the scroll by itself.
  const section = useRef<HTMLElement>(null);
  const keep = useRef<{ el: HTMLElement; top: number } | null>(null);
  useLayoutEffect(() => {
    const kept = keep.current;
    keep.current = null;
    if (!kept) return;
    window.scrollBy(0, kept.el.getBoundingClientRect().top - kept.top);
    // The button is far above now, or gone: the keyboard goes on from here.
    kept.el.focus({ preventScroll: true });
  });
  const focusNew = useFocusNew();
  const earlier = () => {
    const el = section.current?.querySelector<HTMLElement>(".transcript-item");
    if (el) keep.current = { el, top: el.getBoundingClientRect().top };
    setStored(showEarlier({ from, to }));
  };
  if (loading) return <LoadingNotice>Loading transcript…</LoadingNotice>;
  if (error)
    return <ErrorNotice error={error} retry={retry} label="Couldn’t load the transcript." />;
  if (items.length === 0)
    return <EmptyNotice>The transcript of this session is empty.</EmptyNotice>;
  return (
    <section ref={section} tabIndex={-1} aria-label="Transcript">
      <p className="muted">
        {count(items.length)} items
        {to - from < items.length
          ? ` · showing ${(from + 1).toLocaleString()} to ${to.toLocaleString()}`
          : ""}
      </p>
      {from > 0 && (
        <div className="loadmore">
          <button type="button" onClick={earlier}>
            Show earlier
          </button>
          <button
            type="button"
            onClick={() => {
              setStored(windowAt(0));
              section.current?.focus({ preventScroll: true });
              section.current?.scrollIntoView({ block: "start" });
            }}
          >
            Go to start
          </button>
          <span className="muted">{count(from)} earlier</span>
        </div>
      )}
      {items.slice(from, to).map((item, i) => (
        <div key={item.index} className="transcript-item" tabIndex={-1}>
          {turnStarts.get(item.turnIndex) === from + i && (
            <TurnDivider
              turnIndex={item.turnIndex}
              cost={costByTurn.get(item.turnIndex)}
              sessionCost={sessionCost}
              onGoToTurn={onGoToTurn}
            />
          )}
          <div className={`item k-${item.kind}`}>
            <div className="head">
              {item.label}
              {item.isError && <span className="err"> ✗ error</span>}
            </div>
            <pre>{item.body || "(empty)"}</pre>
          </div>
        </div>
      ))}
      {to < items.length && (
        <div className="loadmore">
          <button
            type="button"
            onClick={(event) => {
              focusNew(event);
              setStored(showLater({ from, to }));
            }}
          >
            Show more
          </button>
          <span className="muted">{count(items.length - to)} remaining</span>
        </div>
      )}
    </section>
  );
}

/** A turn boundary in the transcript, priced. Also the anchor charts and
 *  tables scroll to, which is why it carries an id even with no cost known
 *  (an aggregate-mode payload, or items before the first real prompt). */
function TurnDivider({
  turnIndex,
  cost,
  sessionCost,
  onGoToTurn,
}: {
  turnIndex: number;
  cost?: number;
  sessionCost: number;
  onGoToTurn?: (turnIndex: number) => void;
}) {
  return (
    <div className="turndivider" id={transcriptTurnAnchorId(turnIndex)}>
      {onGoToTurn ? (
        <button
          type="button"
          className="row-button"
          title={`Open turn #${turnIndex + 1} in the Turns tab`}
          onClick={() => onGoToTurn(turnIndex)}
        >
          turn #{turnIndex + 1}
        </button>
      ) : (
        <span>turn #{turnIndex + 1}</span>
      )}
      {cost !== undefined && (
        <span className="muted">
          {usd(cost)} · {pct(shareOf(cost, sessionCost))} of session
        </span>
      )}
    </div>
  );
}
