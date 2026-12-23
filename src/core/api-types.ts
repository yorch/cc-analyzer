// Response shapes of the `serve` JSON API and the index listing rows behind
// them. Bun-free: the routes (`src/web/api.ts`) check their bodies against
// these with `satisfies`, and the SPA imports the same declarations, so a field
// renamed or dropped on the server fails the typecheck.

import type { CostBasis } from "./cost-framing.ts";
import type { PortfolioDiagnostic } from "./portfolio-diagnostics.ts";
import type { ReadOnlyReason } from "./read-only.ts";
import type { IndexedCost } from "./session-insights.ts";
import type { SignalReport, SignalSession } from "./session-signals.ts";
import type {
  AnalyticsRollup,
  CacheSummary,
  CacheTtlSplit,
  CompactionUsage,
  ConcurrencySummary,
  ContextTax,
  DayRow,
  ErrorWeekRow,
  HeatCell,
  IdleCacheBucket,
  ModelDayRow,
  ParseCoverageStats,
  PortfolioStats,
  ProjectCacheRow,
  ScatterSession,
  SessionCostRank,
  SidechainDayRow,
  SidechainProjectRow,
  SidechainSummary,
  WebToolsProjectRow,
  WebToolsSummary,
  WhatIfRepricing,
} from "./stats-types.ts";

export interface TokenSplit {
  ioTokens: number;
  cacheTokens: number;
}

/** `/api/stats` returns the core-built portfolio shape plus the cost-basis
 *  display preference, read fresh per request at the route level (not part of
 *  `PortfolioStats` — that stays a pure, core-only shape). */
export type StatsResponse = PortfolioStats & { costBasis: CostBasis };

export interface IndexedProject {
  projectId: string;
  projectAlias?: string | null;
  projectPath: string | null;
  /** The Claude data dir this project lives under — what tells two same-named
   *  projects from different roots apart in a list. '' = an alias group that
   *  spans several roots. */
  claudeDir: string;
  /** What to call `claudeDir` when it is an archived root, whose path is only
   *  ids: "desk: work/.claude". */
  rootName?: string | null;
  sessions: number;
  cost: number;
  ioTokens: number;
  cacheTokens: number;
  lastActivityMs: number;
  /** Own main-chain compactions across the project's sessions (schema v7). */
  compactions: number;
}

export interface IndexedSession extends TokenSplit {
  sessionId: string | null;
  path: string;
  title: string | null;
  cost: number;
  costEstimated: boolean;
  startTime: string | null;
  turns: number;
  apiCalls: number;
  toolCalls: number;
  /** When the session was last active (`LAST_ACTIVITY_MS`), not the raw file mtime. */
  mtimeMs: number;
}

/** A session row that also carries its project path, for cross-project listings. */
export interface SessionWithProject extends IndexedSession {
  projectPath: string | null;
  projectAlias?: string | null;
  /** The Claude root its project lives under. Absent for an unindexed session. */
  claudeDir?: string;
}

export interface InsightsResponse {
  summary: CacheSummary;
  projects: ProjectCacheRow[];
  ttl: CacheTtlSplit;
  idleBuckets: IdleCacheBucket[];
  /** Ranked portfolio findings from the bun-free rules engine, warnings first,
   *  each with the first few sessions behind it. Worded for `costBasis`. */
  diagnostics: PortfolioDiagnostic[];
  costBasis: CostBasis;
}

/** `/api/session-signals`: the sessions ranked by one signal. */
export interface SessionSignalsResponse extends Omit<SignalReport, "rows"> {
  rows: (SignalSession & { ref: string })[];
  costBasis: CostBasis;
}

/** `/api/sessions/resolve`: every indexed session a typed id or path can mean.
 *  One is a match to open; several are copies to choose from. */
export interface SessionResolveResponse {
  sessions: (SessionWithProject & { ref: string })[];
}
export interface TrendsResponse {
  daily: DayRow[];
  heatmap: HeatCell[];
  modelMix: ModelDayRow[];
  concurrency: ConcurrencySummary;
  errorWeekly: ErrorWeekRow[];
  sidechainDaily: SidechainDayRow[];
  scatter: ScatterSession[];
}

/** `/api/analytics` is the single-scan rollup plus the web-tool, sidechain,
 * compaction, and cost-optimization aggregates. */
export interface AnalyticsResponse extends AnalyticsRollup {
  webTools: { summary: WebToolsSummary; byProject: WebToolsProjectRow[] };
  sidechain: { summary: SidechainSummary; byProject: SidechainProjectRow[] };
  compactions: CompactionUsage;
  contextTax: ContextTax;
  whatIf: WhatIfRepricing;
  /** How much of the indexed JSONL this build of the parser understood. */
  parseCoverage: ParseCoverageStats;
}

/** `/api/live`: what an open page compares to notice that the index or the cost
 *  basis changed. Cheap enough to ask for every few seconds. */
export interface LiveResponse {
  /** Changes whenever an indexed row or the price list does. */
  revision: string;
  lastRefreshedAt: string | null;
  costBasis: CostBasis;
}

/** `/api/prefs` response shape — same for GET and the PUT echo. */
export interface PrefsResponse {
  costBasis: CostBasis;
  /** Persisted default model for "Analyze with Claude Code". */
  analysisModel: string;
  /** Set when this request may not save settings, start a Claude run or export in
   *  bulk; absent with full access. See `readOnlyText`. */
  readOnly?: ReadOnlyReason;
  /** Port `serve` listens on, for the instructions that go with `readOnly`. */
  port?: number;
}

/** Server-computed session insights riding on `/api/sessions/:id`: the
 * what-if needs the pricing table and the rank needs the index, so neither
 * can be derived client-side (unlike `sessionOutcomes`, which can). */
export interface SessionInsightsPayload {
  whatIf: WhatIfRepricing;
  /** Null when the session isn't in the index (analyzed by bare path). */
  rank: SessionCostRank | null;
  /** What lists and totals count for this session (see `indexedCostNote`). */
  indexed?: IndexedCost;
  costBasis?: CostBasis;
}

/** `/api/sessions/:id?have=<version>` while the files are still at that version:
 * only what the index or a setting can have changed, without reading them again. */
export interface SessionUnchanged {
  unchanged: true;
  ref?: string;
  projectId?: string;
  copies?: SessionWithProject[];
  insights: Pick<SessionInsightsPayload, "rank" | "costBasis"> & {
    /** `lines` is what the index read; the page knows how many there are. */
    indexed?: Omit<IndexedCost, "current"> & { lines: number };
  };
}
