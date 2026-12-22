// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.
//
// Where the evidence behind a number lives in the app: a list of sessions ranked
// by a signal, or a named section of a page. Every "show me" link is built here.

import type {
  EvidenceSection,
  EvidenceTarget,
  SessionSignal,
  SignalScope,
} from "../../src/core/session-signals.ts";

/** Hash-query param of the sessions page per scope field. */
export const SCOPE_PARAMS = {
  projectId: "project",
  tool: "tool",
  version: "version",
  idle: "idle",
  from: "from",
  to: "to",
} as const satisfies Record<keyof SignalScope, string>;

const query = (signalParam: string, signal: SessionSignal, scope: SignalScope): string => {
  const params = new URLSearchParams({ [signalParam]: signal });
  for (const [field, param] of Object.entries(SCOPE_PARAMS)) {
    const value = scope[field as keyof SignalScope];
    if (value) params.set(param, value);
  }
  return params.toString();
};

/** The sessions page, ranked by `signal`. */
export const signalHref = (signal: SessionSignal, scope: SignalScope = {}): string =>
  `#/sessions?${query("by", signal, scope)}`;

/** The same list from the API. */
export const signalUrl = (signal: SessionSignal, scope: SignalScope = {}): string =>
  `/api/session-signals?${query("signal", signal, scope)}`;

/** The page that shows a section, and the anchor on it when it is not the top. */
const SECTION_HREF: Record<EvidenceSection, string> = {
  "what-if": "#/insights?at=what-if",
  "idle-cache": "#/insights?at=idle-cache",
  "tool-error-trend": "#/trends?at=tool-error-trend",
  setup: "#/tools?view=setup",
  "parse-coverage": "#/tools?view=environment&at=parse-coverage",
  subagents: "#/tools?view=agents",
};

export const evidenceHref = (target: EvidenceTarget): string =>
  target.kind === "section"
    ? SECTION_HREF[target.section]
    : signalHref(target.signal, {
        projectId: target.projectId,
        tool: target.tool,
        version: target.version,
        idle: target.idle,
        from: target.from,
        to: target.to,
      });

/** DOM id of a section a link can land on. */
export const sectionId = (section: EvidenceSection): string => `section-${section}`;
