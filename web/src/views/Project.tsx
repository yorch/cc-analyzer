import { labelProjects, projectDisplayName } from "../../../src/core/project-labels.ts";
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
  type CostDistribution,
  errorText,
  type HotFileRow,
  type IndexedSession,
  SIGNAL_INFO,
  searchable,
  type ToolUsageRow,
  type TurnDepthStats,
} from "../api.ts";
import { ExportMenu } from "../ExportMenu.tsx";
import { signalHref } from "../evidence-link.ts";
import { plural, relTime, shortPath, tokens, usd } from "../format.ts";
import { Histogram } from "../Histogram.tsx";
import { useCostWords } from "../live-store.ts";
import { PathText } from "../PathText.tsx";
import { tabTitle } from "../page-title.ts";
import { rootText } from "../project-label.ts";
import { link, useHashParam } from "../router.ts";
import { SearchField } from "../SearchField.tsx";
import { SessionLink } from "../SessionLink.tsx";
import { SortTh } from "../SortTh.tsx";
import { BurnPanel, ModelMix, ScatterPanel } from "../trend-charts.tsx";
import { useAsync } from "../useAsync.ts";
import { usePageTitle } from "../usePageTitle.ts";
import { useProjects } from "../useProjects.ts";
import { type Accessors, useSort } from "../useSort.ts";
import { ViewPanel, ViewTabs } from "../ViewTabs.tsx";

const SESSION_SORT: Accessors<IndexedSession> = {
  cost: (s) => s.cost,
  tokens: (s) => s.ioTokens + s.cacheTokens,
  turns: (s) => s.turns,
  tools: (s) => s.toolCalls,
  modified: (s) => s.mtimeMs,
  title: (s) => s.title ?? s.sessionId ?? "",
};
const HOT_FILE_SORT: Accessors<HotFileRow> = {
  sessions: (file) => file.sessions,
  day: (file) => file.lastDay ?? "",
  file: (file) => file.file,
};
const PROJECT_VIEWS = ["overview", "sessions", "trends", "files"] as const;
/** The signals worth asking one project's sessions about; the list page it
 *  opens can switch to any other. */
const PROJECT_SIGNALS = [
  "cache-waste",
  "retries",
  "test-streak",
  "re-reads",
  "corrections",
  "compactions",
  "context-tax",
  "tool-errors",
] as const;
type ProjectView = (typeof PROJECT_VIEWS)[number];

