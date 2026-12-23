// Typed client for the cc-analyzer JSON API. Row, summary, and session shapes
// come straight from core via bun-free type-only imports (erased at build
// time), so server and client cannot drift. The response envelopes and listing
// shapes live in core's `api-types.ts`, which the server routes check against.

import type { SessionAnalysis } from "../../src/core/analyze.ts";
import type {
  AnalyticsResponse,
  IndexedProject,
  IndexedSession as IndexedSessionRow,
  InsightsResponse,
  LiveResponse,
  PrefsResponse,
  SessionInsightsPayload,
  SessionResolveResponse,
  SessionSignalsResponse,
  SessionUnchanged,
  SessionWithProject as SessionWithProjectRow,
  StatsResponse,
  TrendsResponse,
} from "../../src/core/api-types.ts";
import type { CostBasis } from "../../src/core/cost-framing.ts";
import type { WeeklyDigest } from "../../src/core/digest.ts";
import type { IndexStatus } from "../../src/core/index-status-types.ts";
import type { SessionSignal, SignalScope } from "../../src/core/session-signals.ts";
import type { SetupAudit } from "../../src/core/setup-audit.ts";
import type {
  CacheSummary,
  HotFileRow,
  ProjectTrends,
  SessionCacheRow,
} from "../../src/core/stats-types.ts";
import { stripBidi } from "../../src/core/terminal-text.ts";
import type { TranscriptItem } from "../../src/core/transcript.ts";
import { ApiError, reachable } from "./api-error.ts";
import { signalUrl } from "./evidence-link.ts";
import { downloadName } from "./export-options.ts";

export type {
  ApiCall,
  Compaction,
  SessionAnalysis,
  SessionTotals,
  SidechainBurst,
  Turn,
} from "../../src/core/analyze.ts";
export type {
  AnalyticsResponse,
  IndexedProject,
  InsightsResponse,
  LiveResponse,
  PrefsResponse,
  SessionInsightsPayload,
  SessionResolveResponse,
  SessionSignalsResponse,
  StatsResponse,
  TokenSplit,
  TrendsResponse,
} from "../../src/core/api-types.ts";
// Runtime chart and diagnostic builders are bun-free core code, so the SPA
// computes the same numbers and recommendations as the CLI and TUI.
export * from "../../src/core/chart-series.ts";
// Cost-basis framing — bun-free, so the SPA renders the exact same wording as
// the CLI/TUI for the one preference that can turn "cost" into "spend" or vice
// versa.
export * from "../../src/core/cost-framing.ts";
// Weekly-digest shapes, period math, and the markdown builder — bun-free, so
// the SPA's "copy as markdown" button produces byte-identical output to
// `cc-analyzer report --md` with no extra endpoint.
export * from "../../src/core/digest.ts";
// The shared number formatters behind the digest's markdown — so a number in
// the web digest card reads exactly as it does in the copied markdown and in
// `cc-analyzer report`. (The SPA's own `format.ts` keeps the locale-aware
// `Intl` helpers for everything else.)
export * from "../../src/core/format-shared.ts";
// Portfolio-diagnostic shapes, codes, and thresholds — bun-free, so the SPA
// renders the same rule vocabulary the server computes findings with.
export * from "../../src/core/portfolio-diagnostics.ts";
export type { CostBreakdown, TokenCounts } from "../../src/core/pricing.ts";
export { ownValue } from "../../src/core/records.ts";
export { matchesQuery } from "../../src/core/search-words.ts";
export * from "../../src/core/session-diagnostics.ts";
// Session-scoped cost insights: the outcome ratios are bun-free and computed
// client-side off the session payload; the what-if shapes ride on the same
// module so a session's repricing renders with the portfolio's vocabulary.
export {
  cacheWasteText,
  indexedCostNote,
  OUTCOME_CAVEAT,
  type OutcomeRow,
  outcomeRows,
  parseCoverageNote,
  retriesText,
  type SessionOutcomes,
  sessionOutcomes,
  whatIfNotes,
} from "../../src/core/session-insights.ts";
// The signals a session list ranks by, and their wording: shared with the CLI and
// TUI so a value reads the same wherever it is shown.
export * from "../../src/core/session-signals.ts";
// Setup-audit shapes, thresholds, and the mandatory caveat string — bun-free,
// so the SPA renders the same audit vocabulary as the CLI.
export * from "../../src/core/setup-audit.ts";
export * from "../../src/core/stats-types.ts";
export type { StepKind, TurnStep } from "../../src/core/steps.ts";
export type { TranscriptItem } from "../../src/core/transcript.ts";
export { ApiError, errorText } from "./api-error.ts";

