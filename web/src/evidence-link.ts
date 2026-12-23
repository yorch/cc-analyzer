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
import { callDayLabel } from "../../src/core/session-signals.ts";
import type { DayRange } from "../../src/core/stats-types.ts";

/** Hash-query param of the sessions page per scope field. */
export const SCOPE_PARAMS = {
  projectId: "project",
  tool: "tool",
  version: "version",
  idle: "idle",
  from: "from",
  to: "to",
  activeFrom: "active-from",
  activeTo: "active-to",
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

/** The sessions with API calls in a range of days, by what they cost in it: the
 *  list behind a day, week or month of spend. */
export const callDaysHref = (range: DayRange, projectId?: string): string =>
  signalHref("cost", { projectId, activeFrom: range.start, activeTo: range.end });

/** The same list from the API. */
export const signalUrl = (signal: SessionSignal, scope: SignalScope = {}): string =>
  `/api/session-signals?${query("signal", signal, scope)}`;

/**
 * What a list is narrowed to, one removable filter each. Pass the scope the server
 * applied; after a refused request, the one the address asks for, so the filter
 * that was refused can be taken off on the page.
 */
export function scopeFilters(
  scope: SignalScope | undefined,
  projectName: string,
): [field: keyof SignalScope, label: string][] {
  const filters: [keyof SignalScope, string][] = [];
  if (scope?.projectId) filters.push(["projectId", projectName]);
  if (scope?.tool) filters.push(["tool", scope.tool]);
  if (scope?.version) filters.push(["version", `Claude Code ${scope.version}`]);
  if (scope?.idle) filters.push(["idle", scope.idle]);
  if (scope?.from) filters.push(["from", `started ${scope.from} or later`]);
  if (scope?.to) filters.push(["to", `started ${scope.to} or earlier`]);
  // One filter for the range: half of it is not what the reader picked.
  if (scope?.activeFrom || scope?.activeTo) {
    filters.push([scope.activeFrom ? "activeFrom" : "activeTo", callDayLabel(scope)]);
  }
  return filters;
}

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
        activeFrom: target.activeFrom,
        activeTo: target.activeTo,
      });

/** DOM id of a section a link can land on. */
export const sectionId = (section: EvidenceSection): string => `section-${section}`;
