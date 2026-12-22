import { projectDisplayName } from "../../src/core/project-labels.ts";
import { ApiError, ambiguousProjectCandidates, type IndexedProject } from "./api.ts";
import { PathText } from "./PathText.tsx";
import { rootText } from "./project-label.ts";
import { link } from "./router.ts";

export function LoadingNotice({ children }: { children: string }) {
  return (
    <div className="loading" role="status" aria-live="polite">
      {children}
    </div>
  );
}

/** `cause` is the rejection as caught (`AsyncState.errorCause`). Pass it on any
 *  page opened by id: a `404` then offers a way out instead of a "Try Again"
 *  that can only fail again. */
export function ErrorNotice({
  error,
  retry,
  label = "Couldn’t load this view.",
  cause,
}: {
  error: string;
  retry: () => void;
  label?: string;
  cause?: unknown;
}) {
  if (cause instanceof ApiError && cause.status === 404) {
    return (
      <div className="notice error-notice" role="alert">
        <strong>{label}</strong>
        <span>{error}</span>
        <p className="muted notice-help">
          Check the link. If this is recent work, run <code>cc-analyzer index</code> and reload. You
          can also <a href={link.dashboard()}>search from the dashboard</a> or{" "}
          <a href={link.projects()}>browse all projects</a>.
        </p>
      </div>
    );
  }
  return (
    <div className="notice error-notice" role="alert">
      <strong>{label}</strong>
      <span>{error}</span>
      <button type="button" onClick={retry}>
        Try Again
      </button>
    </div>
  );
}

export function EmptyNotice({ children }: { children: string }) {
  return (
    <p className="notice empty-notice" role="status">
      {children}
    </p>
  );
}

/**
 * Renders the server's project-id-ambiguity `409` (`projectParam` in
 * `src/web/api.ts`: a bare id/name matched more than one root-qualified
 * project) as a pick-one list instead of a bare "409" error. `projects` is
 * best-effort — when it hasn't loaded yet (or a candidate isn't in it for
 * some reason) the raw id still renders as a working link, just undecoded.
 */
export function AmbiguousProjectNotice({
  attempted,
  candidates,
  projects,
  hrefOf = link.project,
}: {
  attempted: string;
  candidates: string[];
  projects: IndexedProject[] | null;
  /** Where a pick leads: the page asked for, with this id. Default: the project. */
  hrefOf?: (projectId: string) => string;
}) {
  return (
    <div className="notice disambig-notice" role="alert">
      <strong>
        “{attempted}” matches {candidates.length} projects.
      </strong>
      <span className="muted">
        More than one Claude data directory or archived computer holds a project by that name — pick
        one:
      </span>
      <ul className="disambig-list">
        {candidates.map((candidateId) => {
          const project = projects?.find((p) => p.projectId === candidateId);
          return (
            <li key={candidateId}>
              <a href={hrefOf(candidateId)}>
                {projectDisplayName(project?.projectPath, candidateId, project?.projectAlias)}
              </a>
              {project && (
                <span className="muted">
                  {" · "}
                  <PathText path={rootText(project)} />
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * The one place a project-scoped `useAsync` error becomes UI: the ambiguous-id
 * picker when the error is `projectParam`'s 409 candidate list, otherwise a
 * generic `ErrorNotice`+retry. Shared by every view that resolves an `:id`
 * through a route behind `projectParam` (`src/web/api.ts`) — a behavior tweak
 * here (e.g. a "go to Dashboard" link) now lands once, not once per page.
 */
export function ProjectFetchErrorNotice({
  attempted,
  error,
  errorCause,
  retry,
  projects,
  label,
  hrefOf,
}: {
  attempted: string;
  error: string;
  errorCause: unknown;
  retry: () => void;
  projects: IndexedProject[] | null;
  label: string;
  hrefOf?: (projectId: string) => string;
}) {
  const candidates = ambiguousProjectCandidates(errorCause);
  if (candidates) {
    return (
      <AmbiguousProjectNotice
        attempted={attempted}
        candidates={candidates}
        projects={projects}
        hrefOf={hrefOf}
      />
    );
  }
  return <ErrorNotice error={error} retry={retry} label={label} cause={errorCause} />;
}
