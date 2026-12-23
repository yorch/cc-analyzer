import { projectDisplayName } from "../../../src/core/project-labels.ts";
import { EmptyNotice, LoadingNotice, ProjectFetchErrorNotice } from "../AsyncNotice.tsx";
import { useFilterStatus } from "../announce.tsx";
import {
  api,
  callDayNote,
  costFramingNote,
  formatSignalNumber,
  isSessionSignal,
  SESSION_SIGNALS,
  type SessionSignal,
  type SessionSignalsResponse,
  SIGNAL_INFO,
  type SignalSession,
  searchable,
  signalCaveat,
  signalDetail,
  signalEmptyText,
  signalSummary,
} from "../api.ts";
import { SCOPE_PARAMS, scopeFilters, signalHref } from "../evidence-link.ts";
import { count, plural, relTime, usd } from "../format.ts";
import { PathText } from "../PathText.tsx";
import { projectMatches, rootLabeller } from "../project-label.ts";
import { link, useHashParam } from "../router.ts";
import { SearchField } from "../SearchField.tsx";
import { SessionLink } from "../SessionLink.tsx";
import { SortTh } from "../SortTh.tsx";
import { useAsync } from "../useAsync.ts";
import { usePageTitle } from "../usePageTitle.ts";
import { useProjects } from "../useProjects.ts";
import { type Accessors, useSort } from "../useSort.ts";
import { useWindowed } from "../useWindowed.tsx";

const ROWS_STEP = 100;

const accessors = (project: (s: SignalSession) => string): Accessors<SignalSession> => ({
  value: (s) => s.value,
  title: (s) => s.title ?? s.sessionId ?? "",
  project,
  cost: (s) => s.cost,
  turns: (s) => s.turns,
  modified: (s) => s.mtimeMs,
});

/**
 * The sessions behind a number: every finding, and the Tools and project pages,
 * link here with the signal (and scope) their figure came from. The summary line
 * repeats that figure over the same rows, so the page a reader lands on always
 * shows what sent them.
 */
export function Sessions() {
  const [by, setBy] = useHashParam<SessionSignal>("by", "cost", SESSION_SIGNALS);
  const [projectId, setProject] = useHashParam<string>(SCOPE_PARAMS.projectId, "");
  const [tool, setTool] = useHashParam<string>(SCOPE_PARAMS.tool, "");
  const [version, setVersion] = useHashParam<string>(SCOPE_PARAMS.version, "");
  const [idle, setIdle] = useHashParam<string>(SCOPE_PARAMS.idle, "");
  const [from, setFrom] = useHashParam<string>(SCOPE_PARAMS.from, "");
  const [to, setTo] = useHashParam<string>(SCOPE_PARAMS.to, "");
  const [activeFrom, setActiveFrom] = useHashParam<string>(SCOPE_PARAMS.activeFrom, "");
  const [activeTo, setActiveTo] = useHashParam<string>(SCOPE_PARAMS.activeTo, "");
  const projects = useProjects();
  const asked = { projectId, tool, version, idle, from, to, activeFrom, activeTo };
  const { data, error, errorCause, loading, refreshing, retry } = useAsync(
    (signal) => api.sessionSignals(by, asked, signal),
    [by, projectId, tool, version, idle, from, to, activeFrom, activeTo],
  );

  const project = error ? projects.data?.find((p) => p.projectId === projectId) : data?.project;
  const projectName = project
    ? rootLabeller([project], projects.data)(project)
    : projectDisplayName(null, projectId);
  const filters = scopeFilters(error ? asked : data?.scope, projectName);
  usePageTitle(
    `Sessions by ${SIGNAL_INFO[by].name.toLowerCase()}`,
    filters.map(([, label]) => label).join(", "),
  );
  const clearCallDays = () => {
    setActiveFrom("");
    setActiveTo("");
  };
  const clear = {
    projectId: setProject,
    tool: setTool,
    version: setVersion,
    idle: setIdle,
    from: setFrom,
    to: setTo,
    activeFrom: clearCallDays,
    activeTo: clearCallDays,
  };

  return (
    <>
      <header className="top">
        <h1>Sessions</h1>
        <span className="muted">
          {data ? SIGNAL_INFO[data.signal].title : "ranked by one signal"}
          {data?.project && (
            <>
              {" "}
              in <a href={link.project(data.project.projectId)}>{projectName}</a>
            </>
          )}
        </span>
      </header>
      <div className="signal-controls">
        <label className="search-label" htmlFor="signal-select">
          Rank by
        </label>
        <select
          id="signal-select"
          value={by}
          onChange={(event) => {
            if (isSessionSignal(event.target.value)) setBy(event.target.value);
          }}
        >
          {SESSION_SIGNALS.map((s) => (
            <option key={s} value={s}>
              {SIGNAL_INFO[s].name}
            </option>
          ))}
        </select>
        {filters.map(([field, label]) => (
          <button
            key={field}
            type="button"
            className="row-button"
            onClick={() => {
              clear[field]("");
              // This button is about to disappear; do not drop the focus with it.
              document.getElementById("signal-select")?.focus();
            }}
            title={`Remove this filter: ${label}`}
          >
            {/* One flex item, so a long path wraps on a phone and keeps its ×. */}
            <span>
              {field === "projectId" ? <PathText path={label} /> : label}{" "}
              <span aria-hidden="true">×</span>
            </span>
            <span className="sr-only"> (remove filter)</span>
          </button>
        ))}
      </div>
      {loading && <LoadingNotice>Loading sessions…</LoadingNotice>}
      {error && (
        <ProjectFetchErrorNotice
          attempted={projectId}
          error={error}
          errorCause={errorCause}
          retry={retry}
          projects={projects.data}
          label="Couldn’t load these sessions."
          hrefOf={(id) => signalHref(by, { ...asked, projectId: id })}
        />
      )}
      {data && (
        <div aria-busy={refreshing}>
          {/* Keyed: a new signal starts at its own ranking, not at the sort and
              row count chosen for the one before. */}
          <SignalTable
            key={`${data.signal}:${JSON.stringify(data.scope)}`}
            data={data}
            showProject={data.project === null}
          />
        </div>
      )}
    </>
  );
}

