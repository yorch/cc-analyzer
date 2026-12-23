import { projectDisplayName } from "../../../src/core/project-labels.ts";
import {
  EmptyNotice,
  ErrorNotice,
  GoneNotice,
  LoadingNotice,
  ProjectFetchErrorNotice,
} from "../AsyncNotice.tsx";
import { useFilterStatus } from "../announce.tsx";
import {
  api,
  CACHE_LEAKY_MIN_WRITE_COST,
  CACHE_VERDICT_MIN_WRITE_COST,
  CACHE_VERDICT_NOTE,
  CACHE_WASTE_NOTE,
  type ContextTax,
  cacheVerdict,
  costFramingNote,
  type IdleCacheBucket,
  INDEXED_COST_CAVEAT,
  type IndexedProject,
  matchesQuery,
  PORTFOLIO_DIAGNOSTIC_CODES,
  type PortfolioDiagnostic,
  type ProjectCacheRow,
  type SessionCacheRow,
  WHATIF_CAVEAT,
  type WhatIfRepricing,
  whatIfNotes,
} from "../api.ts";
import { DiagnosticList } from "../DiagnosticList.tsx";
import { EvidenceLinks } from "../EvidenceLinks.tsx";
import { sectionId, signalHref } from "../evidence-link.ts";
import { count, plural, shortPath, usd } from "../format.ts";
import { PathText } from "../PathText.tsx";
import { findingLabeller, projectMatches, rootLabeller } from "../project-label.ts";
import { link, useHashParam } from "../router.ts";
import { SearchField } from "../SearchField.tsx";
import { SessionLink } from "../SessionLink.tsx";
import { SortTh } from "../SortTh.tsx";
import { useAsync } from "../useAsync.ts";
import { usePageTitle } from "../usePageTitle.ts";
import { useProjects } from "../useProjects.ts";
import { useSectionFocus } from "../useSectionFocus.ts";
import { type Accessors, useSort } from "../useSort.ts";

function Verdict({ row }: { row: Parameters<typeof cacheVerdict>[0] }) {
  const v = cacheVerdict(row);
  return <span className={`verdict ${v}`}>{v}</span>;
}

/** Sorting the project column orders by the string the cell renders — the
 *  root-qualified label, since two Claude roots can hold the same path. */
const projectAccessors = (label: (row: ProjectCacheRow) => string): Accessors<ProjectCacheRow> => ({
  waste: (r) => r.waste,
  ratio: (r) => r.ratio,
  write: (r) => r.writeCost,
  read: (r) => r.readCost,
  sessions: (r) => r.sessions,
  project: label,
});