/** Listing rows as the API sends them: each carries its link-safe `ref`. */
export type IndexedSession = IndexedSessionRow & { ref?: string };
export type SessionWithProject = SessionWithProjectRow & { ref?: string };

/** Back-compat alias: the insights views call the cache summary a "row". */
export type CacheSummaryRow = CacheSummary;

/** One page of search hits plus how many sessions matched in all. `total` is
 *  undefined when the server doesn't say and the page came back full. */
export interface SessionSearchResult {
  rows: SessionWithProject[];
  total: number | undefined;
}

/** One streamed event from `POST /api/sessions/:id/analyze`. Mirrors
 *  `AnalysisEvent` in `src/core/claude-handoff.ts` (a bun-side module the SPA
 *  can't import), kept in sync by hand — the shape is small and stable. */
export type AnalysisEvent =
  | { type: "text"; delta: string }
  | { type: "result"; text: string; costUsd?: number; model: string }
  | { type: "error"; message: string; costUsd?: number };

/** The session payload: the full analysis plus the insights sibling.
 * `insights` stays optional so a cached/older server response still renders. */
export type SessionResponse = SessionAnalysis & {
  /** The session's project, by globally unique id. `projectPath` alone is
   *  ambiguous when two Claude roots hold a project for the same directory. */
  projectId?: string;
  /** The session's own transcript file is gone and only its subagents' are
   *  left, which is why it has a cost but no turns. */
  parentMissing?: boolean;
  insights?: SessionInsightsPayload;
  /** Changes when the session's files or the prices do; see `api.session`. */
  version?: string;
  /** Other sessions the requested id could mean; absent when it names one. */
  copies?: SessionWithProject[];
};

export interface TranscriptData {
  items: TranscriptItem[];
  /** Changes when the session's files do; prices do not matter to it. */
  version?: string;
}

/** What a refresh found, put into the payload on screen: the files are the same,
 *  so everything derived from them is too. */
export const mergeUnchanged = (
  previous: SessionResponse,
  { unchanged: _, insights, ...rest }: SessionUnchanged,
): SessionResponse => {
  const { indexed, ...fresh } = insights;
  const { copies: _copies, insights: before, ...analysis } = previous;
  return {
    ...analysis,
    ...rest,
    ...(before
      ? {
          insights: {
            whatIf: before.whatIf,
            ...fresh,
            ...(indexed
              ? {
                  indexed: {
                    cost: indexed.cost,
                    apiCalls: indexed.apiCalls,
                    current: indexed.lines === previous.parseCoverage?.lines,
                  },
                }
              : {}),
          },
        }
      : {}),
  };
};

const haveQuery = (version: string | undefined): string =>
  version === undefined ? "" : `?have=${encodeURIComponent(version)}`;

/** A download with the name the server gave it. */
async function downloadOf(res: Response): Promise<{ blob: Blob; name: string }> {
  return { blob: await res.blob(), name: downloadName(res.headers.get("content-disposition")) };
}

async function errorBody(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/** `fetch`, with an unreachable server said in words. */
const request = (url: string, init?: RequestInit): Promise<Response> => reachable(fetch(url, init));

async function get<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await request(url, { signal });
  if (!res.ok) throw new ApiError(res.status, url, await errorBody(res));
  return readJson<T>(res);
}

/** The body without characters that reverse the text around them: a title or a
 *  tool name must not be able to rewrite the words this app puts beside it. */
async function readJson<T>(res: Response): Promise<T> {
  return JSON.parse(stripBidi(await res.text())) as T;
}

async function putJson<T>(url: string, body: unknown): Promise<T> {
  const res = await request(url, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new ApiError(res.status, url, await errorBody(res));
  return (await res.json()) as T;
}

/** POST the analyze request and dispatch each NDJSON line as an AnalysisEvent. */
async function streamAnalyze(
  id: string,
  model: string,
  onEvent: (event: AnalysisEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const url = `/api/sessions/${encodeURIComponent(id)}/analyze`;
  const res = await request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model }),
    signal,
  });
  if (!res.ok || !res.body) throw new ApiError(res.status, url, await errorBody(res));
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const flush = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: AnalysisEvent;
    try {
      event = JSON.parse(stripBidi(trimmed)) as AnalysisEvent;
    } catch {
      return; // ignore malformed NDJSON line (heartbeat / partial)
    }
    onEvent(event);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      flush(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
    }
  }
  flush(buf);
}