function SignalTable({
  data,
  showProject,
}: {
  data: SessionSignalsResponse;
  showProject: boolean;
}) {
  const [text, setText] = useHashParam<string>("q", "");
  const projectLabel = rootLabeller<SignalSession>(data.rows, useProjects().data);
  const q = searchable(text.trim());
  const filtered = q
    ? data.rows.filter(
        (s) =>
          searchable(`${s.title ?? ""} ${s.sessionId ?? ""} ${s.ref}`).includes(q) ||
          projectMatches(q, s, projectLabel(s)),
      )
    : data.rows;
  const sort = useSort(filtered, accessors(projectLabel), "value");
  useFilterStatus(q, `${sort.sorted.length} of ${plural(data.rows.length, "session")}`);
  const { limit, more } = useWindowed("signals", sort.sorted.length, ROWS_STEP);
  const info = SIGNAL_INFO[data.signal];
  const caveat = signalCaveat(data.signal);
  const dayNote = callDayNote(data.signal, data.scope);
  const framing = info.money ? costFramingNote(data.costBasis) : undefined;
  const showDetail = data.rows.some((s) => signalDetail(data.signal, s) !== "");
  // The cost column would only repeat the ranked value.
  const showCost = data.signal !== "cost";

  if (data.scanned === 0) {
    return (
      <EmptyNotice>
        No indexed session is in this selection. Remove a filter above to widen it.
      </EmptyNotice>
    );
  }
  return (
    <>
      <p>
        <strong>{signalSummary(data, data.costBasis)}</strong>
      </p>
      {dayNote && <p className="muted">{dayNote}</p>}
      {framing && <p className="muted">{framing}</p>}
      {caveat && <p className="muted">{caveat}</p>}
      <SearchField
        label="Filter Sessions"
        placeholder="Filter by title, id or project…"
        value={text}
        onChange={setText}
      />
      {(q || data.rows.length < data.sessions) && (
        <p className="muted">
          {q && `${plural(sort.sorted.length, "session")} match this filter. `}
          {data.rows.length < data.sessions &&
            `The list holds the top ${count(data.rows.length)} of ${count(data.sessions)} sessions; the totals above cover them all.`}
        </p>
      )}
      {sort.sorted.length === 0 ? (
        <EmptyNotice>
          {q ? "No sessions match this filter." : signalEmptyText(data.signal, data.scanned)}
        </EmptyNotice>
      ) : (
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <SortTh label="Session" col="title" sort={sort} />
                <SortTh label={info.column} col="value" sort={sort} className="num" />
                {showDetail && <th>Detail</th>}
                {showProject && <SortTh label="Project" col="project" sort={sort} />}
                {showCost && <SortTh label="Cost" col="cost" sort={sort} className="num" />}
                <SortTh label="Turns" col="turns" sort={sort} className="num" />
                <SortTh label="Last active" col="modified" sort={sort} />
              </tr>
            </thead>
            <tbody>
              {sort.sorted.slice(0, limit).map((s) => (
                <tr key={s.path}>
                  <td className="ident">
                    <SessionLink row={s} />
                  </td>
                  <td className="num">
                    <strong>{formatSignalNumber(data.signal, s.value)}</strong>
                  </td>
                  {showDetail && <td className="muted">{signalDetail(data.signal, s) || "—"}</td>}
                  {showProject && (
                    <td className="muted">
                      <PathText path={projectLabel(s)} />
                    </td>
                  )}
                  {showCost && <td className="num">{usd(s.cost)}</td>}
                  <td className="num">{count(s.turns)}</td>
                  <td className="muted">{relTime(s.mtimeMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {more}
    </>
  );
}