export function Insights() {
  const { data, error, loading, retry } = useAsync((signal) => api.insights(signal), []);
  // The whole project list (not the ranked slice) so collisions are judged
  // against every project; undefined while loading.
  const known = useProjects().data;
  // From the same payload as the findings, so the note and their wording always
  // describe the same basis.
  const framingNote = data ? costFramingNote(data.costBasis) : undefined;
  useSectionFocus();
  usePageTitle("Insights");
  const [query, setQuery] = useHashParam<string>("q", "");
  const q = query.toLowerCase();
  const all = data?.projects ?? [];
  // Labelled over every row, not the filtered slice, so a name's ambiguity
  // doesn't come and go as the reader types.
  const projectLabel = rootLabeller(all, known);
  const filtered = q ? all.filter((p) => projectMatches(q, p, projectLabel(p))) : all;
  const sort = useSort(filtered, projectAccessors(projectLabel), "waste");
  const rows = sort.sorted;
  useFilterStatus(q, `${rows.length} of ${plural(all.length, "project")}`);
  if (loading) return <LoadingNotice>Loading insights…</LoadingNotice>;
  if (error)
    return <ErrorNotice error={error} retry={retry} label="Couldn’t load cache insights." page />;
  if (!data) return null;

  const s = data.summary;
  const wastePct = s.totalCost > 0 ? Math.round((s.waste / s.totalCost) * 100) : 0;

  return (
    <>
      <header className="top">
        <h1>Insights</h1>
        <span className="muted">
          {usd(s.writeCost)} of cache writes
          {s.writeCost < CACHE_VERDICT_MIN_WRITE_COST
            ? " · too little to judge yet"
            : ` · about ${usd(s.waste)} of it wasted (${wastePct}% of the total)`}
        </span>
      </header>
      {framingNote && <p className="muted">{framingNote}</p>}
      <p className="muted">{INDEXED_COST_CAVEAT}</p>

      <PortfolioInsights diagnostics={data.diagnostics} known={known} totalCost={s.totalCost} />

      <h2 className="section-h">Cache efficiency</h2>
      <p className="muted">Projects ranked by wasted cache-write $. {CACHE_WASTE_NOTE}</p>
      <p className="insight-callout">
        <strong>What to look for:</strong> projects marked “leaky” repeatedly rebuild cache that was
        already there, or that nothing reads back.
      </p>
      <p className="muted">
        Write TTL mix: {count(data.ttl.write5mTokens)} tokens @5m · {count(data.ttl.write1hTokens)}{" "}
        tokens @1h (1h writes are priced ~2× input, 5m ~1.25×).
      </p>
      <p className="muted">R:W is the cache read-to-write token ratio. {CACHE_VERDICT_NOTE}</p>

      <IdleBuckets rows={data.idleBuckets} />

      <SearchField
        label="Filter Projects"
        placeholder="Filter projects…"
        value={query}
        onChange={setQuery}
      />

      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <SortTh label="Project" col="project" sort={sort} />
              <SortTh label="Waste" col="waste" sort={sort} className="num" />
              <SortTh label="R:W" col="ratio" sort={sort} className="num" />
              <th>Verdict</th>
              <SortTh label="Cache-write" col="write" sort={sort} className="num" />
              <SortTh label="Cache-read" col="read" sort={sort} className="num" />
              <SortTh label="Sessions" col="sessions" sort={sort} className="num" />
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.projectId}>
                <td className="ident">
                  <a href={link.insightsProject(p.projectId)}>
                    <PathText path={projectLabel(p)} />
                  </a>
                </td>
                <td className="num">{usd(p.waste)}</td>
                <td className="num">{p.ratio.toFixed(1)}×</td>
                <td>
                  <Verdict row={p} />
                </td>
                <td className="num">{usd(p.writeCost)}</td>
                <td className="num">{usd(p.readCost)}</td>
                <td className="num">{p.sessions}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && (
        <EmptyNotice>
          {q
            ? "No cache-active projects match this filter."
            : "No project has written to the prompt cache yet."}
        </EmptyNotice>
      )}

      <CostOptimization />
    </>
  );
}

/** Ranked portfolio findings from the bun-free rules engine — the "coach"
 * section: warnings first, each with observed evidence and a next action.
 * Project-scoped findings link to their project page. */
function PortfolioInsights({
  diagnostics,
  known,
  totalCost,
}: {
  diagnostics: PortfolioDiagnostic[];
  known: IndexedProject[] | null;
  /** With little or nothing used the rules had nothing to judge, so silence is
   *  not health. */
  totalCost: number;
}) {
  const findingLabel = findingLabeller(diagnostics, known);
  return (
    <section>
      <h2 className="section-h">Portfolio insights · what to do differently</h2>
      <p className="muted">
        Named heuristics folded over every portfolio signal — cache, compactions, context tax,
        repricing, errors, and your setup. Not a score: every finding shows its evidence and a
        suggested next step.
      </p>
      {diagnostics.length === 0 ? (
        <p className="muted">
          {totalCost >= CACHE_LEAKY_MIN_WRITE_COST
            ? `No findings — the portfolio looks healthy by every rule (${PORTFOLIO_DIAGNOSTIC_CODES.length} rules checked).`
            : totalCost > 0
              ? "No findings yet. Most rules need more usage than this before they can say anything."
              : "Nothing to judge yet: no indexed session has any API usage."}
        </p>
      ) : (
        <DiagnosticList
          items={diagnostics}
          keyOf={(d) => `${d.code}:${d.projectId ?? ""}`}
          extra={(d) => (
            <>
              {d.projectId && (
                <p>
                  <a href={link.project(d.projectId)}>{findingLabel(d)}</a>
                </p>
              )}
              <EvidenceLinks targets={d.evidenceTargets} />
            </>
          )}
        />
      )}
    </section>
  );
}

/** Context tax + what-if repricing, from `/api/analytics`. Fetched separately
 * from the cache data so a slow (or failing) analytics scan never blocks the
 * cache hit-list this page is primarily about. */
function CostOptimization() {
  const known = useProjects().data;
  const { data } = useAsync(() => api.analytics(), [], "analytics");
  // Here too: these sections can arrive after the page's last render, and only
  // this component renders again then.
  useSectionFocus();
  if (!data) return null;
  return (
    <>
      <ContextTaxPanel tax={data.contextTax} known={known} />
      <WhatIfPanel whatIf={data.whatIf} />
    </>
  );
}