/** The shape `projectParam` (`src/web/api.ts`) sends on a `409`: a bare
 *  project id/name matched more than one root-qualified project. */
export interface AmbiguousProjectError {
  error: string;
  candidates: string[];
}

/** Narrow an error caught from a project-scoped call (`sessions`,
 *  `projectFiles`, `projectTrends`, `insightsSessions`) to its candidate id
 *  list, or `null` when it isn't that specific ambiguity. */
export function ambiguousProjectCandidates(err: unknown): string[] | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const body = err.body as Partial<AmbiguousProjectError> | undefined;
  return Array.isArray(body?.candidates) ? body.candidates : null;
}

/** Rows the dashboard search asks for; past it, the page says so. */
const SEARCH_LIMIT = 100;

export const api = {
  live: () => get<LiveResponse>("/api/live"),
  indexStatus: (signal?: AbortSignal) => get<IndexStatus>("/api/index-status", signal),
  stats: (signal?: AbortSignal) => get<StatsResponse>("/api/stats", signal),
  prefs: (signal?: AbortSignal) => get<PrefsResponse>("/api/prefs", signal),
  // The one write call in the client: persists the cost-basis display
  // preference (see the write-endpoint note in src/web/api.ts). Never touches
  // Claude session data — only cc-analyzer's own prefs.json.
  setCostBasis: (costBasis: CostBasis) => putJson<PrefsResponse>("/api/prefs", { costBasis }),
  // Persists the default model for "Analyze with Claude Code" — like
  // setCostBasis, only touches cc-analyzer's own prefs.json.
  setAnalysisModel: (analysisModel: string) =>
    putJson<PrefsResponse>("/api/prefs", { analysisModel }),
  // Spawns a local `claude` headless (server-side) and streams its retrospective
  // back as NDJSON. `onEvent` fires per event; the promise resolves when the run
  // ends. Opt-in and billable — the caller gates it behind a button.
  analyze: (
    id: string,
    model: string,
    onEvent: (event: AnalysisEvent) => void,
    signal?: AbortSignal,
  ) => streamAnalyze(id, model, onEvent, signal),
  projects: (signal?: AbortSignal) => get<IndexedProject[]>("/api/projects", signal),
  sessions: (projectId: string, signal?: AbortSignal) =>
    get<IndexedSession[]>(`/api/projects/${encodeURIComponent(projectId)}/sessions`, signal),
  projectFiles: (projectId: string, signal?: AbortSignal) =>
    get<HotFileRow[]>(`/api/projects/${encodeURIComponent(projectId)}/files`, signal),
  projectTrends: (projectId: string, signal?: AbortSignal) =>
    get<ProjectTrends>(`/api/projects/${encodeURIComponent(projectId)}/trends`, signal),
  /** `previous`: this session as the page holds it. While its files are the same
   *  the server does not read them again. */
  session: async (
    id: string,
    signal?: AbortSignal,
    previous?: SessionResponse | null,
  ): Promise<SessionResponse> => {
    const answer = await get<SessionResponse | SessionUnchanged>(
      `/api/sessions/${encodeURIComponent(id)}${haveQuery(previous?.version)}`,
      signal,
    );
    return previous && "unchanged" in answer
      ? mergeUnchanged(previous, answer)
      : (answer as SessionResponse);
  },
  transcript: async (
    id: string,
    signal?: AbortSignal,
    previous?: TranscriptData | null,
  ): Promise<TranscriptData> => {
    const url = `/api/sessions/${encodeURIComponent(id)}/transcript${haveQuery(previous?.version)}`;
    const res = await request(url, { signal });
    if (!res.ok) throw new ApiError(res.status, url, await errorBody(res));
    if (previous && res.status === 204) return previous;
    const version = res.headers.get("x-session-version") ?? undefined;
    return { items: await readJson<TranscriptItem[]>(res), version };
  },
  searchSessions: async (q: string): Promise<SessionSearchResult> => {
    const url = `/api/sessions/search?q=${encodeURIComponent(q)}&limit=${SEARCH_LIMIT}`;
    const res = await request(url);
    if (!res.ok) throw new ApiError(res.status, url, await errorBody(res));
    const rows = await readJson<SessionWithProject[]>(res);
    const header = res.headers.get("x-total-count");
    const total = header === null ? undefined : Number(header);
    if (total !== undefined && Number.isInteger(total)) return { rows, total };
    return { rows, total: rows.length < SEARCH_LIMIT ? rows.length : undefined };
  },
  /** What a typed id or pasted path means: one session, several copies, or none. */
  resolveSession: (input: string, signal?: AbortSignal) =>
    get<SessionResolveResponse>(`/api/sessions/resolve?ref=${encodeURIComponent(input)}`, signal),
  sessionSignals: (by: SessionSignal, scope: SignalScope, signal?: AbortSignal) =>
    get<SessionSignalsResponse>(signalUrl(by, scope), signal),
  insights: (signal?: AbortSignal) => get<InsightsResponse>("/api/insights", signal),
  insightsSessions: (projectId: string, signal?: AbortSignal) =>
    get<SessionCacheRow[]>(`/api/insights/${encodeURIComponent(projectId)}/sessions`, signal),
  trends: (signal?: AbortSignal) => get<TrendsResponse>("/api/trends", signal),
  analytics: (signal?: AbortSignal) => get<AnalyticsResponse>("/api/analytics", signal),
  audit: (signal?: AbortSignal) => get<SetupAudit>("/api/audit", signal),
  /** Download a shareable per-session export. Mirrors the CLI `analyze --md|--html|--json --out`. */
  sessionReport: (
    id: string,
    opts: { format?: "md" | "html" | "json"; redact?: boolean; transcript?: boolean } = {},
  ) => {
    const params = new URLSearchParams();
    if (opts.format) params.set("format", opts.format);
    if (opts.redact) params.set("redact", "1");
    if (opts.transcript) params.set("transcript", "1");
    const q = params.toString();
    const url = `/api/sessions/${encodeURIComponent(id)}/report${q ? `?${q}` : ""}`;
    return {
      url,
      fetch: () =>
        request(url).then(async (r) => {
          if (!r.ok) throw new ApiError(r.status, url, await errorBody(r));
          return downloadOf(r);
        }),
    };
  },
  /** Fetch the markdown export as text (for Copy button). */
  sessionReportText: (id: string, opts: { redact?: boolean; transcript?: boolean } = {}) => {
    const params = new URLSearchParams({ format: "md" });
    if (opts.redact) params.set("redact", "1");
    if (opts.transcript) params.set("transcript", "1");
    const url = `/api/sessions/${encodeURIComponent(id)}/report?${params.toString()}`;
    return request(url).then(async (r) => {
      if (!r.ok) throw new ApiError(r.status, url, await errorBody(r));
      return r.text();
    });
  },
  /** Bulk export: portfolio / project / session × json / csv / md / html (mixable), with redact/split privacy.
   *  Mirrors the CLI `export` — always streams a zip.
   */
  bulkExport: (
    opts: {
      format?: string;
      project?: string;
      session?: string;
      redact?: boolean;
      split?: boolean;
      transcript?: boolean;
    } = {},
  ) => {
    const params = new URLSearchParams();
    if (opts.format) params.set("format", opts.format);
    if (opts.project) params.set("project", opts.project);
    if (opts.session) params.set("session", opts.session);
    if (opts.redact) params.set("redact", "1");
    if (opts.split) params.set("split", "1");
    if (opts.transcript) params.set("transcript", "1");
    const q = params.toString();
    const url = `/api/export${q ? `?${q}` : ""}`;
    return {
      url,
      fetch: () =>
        request(url).then(async (r) => {
          if (!r.ok) throw new ApiError(r.status, url, await errorBody(r));
          return downloadOf(r);
        }),
    };
  },
  /** One week's digest. `insights: false` asks the server to skip the
   * current-state insight snapshot — the dashboard card renders none of it, and
   * assembling those signals is the expensive half of the response.
   * `redact: true` asks for the shareable form, findings included. */
  report: (
    week?: string,
    opts: { insights?: boolean; redact?: boolean } = {},
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (week) params.set("week", week);
    if (opts.insights === false) params.set("insights", "0");
    if (opts.redact) params.set("redact", "1");
    const query = params.toString();
    return get<WeeklyDigest>(query ? `/api/report?${query}` : "/api/report", signal);
  },
};