export function Project({ id }: { id: string }) {
  // Shared across every page that needs the project list — see useProjects.ts
  // — so navigating here from the Dashboard or a Session page doesn't refetch it.
  const projects = useProjects();
  // Three independent fetches: the sessions list gates the page, while the
  // (slower) trends and hot-file queries fill their own panels when they land.
  const { data, error, errorCause, staleCause, loading, retry } = useAsync(
    (signal) => api.sessions(id, signal),
    [id],
  );
  const filesState = useAsync((signal) => api.projectFiles(id, signal), [id]);
  const trendsState = useAsync((signal) => api.projectTrends(id, signal), [id]);
  const [query, setQuery] = useHashParam<string>("q", "");
  const [view, setView] = useHashParam<ProjectView>("view", "overview", PROJECT_VIEWS);
  const allSessions = data ?? [];
  const hotFiles = filesState.data ?? [];
  const trends = trendsState.data;
  const words = useCostWords();
  const project = projects.data?.find((p) => p.projectId === id);
  const name = projectDisplayName(project?.projectPath, id, project?.projectAlias);
  usePageTitle(shortPath(name), tabTitle(view), "Project");
  const q = searchable(query);
  const filtered = q
    ? allSessions.filter((s) => searchable(`${s.title ?? ""} ${s.sessionId ?? ""}`).includes(q))
    : allSessions;
  const sort = useSort(filtered, SESSION_SORT, "modified");
  const sessions = sort.sorted;
  useFilterStatus(q, `${sessions.length} of ${plural(allSessions.length, "session")}`);
  if (loading) return <LoadingNotice>Loading project…</LoadingNotice>;
  if (error) {
    // A bare id (old bookmark, hand-typed ref) can match more than one
    // root-qualified project — the server says so via a 409 candidate list
    // (`projectParam` in src/web/api.ts) instead of guessing; show the choice
    // rather than a bare "409" error.
    return (
      <ProjectFetchErrorNotice
        attempted={id}
        error={error}
        errorCause={errorCause}
        retry={retry}
        projects={projects.data}
        label="Couldn’t load this project."
        page
      />
    );
  }
  if (!data) return null;

  // Only worth naming when more than one Claude data dir is configured —
  // otherwise every project would carry the same redundant path.
  const { multiRoot } = labelProjects(
    projects.data ?? [],
    (p) => projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
    (p) => p.claudeDir,
  );

  return (
    <>
      <div className="crumbs">
        <a href={link.dashboard()}>← Dashboard</a>
      </div>
      {/* The sessions/files/trends fetch above succeeded, so the page still
          renders — but the shared project-list fetch failed independently,
          which is why the header below is missing its name/cost/tokens.
          Non-blocking: surfaced with a retry rather than hidden. */}
      {projects.error && (
        <ErrorNotice
          error={errorText(projects.error)}
          retry={projects.retry}
          label="Couldn’t load full project details (name, cost, tokens)."
        />
      )}
      <header className="top">
        <h1>{name}</h1>
        <span className="muted">
          {q
            ? `${sessions.length} of ${plural(allSessions.length, "session")}`
            : plural(allSessions.length, "session")}
          {project ? ` · ${usd(project.cost)}` : ""}
          {project ? ` · ${tokens(project.ioTokens, project.cacheTokens)} tokens` : ""}
          {project && project.compactions > 0
            ? ` · ${plural(project.compactions, "compaction")}`
            : ""}
          {multiRoot && project ? ` · ${rootText(project)}` : ""}
        </span>
        <ExportMenu projectId={id} />
      </header>
      <GoneNotice what="project" cause={staleCause} />

      <ViewTabs
        id="project"
        label="Project Sections"
        items={PROJECT_VIEWS}
        value={view}
        onChange={setView}
      />

      {view === "overview" && (
        <ViewPanel id="project" view={view}>
          {trendsState.loading && <LoadingNotice>Loading project analysis…</LoadingNotice>}
          {trendsState.error && (
            <ErrorNotice
              error={trendsState.error}
              retry={trendsState.retry}
              label="Couldn’t load the project analysis."
            />
          )}
          {trends && (
            <>
              <div className="analysis-intro">
                <p className="eyebrow">Project Analysis</p>
                <p className="muted">
                  Cost shape, agentic depth, and the tools this project leans on.
                </p>
              </div>
              <section className="trend-panel">
                <div className="trend-head">
                  <h2>Session cost distribution</h2>
                  <span className="muted">
                    how {words.spend} spreads across this project’s sessions
                  </span>
                </div>
                <CostDist d={trends.distribution} />
              </section>
              <section className="trend-panel">
                <div className="trend-head">
                  <h2>Turn depth</h2>
                  <span className="muted">main-chain API calls per turn</span>
                </div>
                <DepthDist depth={trends.turnDepth} />
              </section>
              <section className="trend-panel">
                <div className="trend-head">
                  <h2>Tool mix</h2>
                  <span className="muted">invocations across this project’s sessions</span>
                </div>
                <ToolMix tools={trends.tools} />
              </section>
            </>
          )}
        </ViewPanel>
      )}

      {view === "sessions" && (
        <ViewPanel id="project" view={view}>
          <SearchField
            label="Filter Sessions"
            placeholder="Filter sessions by title or id…"
            value={query}
            onChange={setQuery}
          />
          {sessions.length > 0 && (
            <p className="muted">
              Rank them by{" "}
              {PROJECT_SIGNALS.map((signal, i) => (
                <span key={signal}>
                  {i > 0 && " · "}
                  <a href={signalHref(signal, { projectId: id })}>
                    {SIGNAL_INFO[signal].name.toLowerCase()}
                  </a>
                </span>
              ))}
            </p>
          )}
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <SortTh label="Title" col="title" sort={sort} />
                  <SortTh label="Cost" col="cost" sort={sort} className="num" />
                  <SortTh label="Tokens" col="tokens" sort={sort} className="num" />
                  <SortTh label="Turns" col="turns" sort={sort} className="num" />
                  <SortTh label="Tools" col="tools" sort={sort} className="num" />
                  <SortTh label="Last active" col="modified" sort={sort} />
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={s.path}>
                    <td className="ident">
                      <SessionLink row={s} />
                    </td>
                    <td className="num">
                      {usd(s.cost)}
                      {s.costEstimated && (
                        <span className="est" title="estimated (heuristic pricing)">
                          {" ~"}
                          <span className="sr-only"> estimated (heuristic pricing)</span>
                        </span>
                      )}
                    </td>
                    <td className="num">{tokens(s.ioTokens, s.cacheTokens)}</td>
                    <td className="num">{s.turns}</td>
                    <td className="num">{s.toolCalls}</td>
                    <td className="muted">{relTime(s.mtimeMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {sessions.length === 0 && (
            <EmptyNotice>
              {q ? "No sessions match this filter." : "No sessions in this project."}
            </EmptyNotice>
          )}
        </ViewPanel>
      )}

      {view === "trends" && (
        <ViewPanel id="project" view={view}>
          {trendsState.loading && <LoadingNotice>Loading project trends…</LoadingNotice>}
          {trendsState.error && (
            <ErrorNotice
              error={trendsState.error}
              retry={trendsState.retry}
              label="Couldn’t load the project trends."
            />
          )}
          {trends && (
            <>
              {trends.daily.length > 0 && (
                <section className="trend-panel">
                  <BurnPanel daily={trends.daily} projectId={id} />
                </section>
              )}
              {trends.modelMix.length > 0 && (
                <section className="trend-panel">
                  <div className="trend-head">
                    <h2>Model mix</h2>
                    <span className="muted">daily {words.spend} per model in this project</span>
                  </div>
                  <ModelMix rows={trends.modelMix} projectId={id} />
                </section>
              )}

              <section className="trend-panel">
                <ScatterPanel points={trends.scatter} />
              </section>
            </>
          )}
        </ViewPanel>
      )}

      {view === "files" && (
        <ViewPanel id="project" view={view}>
          {filesState.loading && <LoadingNotice>Loading hot files…</LoadingNotice>}
          {filesState.error && (
            <ErrorNotice
              error={filesState.error}
              retry={filesState.retry}
              label="Couldn’t load the hot files."
            />
          )}
          {filesState.data && (
            <>
              <HotFiles
                rows={hotFiles}
                projectPath={project?.projectAlias ? null : (project?.projectPath ?? null)}
              />
              {hotFiles.length === 0 && <EmptyNotice>No edited files were recorded.</EmptyNotice>}
            </>
          )}
        </ViewPanel>
      )}
    </>
  );
}

function CostDist({ d }: { d: CostDistribution }) {
  const words = useCostWords();
  if (d.sessions === 0) return <EmptyNotice>No costed sessions yet.</EmptyNotice>;
  return (
    <>
      <p className="muted">
        {plural(d.sessions, "session")} · median {usd(d.p50)} · p90 {usd(d.p90)} · max {usd(d.max)}
        {d.topDecileShare !== null &&
          ` · top 10% of sessions carry ${(d.topDecileShare * 100).toFixed(0)}% of ${words.spend}`}
      </p>
      <Histogram rows={d.buckets.map((b) => ({ label: b.label, count: b.count }))} />
    </>
  );
}

function DepthDist({ depth }: { depth: TurnDepthStats }) {
  if (depth.turns === 0) return <EmptyNotice>No turns recorded yet.</EmptyNotice>;
  return (
    <>
      <p className="muted">
        {plural(depth.turns, "turn")} · avg {depth.avgDepth.toFixed(1)} calls/turn · deepest{" "}
        {depth.maxDepth}
      </p>
      <Histogram rows={depth.buckets.map((b) => ({ label: `${b.label} calls`, count: b.turns }))} />
    </>
  );
}

const TOOL_MIX_LIMIT = 12;

function ToolMix({ tools }: { tools: ToolUsageRow[] }) {
  if (tools.length === 0) return <EmptyNotice>No tool calls recorded yet.</EmptyNotice>;
  const top = tools.slice(0, TOOL_MIX_LIMIT);
  const errorful = top.filter((t) => t.errors > 0);
  return (
    <>
      <Histogram rows={top.map((t) => ({ label: t.tool, count: t.uses }))} />
      {tools.length > top.length && (
        <p className="muted spark-cap">
          showing the {top.length} most-used of {tools.length} tools
        </p>
      )}
      {errorful.length > 0 && (
        <p className="muted spark-cap">
          errors: {errorful.map((t) => `${t.tool} ${(t.errorRate * 100).toFixed(1)}%`).join(" · ")}
        </p>
      )}
    </>
  );
}

/** Files Claude keeps coming back to across this project's sessions. */
function HotFiles({ rows, projectPath }: { rows: HotFileRow[]; projectPath: string | null }) {
  const sort = useSort(rows, HOT_FILE_SORT, "sessions");
  if (rows.length === 0) return null;
  const prefix = projectPath ? `${projectPath}/` : "";
  const rel = (f: string) => (prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f);
  return (
    <section>
      <h2 className="section-h">Hot files · written or edited across sessions</h2>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <SortTh label="File" col="file" sort={sort} />
              <SortTh label="Sessions" col="sessions" sort={sort} className="num" />
              <SortTh label="Last Touched" col="day" sort={sort} />
            </tr>
          </thead>
          <tbody>
            {sort.sorted.map((f) => (
              <tr key={f.file}>
                <td className="mono ident">
                  <PathText path={rel(f.file)} />
                </td>
                <td className="num">{f.sessions}</td>
                <td className="muted">{f.lastDay ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