/** The tokens every session in a project loads before the user types. */
function ContextTaxPanel({ tax, known }: { tax: ContextTax; known: IndexedProject[] | null }) {
  if (tax.summary.sessions === 0) return null;
  const projectLabel = rootLabeller(tax.byProject, known);
  return (
    <section>
      <h2 className="section-h">Context tax · what a session loads before you type</h2>
      <p className="muted">
        Prompt-side tokens of each session's first main-chain API call — the system prompt, your
        CLAUDE.md, and every MCP tool schema, loaded before your first word. Portfolio median{" "}
        <strong>{count(Math.round(tax.summary.medianTokens))}</strong> · p90{" "}
        <strong>{count(Math.round(tax.summary.p90Tokens))}</strong> tokens across{" "}
        {plural(tax.summary.sessions, "session")}.
      </p>
      <p className="muted">
        A heuristic baseline, not a measurement: a continuation session (resumed from a compaction
        summary) or one opened with a large paste inflates its own number, so read the median as the
        recurring floor and p90 as the bad case.
      </p>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th className="num">Median</th>
              <th className="num">p90</th>
              <th className="num">Average</th>
              <th className="num">Sessions</th>
            </tr>
          </thead>
          <tbody>
            {tax.byProject.map((p) => (
              <tr key={p.projectId}>
                <td className="ident">
                  <a href={link.project(p.projectId)}>
                    <PathText path={projectLabel(p)} />
                  </a>
                </td>
                <td className="num">{count(Math.round(p.medianTokens))}</td>
                <td className="num">{count(Math.round(p.p90Tokens))}</td>
                <td className="num">{count(Math.round(p.avgTokens))}</td>
                <td className="num">
                  <a href={signalHref("context-tax", { projectId: p.projectId })}>{p.sessions}</a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Each model's actual token mix replayed at the current models' rates. */
function WhatIfPanel({ whatIf }: { whatIf: WhatIfRepricing }) {
  if (whatIf.rows.length === 0) return null;
  const s = whatIf.summary;
  return (
    <section id={sectionId("what-if")}>
      <h2 className="section-h">What-if · the same tokens at another model's rates</h2>
      <p className="muted">
        Every model's actual token mix — input, output, both cache-write TTLs, and cache-read —
        priced at the rates of the current models.
        {s.bestModel && s.bestDelta < 0 && (
          <>
            {" "}
            Running all of it on <strong>{s.bestModel}</strong> would have priced out at{" "}
            <strong>{usd(s.bestCost)}</strong> instead of {usd(s.actualCost)} —{" "}
            <strong>{usd(-s.bestDelta)}</strong> lower.
          </>
        )}
      </p>
      <p className="insight-callout">
        <strong>Caveat:</strong> {WHATIF_CAVEAT}
      </p>
      <p className="muted">{whatIfNotes(s).join(" ")}</p>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Model</th>
              <th className="num">Calls</th>
              <th className="num">Actual $</th>
              <th>Repriced at</th>
            </tr>
          </thead>
          <tbody>
            {whatIf.rows.map((r) => (
              <tr key={r.model}>
                <td>{r.model}</td>
                <td className="num">{count(r.calls)}</td>
                <td className="num">{usd(r.cost)}</td>
                <td>
                  {r.alternatives.map((a) => (
                    <div key={a.model}>
                      {a.model}: {usd(a.cost)}{" "}
                      <span className={a.delta < 0 ? "delta-down" : "delta-up"}>
                        {a.delta < 0 ? "−" : "+"}
                        {usd(Math.abs(a.delta))}
                      </span>
                    </div>
                  ))}
                  {r.alternatives.length === 0 && <span className="muted">no alternatives</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Cross-insight: sessions bucketed by idle share vs how their cache amortized.
 * Waste concentrating in idle sessions ⇒ the cache expired between turns. */
function IdleBuckets({ rows }: { rows: IdleCacheBucket[] }) {
  if (!rows.some((r) => r.sessions > 0)) return null;
  return (
    <details className="idle-panel" id={sectionId("idle-cache")}>
      <summary>Idle time × cache waste — does waste concentrate in sessions that sat idle?</summary>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Session idle share</th>
              <th className="num">Sessions</th>
              <th className="num">R:W ratio</th>
              <th className="num">Write $ wasted</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.bucket}>
                <td>{r.bucket}</td>
                <td className="num">{count(r.sessions)}</td>
                <td className="num">{r.ratio.toFixed(1)}×</td>
                <td className="num">{(r.wasteShare * 100).toFixed(0)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted">
        Idle share = 1 − active/wall time. Correlational: long idle gaps let the 5-minute cache TTL
        lapse, so the next turn writes the same content to the cache again.
      </p>
    </details>
  );
}

const SESSION_SORT: Accessors<SessionCacheRow> = {
  waste: (r) => r.waste,
  ratio: (r) => r.ratio,
  write: (r) => r.writeCost,
  read: (r) => r.readCost,
  title: (r) => r.title ?? r.sessionId ?? "",
};

export function InsightsProject({ id }: { id: string }) {
  // Only needed for the ambiguous-id notice's candidate labels below — shared
  // with Project/Session so it's a no-op fetch once either has loaded it.
  const projects = useProjects();
  const { data, error, errorCause, loading, retry, staleCause } = useAsync(
    (signal) => api.insightsSessions(id, signal),
    [id],
  );
  const [query, setQuery] = useHashParam<string>("q", "");
  // Never `?? id`: a project with no cache-active sessions (or a NULL
  // project_path) would put a raw `<slug>~<name>` in the heading.
  const project = projects.data?.find((row) => row.projectId === id);
  const name = shortPath(projectDisplayName(project?.projectPath, id, project?.projectAlias));
  usePageTitle(name, "Insights");
  const q = query.trim();
  const all = data ?? [];
  const filtered = q
    ? all.filter((s) => matchesQuery(q, `${s.title ?? ""} ${s.sessionId ?? ""}`))
    : all;
  const sort = useSort(filtered, SESSION_SORT, "waste");
  const rows = sort.sorted;
  useFilterStatus(q, `${rows.length} of ${plural(all.length, "session")}`);
  // `|| projects.loading`: the ambiguous-id branch below reads projects.data
  // for its candidate labels, so wait for it too — otherwise a fast 409 can
  // flash raw ids before the shared cache resolves and relabels them.
  if (loading || projects.loading) return <LoadingNotice>Loading sessions…</LoadingNotice>;
  if (error) {
    // Same ambiguous-id 409 as the Project page — this route resolves `:id`
    // through the same `projectParam` helper (src/web/api.ts).
    return (
      <ProjectFetchErrorNotice
        attempted={id}
        error={error}
        errorCause={errorCause}
        retry={retry}
        projects={projects.data}
        label="Couldn’t load insight sessions."
        page
      />
    );
  }
  if (!data) return null;

  return (
    <>
      <div className="crumbs">
        <a href={link.insights()}>← Insights</a> · <a href={link.project(id)}>Project Overview</a>
      </div>
      <header className="top">
        <h1>{name}</h1>
        <span className="muted">
          {q ? `${rows.length} of ${plural(all.length, "session")}` : plural(all.length, "session")}{" "}
          with cache activity, ranked by waste
        </span>
      </header>
      <GoneNotice what="project" cause={staleCause} />
      <div className="cards compact-cards">
        <div className="card">
          <div className="label">Total Waste</div>
          <div className="value">{usd(all.reduce((sum, row) => sum + row.waste, 0))}</div>
        </div>
        <div className="card">
          <div className="label">Cache Sessions</div>
          <div className="value">{count(all.length)}</div>
        </div>
        <div className="card">
          <div className="label">Worst Session</div>
          <div className="value">{usd(Math.max(0, ...all.map((row) => row.waste)))}</div>
        </div>
      </div>

      <SearchField
        label="Filter Sessions"
        placeholder="Filter sessions…"
        value={query}
        onChange={setQuery}
      />

      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <SortTh label="Session" col="title" sort={sort} />
              <SortTh label="Waste" col="waste" sort={sort} className="num" />
              <SortTh label="R:W" col="ratio" sort={sort} className="num" />
              <th>Verdict</th>
              <SortTh label="Cache-write" col="write" sort={sort} className="num" />
              <SortTh label="Cache-read" col="read" sort={sort} className="num" />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={link.sessionRow(s) ?? `${s.title}-${s.waste}`}>
                <td className="ident">
                  <SessionLink row={s} />
                </td>
                <td className="num">{usd(s.waste)}</td>
                <td className="num">{s.ratio.toFixed(1)}×</td>
                <td>
                  <Verdict row={s} />
                </td>
                <td className="num">{usd(s.writeCost)}</td>
                <td className="num">{usd(s.readCost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && (
        <EmptyNotice>
          {q
            ? "No cache-active sessions match this filter."
            : "No session in this project has written to the prompt cache."}
        </EmptyNotice>
      )}
    </>
  );
}
