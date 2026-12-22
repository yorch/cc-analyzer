import type { MouseEvent } from "react";
import {
  type EvidenceTarget,
  formatSignalValue,
  SECTION_LABEL,
  type SessionsEvidence,
  SIGNAL_INFO,
  scopeLabel,
} from "../../src/core/session-signals.ts";
import { evidenceHref } from "./evidence-link.ts";
import { plural } from "./format.ts";
import { SessionLink } from "./SessionLink.tsx";
import { showSection } from "./useSectionFocus.ts";

/** A link to a section of a page. Clicking one whose hash is already in the
 *  address bar changes nothing there, so the jump is made by hand. */
function SectionLink({ target }: { target: EvidenceTarget & { kind: "section" } }) {
  const href = evidenceHref(target);
  const onClick = (event: MouseEvent) => {
    if (window.location.hash !== href) return;
    event.preventDefault();
    showSection(target.section);
  };
  return (
    <a href={href} onClick={onClick}>
      {SECTION_LABEL[target.section]}
    </a>
  );
}

function sessionsLinkText(target: SessionsEvidence): string {
  const scope = scopeLabel(target);
  const by = `by ${SIGNAL_INFO[target.signal].name.toLowerCase()}${scope ? ` (${scope})` : ""}`;
  if (target.sessions === undefined) return `sessions ${by}`;
  return `${target.sessions > 1 ? "all " : ""}${plural(target.sessions, "session")} ${by}`;
}

/** What a finding rests on: its first few sessions, then the full lists and
 *  sections that show its numbers. */
export function EvidenceLinks({ targets }: { targets: EvidenceTarget[] | undefined }) {
  if (!targets || targets.length === 0) return null;
  const listed = targets.find(
    (t): t is SessionsEvidence => t.kind === "sessions" && (t.top?.length ?? 0) > 0,
  );
  return (
    <div className="evidence">
      {listed?.top && (
        <ol>
          {listed.top.map((s) => (
            <li key={s.path}>
              <SessionLink row={s} />{" "}
              <span className="muted">{formatSignalValue(listed.signal, s)}</span>
            </li>
          ))}
        </ol>
      )}
      <p>
        <strong>See:</strong>{" "}
        {targets.map((t, i) => (
          <span key={evidenceHref(t)}>
            {i > 0 && " · "}
            {t.kind === "section" ? (
              <SectionLink target={t} />
            ) : (
              <a href={evidenceHref(t)}>{sessionsLinkText(t)}</a>
            )}
          </span>
        ))}
      </p>
    </div>
  );
}
