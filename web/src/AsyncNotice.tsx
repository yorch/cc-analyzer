import { useEffect } from "react";
import { projectDisplayName } from "../../src/core/project-labels.ts";
import { announce } from "./announce.tsx";
import { ApiError, ambiguousProjectCandidates, type IndexedProject } from "./api.ts";
import { CodeText } from "./CodeText.tsx";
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
 *  that can only fail again. `page` marks an error shown in place of the whole
 *  page, whose label is then the page's heading. */
export function ErrorNotice({
  error,
  retry,
  label = "Couldn’t load this view.",
  cause,
  page = false,
}: {
  error: string;
  retry: () => void;
  label?: string;
  cause?: unknown;
  page?: boolean;
}) {
  const Label = page ? "h1" : "strong";
  if (cause instanceof ApiError && cause.status === 404) {
    return (
      <div className="notice error-notice" role="alert">
        <Label>{label}</Label>
        <span>
          <CodeText text={error} />
        </span>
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
      <Label>{label}</Label>
      <span>
        <CodeText text={error} />
      </span>
      <button type="button" onClick={retry}>
        Try Again
      </button>
    </div>
  );
}

/** What a page shows was deleted while it was open. The answer to its last
 *  refresh (`AsyncState.staleCause`), or undefined for any other failure. */
export function goneFrom(cause: unknown): "index" | "disk" | undefined {
  if (!(cause instanceof ApiError) || cause.status !== 404) return undefined;
  return (cause.body as { fileMissing?: unknown } | undefined)?.fileMissing ? "disk" : "index";
}

const GONE = {
  session: "This session is no longer in the index.",
  project: "This project has no sessions in the index any more.",
} as const;

/** Above a page that is still on screen but can no longer be loaded. `cause` is its
 *  `AsyncState.staleCause`; for any other failure nothing shows. */
export function GoneNotice({ what, cause }: { what: keyof typeof GONE; cause: unknown }) {
  const from = goneFrom(cause);
  const headline =
    from === "disk" ? "The transcript of this session is no longer on disk." : from && GONE[what];
  useEffect(() => {
    if (headline) announce(headline);
  }, [headline]);
  if (!headline) return null;
  return (
    <div className="notice empty-notice" role="note">
      <strong>{headline}</strong> You still see it as it was before. After a reload it is gone, and
      it can no longer be exported.
    </div>
  );
}

/** Not a live region: a filter that leaves nothing says so through the page's own
 *  one (`useFilterStatus`), and an empty page is read like any other content. */
export function EmptyNotice({ children }: { children: string }) {
  return <p className="notice empty-notice">{children}</p>;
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
  page = false,
}: {
  attempted: string;
  candidates: string[];
  projects: IndexedProject[] | null;
  /** Where a pick leads: the page asked for, with this id. Default: the project. */
  hrefOf?: (projectId: string) => string;
  page?: boolean;
}) {
  const Label = page ? "h1" : "strong";
  return (
    <div className="notice disambig-notice" role="alert">
      <Label>
        “{attempted}” matches {candidates.length} projects.
      </Label>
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
  page,
}: {
  attempted: string;
  error: string;
  errorCause: unknown;
  retry: () => void;
  projects: IndexedProject[] | null;
  label: string;
  hrefOf?: (projectId: string) => string;
  page?: boolean;
}) {
  const candidates = ambiguousProjectCandidates(errorCause);
  if (candidates) {
    return (
      <AmbiguousProjectNotice
        attempted={attempted}
        candidates={candidates}
        projects={projects}
        hrefOf={hrefOf}
        page={page}
      />
    );
  }
  return <ErrorNotice error={error} retry={retry} label={label} cause={errorCause} page={page} />;
}
