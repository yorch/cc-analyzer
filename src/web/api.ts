import type { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import type { Context } from "hono";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import { analyzeSession } from "../core/analyze.ts";
import type {
  AnalyticsResponse,
  IndexedProject,
  InsightsResponse,
  LiveResponse,
  PrefsResponse,
  SessionInsightsPayload,
  SessionResolveResponse,
  SessionSignalsResponse,
  SessionUnchanged,
  StatsResponse,
  TrendsResponse,
} from "../core/api-types.ts";
import {
  CLAUDE_NOT_FOUND_MESSAGE,
  isValidModel,
  resolveClaudeBinary,
  runClaudeAnalysis,
  type Spawner,
} from "../core/claude-handoff.ts";
import type { CostBasis } from "../core/cost-framing.ts";
import { indexErrorMessage } from "../core/db.ts";
import {
  futureWeekError,
  isDayString,
  lastCompleteWeek,
  weekPeriod,
  withoutRenderAids,
} from "../core/digest.ts";
import { buildRedactedDigest, buildWeeklyDigest } from "../core/digest-signals.ts";
import { sessionSourceAt, sessionTree } from "../core/discover.ts";
import { exportBundle, exportName, parseFormats, zipExport } from "../core/export.ts";
import { inspectIndexStatus, lastIndexScanAt } from "../core/index-status.ts";
import type { IndexStatus } from "../core/index-status-types.ts";
import { parseSessionTree } from "../core/parser.ts";
import { buildPortfolioDiagnostics } from "../core/portfolio-diagnostics.ts";
import { assemblePortfolioSignals } from "../core/portfolio-signals.ts";
import { getAnalysisModel, getCostBasis, setAnalysisModel, setCostBasis } from "../core/prefs.ts";
import type { PricingTable } from "../core/pricing.ts";
import {
  countSearchSessions,
  indexedSessionById,
  indexedTotals,
  indexRevision,
  listIndexedProjects,
  listIndexedSessions,
  resolveIndexedProject,
  type SessionRefRow,
  type SessionWithProject,
  searchSessions,
  sessionBasename,
  sessionMatches,
  sessionRefs,
  sessionRowById,
} from "../core/queries.ts";
import { type ReadOnlyReason, readOnlyText } from "../core/read-only.ts";
import {
  type SessionExportFormat,
  sessionExporter,
  sessionExportFilename,
} from "../core/session-export.ts";
import { sessionWhatIf } from "../core/session-insights.ts";
import { sessionsBySignal, withTopSessions } from "../core/session-signal-query.ts";
import { isSessionSignal } from "../core/session-signals.ts";
import {
  activityHeatmap,
  analyticsRollup,
  buildPortfolioStats,
  cacheWasteByProject,
  cacheWasteBySession,
  compactionUsage,
  concurrency,
  contextTax,
  errorRateByWeek,
  hotFiles,
  localDayOfMs,
  MAX_PROJECT_ROWS,
  modelMixByDay,
  parseCoverage,
  projectTrends,
  sessionCostRank,
  sessionScatter,
  sidechainByDay,
  sidechainByProject,
  sidechainSummary,
  spendByDay,
  webToolUsage,
  whatIfRepricing,
} from "../core/stats.ts";
import { buildTranscript } from "../core/transcript.ts";
import { isRemoteRequest } from "./loopback.ts";

// The dashboard/insights lists are filtered client-side, so the server must
// return more than a top-N slice (else low-spend projects vanish from the
// filter). Shared with the TUI's full-width joins via stats-types.

// How many weeks of digest stay memoized at once. Generous for the one thing a
// human does (page back through recent weeks) while bounding the one memo
// keyspace a client can enumerate.
const MAX_REPORT_SLOTS = 16;

// How many per-session cost ranks stay memoized. The keyspace is bounded by
// sessions that actually resolve in the index (unknown ids 404 first), but a
// crawl over a big portfolio could still bloat the Map — cap it by recency.
const MAX_RANK_SLOTS = 256;

/** Injectable seams for the analyze-with-Claude route, so tests can stand in a
 *  fake binary and subprocess without a real `claude` install. Defaults resolve
 *  the real binary and spawner. */
export interface ApiDeps {
  resolveClaudeBinary?: () => string | undefined;
  spawn?: Spawner;
  /** Newline-heartbeat interval (ms) for the analyze stream, keeping the
   *  connection alive through Claude Code's silent think gaps. Injectable so
   *  tests can drive it fast; defaults to 5s. */
  heartbeatMs?: number;
  /** Whether the write-like routes (prefs write, analyze) and bulk export are
   *  served. `runServe` passes false when bound to a non-loopback host, so a
   *  deliberately network-exposed server stays read-only. Default: true. */
  allowWrites?: boolean;
  /** `serve --read-only`: refuse the same routes whatever the request looks like. */
  readOnly?: boolean;
  /** Asked before every request: a price list that replaced the one in use, or
   *  undefined. See `watchCachedPricing`. */
  newPricing?: () => Promise<PricingTable | undefined>;
}

const REPORT_CONTENT_TYPE: Record<SessionExportFormat, string> = {
  md: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
  json: "application/json; charset=utf-8",
};

/** Build the JSON API (routes under `/api`). Pure over its db + pricing inputs. */
export function createApi(db: Database, prices: PricingTable, deps: ApiDeps = {}): Hono {
  let pricing = prices;
  const revisionOf = (table: PricingTable) => Bun.hash(JSON.stringify(table)).toString(36);
  let pricingRevision = revisionOf(pricing);
  const resolveClaude = deps.resolveClaudeBinary ?? resolveClaudeBinary;
  const heartbeatMs = deps.heartbeatMs ?? 5000;
  const allowWrites = deps.allowWrites ?? true;
  const api = new Hono();

  api.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
  });

  // Browsers say where a request came from. Another site cannot read these
  // responses, but it could still make the server do the work (a bulk export, a
  // full session parse), so refuse it. The header is absent outside browsers.
  api.use("/api/*", async (c, next) => {
    const site = c.req.header("sec-fetch-site");
    if (site === "cross-site" || site === "same-site") {
      return c.json({ error: "cross-site request refused" }, 403);
    }
    return next();
  });

  // `index` and `pricing update` may bring new prices while this server runs. Its
  // pages price sessions themselves, so they must not stay on the old ones.
  api.use("/api/*", async (_c, next) => {
    const table = await deps.newPricing?.();
    if (table) {
      pricing = table;
      pricingRevision = revisionOf(table);
    }
    return next();
  });

  // The SPA shows `error` as is; without this a thrown error is plain text.
  api.onError((err, c) =>
    c.json({ error: indexErrorMessage(err, db.filename) || "internal error" }, 500),
  );

  /** Why this request gets no writes, Claude runs or bulk export, if it doesn't. */
  const readOnlyReason = (c: Context): ReadOnlyReason | undefined => {
    if (deps.readOnly) return "flag";
    if (!allowWrites) return "bind";
    return isRemoteRequest(c.req.raw.headers) ? "network" : undefined;
  };
  /** `Bun.serve` hands its server to the app as the Hono env. The address the
   *  browser used can name a proxy's port instead. */
  const listeningPort = (c: Context): number | undefined =>
    (c.env as { port?: number } | undefined)?.port;
  const refuseReadOnly = (c: Context): Response | undefined => {
    const reason = readOnlyReason(c);
    return (
      reason && c.json({ error: readOnlyText(reason, listeningPort(c)), readOnly: reason }, 403)
    );
  };

  /** Gate for routes with side effects: refuse on a network-exposed server, and
   *  (for state-changing requests) require a JSON content type and a
   *  same-origin Origin when one is sent — a cross-site form post can do
   *  neither. Requests with no Origin (curl, scripts) are allowed. */
  const guardWrite = (c: Context): Response | undefined => {
    const refused = refuseReadOnly(c);
    if (refused) return refused;
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return c.json({ error: "Content-Type must be application/json" }, 415);
    }
    const origin = c.req.header("origin");
    if (origin !== undefined) {
      let originHost: string | undefined;
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = undefined;
      }
      if (originHost === undefined || originHost !== c.req.header("host")) {
        return c.json({ error: "cross-origin request refused" }, 403);
      }
    }
    return undefined;
  };

  // Every open tab asks for this again and again, and it stats every transcript:
  // requests that arrive during a scan share it.
  let scanning: Promise<IndexStatus> | undefined;
  api.get("/api/index-status", async (c) => {
    scanning ??= inspectIndexStatus(db).finally(() => {
      scanning = undefined;
    });
    return c.json(await scanning);
  });

  // The index only changes when `cc-analyzer index` runs, so the aggregate
  // endpoints memoize their serialized payload against a cheap fingerprint of
  // the sessions table (row count + newest indexed_at). A reindex — even from
  // another process — changes the fingerprint and invalidates on next request.
  // So do new prices, which what-if repricing and the session page read.
  const fingerprint = (): string => `${indexRevision(db)}:${pricingRevision}`;
  // What an open page polls: no scan, just whether anything it shows has moved.
  api.get("/api/live", (c) => {
    const scanned = lastIndexScanAt(db);
    return c.json({
      revision: fingerprint(),
      lastRefreshedAt: scanned === null ? null : new Date(scanned).toISOString(),
      costBasis: getCostBasis(),
    } satisfies LiveResponse);
  });
  // Single-flight guard for bulk export to avoid /tmp OOM via parallel exports.
  let isExporting = false;
  /**
   * One memo table for every cached thing here — built values and serialized
   * payloads alike. A slot holds one value at a time and rebuilds when its
   * `key` changes; the slot is re-inserted on every read so Map iteration order
   * is true recency, which is what `capSlots` evicts by (`Map.set` on an
   * existing key does NOT reorder, so without the delete the *first requested*
   * slot would be dropped first — the opposite of the intent).
   */
  const cache = new Map<string, { key: string; value: unknown }>();
  const memo = <T>(name: string, key: string, build: () => T): T => {
    const hit = cache.get(name);
    const value = hit?.key === key ? (hit.value as T) : build();
    cache.delete(name);
    cache.set(name, { key, value });
    return value;
  };
  /** Memoize a route's *serialized* payload — the common case, where nothing
   * outside the memo key can change the response body. */
  const cachedJson = (c: Context, name: string, key: string, build: () => unknown) =>
    c.body(
      memo(name, key, () => JSON.stringify(build())),
      200,
      { "content-type": "application/json" },
    );
  /** Keep at most `max` slots whose name starts with `prefix`, least recently
   * requested first. Only routes whose slot name embeds a client-supplied value
   * need this — every other keyspace here is bounded by the index itself, and
   * unknown project ids 404 before reaching the memo. */
  const capSlots = (prefix: string, max: number): void => {
    const keys = [...cache.keys()].filter((k) => k.startsWith(prefix));
    for (const k of keys.slice(0, Math.max(0, keys.length - max))) cache.delete(k);
  };

  /** Tag rows with `ref`, the string `/api/sessions/:ref` resolves back to
   *  exactly that row (`sessionId` can repeat across rows). */
  const withRefs = <T extends { path: string }>(rows: T[]): (T & { ref: string })[] => {
    const refOf = memo("refs", fingerprint(), () => sessionRefs(db));
    return rows.map((row) => ({ ...row, ref: refOf(row.path) }));
  };
  /** Resolve a client's session reference: whatever `sessionRowById` accepts,
   *  plus a pasted path that is spelled differently from the indexed one, by its
   *  file name. Rows come from the index only; no path is read from input. */
  const resolveSession = (ref: string): SessionRefRow | undefined =>
    sessionRowById(db, ref) ??
    (/[\\/]|\.jsonl$/i.test(ref) ? sessionRowById(db, sessionBasename(ref)) : undefined);

  // The single-scan usage rollup, shared by /api/analytics and the portfolio
  // signals below (which would otherwise scan the table a second time).
  const rollup = () => memo("rollup", fingerprint(), () => analyticsRollup(db));
  // The assembled portfolio signals — an index scan plus the setup audit's
  // filesystem walk — shared by /api/insights, /api/audit, and the digest's
  // insight snapshot on /api/report, so the three assemble them once between
  // them and cannot disagree. Memoized on the index fingerprint plus the local
  // day, because the audit's staleness rules roll over at midnight.
  const signals = (today: string) =>
    memo("signals", `${fingerprint()}:${today}`, () =>
      assemblePortfolioSignals(db, pricing, { rollup: rollup() }),
    );
  // The findings are worded for the cost basis, so it is part of the key: a
  // flip of the preference must not serve the other basis's sentences.
  const portfolioDiagnostics = (today: string, costBasis: CostBasis) =>
    memo("diagnostics", `${fingerprint()}:${today}:${costBasis}`, () =>
      buildPortfolioDiagnostics(signals(today), costBasis),
    );

  api.get("/api/stats", (c) => {
    const today = localDayOfMs(Date.now());
    // `today` is part of the key: streaks/run-rate must roll over at midnight.
    const stats = memo("stats", `${fingerprint()}:${today}`, () => {
      const s = buildPortfolioStats(db, today, { projectLimit: MAX_PROJECT_ROWS, topLimit: 20 });
      return { ...s, top: withRefs(s.top) };
    });
    // costBasis is a display preference read fresh every request (it's not
    // part of buildPortfolioStats — that stays a pure, core-only shape) so
    // flipping it with `cc-analyzer cost-basis` is reflected immediately,
    // even though the underlying rollup stays memoized.
    return c.json({ ...stats, costBasis: getCostBasis() } satisfies StatsResponse);
  });

  // Cost-basis preference: the only write endpoint in this API. It never
  // touches ~/.claude — it persists to cc-analyzer's own prefs.json in the
  // state dir (see prefs.ts), so the tool's read-only guarantee over Claude
  // data is untouched. It's safe as a plain, unauthenticated write because the
  // server binds to loopback by default (runServe in server.ts) and is meant
  // for a single local user; the Host-header guard in createApp applies on top.
  const prefsPayload = (c: Context): PrefsResponse => {
    const readOnly = readOnlyReason(c);
    return {
      costBasis: getCostBasis(),
      analysisModel: getAnalysisModel(),
      ...(readOnly ? { readOnly, port: listeningPort(c) } : {}),
    };
  };
  api.get("/api/prefs", (c) => c.json(prefsPayload(c)));
  // PUT is the primary write verb (replacing the whole prefs resource); POST
  // is accepted too since a JSON body handler is trivial to share in Hono and
  // it saves SPA callers from caring which verb to use. Each field is optional
  // so the SPA can flip the cost basis or the analysis model independently.
  api.on(["PUT", "POST"], "/api/prefs", async (c) => {
    const refused = guardWrite(c);
    if (refused) return refused;
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const b = (body ?? {}) as { costBasis?: unknown; analysisModel?: unknown };
    // Validate everything before writing anything, so a 400 never half-saves.
    if (b.costBasis !== undefined && b.costBasis !== "api" && b.costBasis !== "subscription") {
      return c.json({ error: 'costBasis must be "api" or "subscription"' }, 400);
    }
    if (
      b.analysisModel !== undefined &&
      (typeof b.analysisModel !== "string" || !isValidModel(b.analysisModel))
    ) {
      return c.json({ error: "analysisModel must be a valid model id" }, 400);
    }
    try {
      if (b.costBasis !== undefined) setCostBasis(b.costBasis satisfies CostBasis);
      if (b.analysisModel !== undefined) setAnalysisModel(b.analysisModel);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
    return c.json(prefsPayload(c));
  });

  api.get("/api/projects", (c) => c.json(listIndexedProjects(db) satisfies IndexedProject[]));

  // Cache-efficiency insights: projects ranked by wasted cache-write $,
  // plus a portfolio summary; drill into one project's sessions. The TTL split
  // and idle-share buckets diagnose *why* writes didn't amortize. The ranked
  // portfolio diagnostics ride along: their signals include the setup audit
  // (a filesystem scan, like /api/audit), so the memo key mirrors the audit
  // route's `fingerprint():today` — staleness rolls over at midnight — plus the
  // cost basis the findings are worded for.
  api.get("/api/insights", (c) => {
    const today = localDayOfMs(Date.now());
    const costBasis = getCostBasis();
    return cachedJson(c, "insights", `${fingerprint()}:${today}:${costBasis}`, () => {
      const s = signals(today);
      return {
        summary: s.cache.summary,
        // The one list not taken off the shared signals: the rules only need
        // the default top slice, while this view filters client-side and so
        // needs every project.
        projects: cacheWasteByProject(db, MAX_PROJECT_ROWS),
        ttl: s.cache.ttl,
        idleBuckets: s.cache.idleBuckets,
        diagnostics: withTopSessions(db, portfolioDiagnostics(today, costBasis)),
        costBasis,
      } satisfies InsightsResponse;
    });
  });

  /**
   * Resolve `:id` leniently to a stored project id, or produce the response
   * that explains why it could not. Stored ids are root-qualified, so a bare
   * name — an old bookmark, a hand-typed reference — resolves when exactly one
   * root holds that project; when several do, saying so beats picking one.
   */
  const projectParam = (
    c: Context,
    ref = c.req.param("id") ?? "",
  ): { id: string } | { error: Response } => {
    const match = resolveIndexedProject(db, ref);
    if (match.status === "found") return { id: match.id };
    if (match.status === "ambiguous") {
      return {
        error: c.json(
          {
            error: `'${ref}' matches ${match.candidates.length} projects; use a full id`,
            candidates: match.candidates,
          },
          409,
        ),
      };
    }
    return { error: c.json({ error: "project not found" }, 404) };
  };

  api.get("/api/insights/:id/sessions", (c) => {
    const p = projectParam(c);
    return "error" in p ? p.error : c.json(withRefs(cacheWasteBySession(db, p.id, 200)));
  });

  // Sessions ranked by one signal: what the findings, the Tools page and the
  // project page link to. Not memoized: every query parameter is the client's.
  api.get("/api/session-signals", (c) => {
    const signal = c.req.query("signal");
    if (!isSessionSignal(signal)) return c.json({ error: "unknown signal" }, 400);
    // `from`/`to` pick sessions by start day, `active-from`/`active-to` by the
    // days their API calls were made on.
    const [from, to, activeFrom, activeTo] = ["from", "to", "active-from", "active-to"].map(
      (name) => c.req.query(name) || undefined,
    );
    if ([from, to, activeFrom, activeTo].some((day) => day && !isDayString(day))) {
      return c.json({ error: "from, to, active-from and active-to must be YYYY-MM-DD days" }, 400);
    }
    const project = c.req.query("project") || undefined;
    const p = project ? projectParam(c, project) : undefined;
    if (p && "error" in p) return p.error;
    const report = sessionsBySignal(db, signal, {
      projectId: p?.id,
      tool: c.req.query("tool") || undefined,
      version: c.req.query("version") || undefined,
      idle: c.req.query("idle") || undefined,
      from,
      to,
      activeFrom,
      activeTo,
    });
    return c.json({
      ...report,
      rows: withRefs(report.rows),
      costBasis: getCostBasis(),
    } satisfies SessionSignalsResponse);
  });

  // Time-series for the trends view: raw daily spend series (also feeds the
  // contribution calendar client-side), weekday×hour heatmap, model mix,
  // concurrency lanes, weekly error rate, sidechain trend, and the
  // cost/duration/prompt scatter points.
  api.get("/api/trends", (c) =>
    cachedJson(
      c,
      "trends",
      fingerprint(),
      (): TrendsResponse => ({
        daily: spendByDay(db),
        heatmap: activityHeatmap(db),
        modelMix: modelMixByDay(db),
        concurrency: concurrency(db),
        errorWeekly: errorRateByWeek(db),
        sidechainDaily: sidechainByDay(db),
        scatter: withRefs(sessionScatter(db)),
      }),
    ),
  );

  // Tool/skill/subagent usage analytics plus shell commands, retries, web
  // tools, permission modes, stop reasons, turn depth, versions, branches —
  // one table scan via analyticsRollup instead of one per metric. The cost
  // optimization rollups (context tax, what-if repricing) ride along: they are
  // portfolio-wide aggregates on the same fingerprint, so memoizing them here
  // costs one payload instead of two more round trips. Parse coverage rides
  // along for the same reason — it is one more scan of the same rows.
  api.get("/api/analytics", (c) =>
    cachedJson(
      c,
      "analytics",
      fingerprint(),
      (): AnalyticsResponse => ({
        ...rollup(),
        webTools: webToolUsage(db),
        sidechain: { summary: sidechainSummary(db), byProject: sidechainByProject(db) },
        compactions: compactionUsage(db),
        contextTax: contextTax(db),
        whatIf: whatIfRepricing(db, pricing),
        parseCoverage: parseCoverage(db),
      }),
    ),
  );

  // Setup audit: the installed inventory (scanned live off the Claude dir)
  // cross-referenced with observed usage from the index. It is one of the
  // portfolio signals, so this route just serves that field instead of
  // rescanning — the signals memo already keys on the index fingerprint plus
  // `today` (staleness rolls over at midnight) and rebuilds the whole payload,
  // inventory included, whenever the index changes. `signals()` never disables
  // the audit, so the field is always present.
  api.get("/api/audit", (c) => {
    const today = localDayOfMs(Date.now());
    return cachedJson(c, "audit", `${fingerprint()}:${today}`, () => signals(today).audit);
  });

  // One reading of an on/off query param for the export and digest routes. Anything else is
  // refused rather than read as "off": `redact=yes` must never return a private
  // file to someone about to share it.
  const boolParam = (c: Context, name: string): boolean | undefined => {
    const v = c.req.query(name)?.toLowerCase();
    if (v === "1" || v === "true") return true;
    return v === undefined || v === "" || v === "0" || v === "false" ? false : undefined;
  };

  // Weekly digest: one period's usage with deltas against the period before,
  // plus the current-state insight snapshot (shared with /api/insights through
  // the memo above, so the two routes assemble those signals once between
  // them). `insights=0` drops that snapshot — the dashboard card renders none
  // of it and shouldn't pay for the signal assembly on first paint. `redact=1`
  // answers with the shareable form instead, findings always included.
  //
  // The period is resolved BEFORE the memo, so each ISO week gets its own slot:
  // two days of the same week share one entry, and asking for an older week
  // doesn't evict the default one. The cost-basis preference rides in the memo
  // KEY rather than being patched over a cached digest: it is baked into the
  // digest (the framing sentence, and the markdown the SPA copies), and
  // flipping the toggle is rare enough that one cheap period rebuild beats
  // keeping a second, unmemoized merge step here.
  api.get("/api/report", (c) => {
    const week = c.req.query("week");
    if (week !== undefined && !isDayString(week)) {
      return c.json({ error: "week must be a YYYY-MM-DD day" }, 400);
    }
    const today = localDayOfMs(Date.now());
    const future = week ? futureWeekError(week, today) : undefined;
    if (future) return c.json({ error: future[0]?.toUpperCase() + future.slice(1) }, 400);
    const period = week ? weekPeriod(week) : lastCompleteWeek(today);
    const redact = boolParam(c, "redact");
    if (redact === undefined) return c.json({ error: "redact takes 1/true or 0/false" }, 400);
    const withInsights = c.req.query("insights") !== "0";
    const costBasis = getCostBasis();
    // `week` is a client-supplied (if validated) day, so the slot name is the
    // one keyspace here a caller can grow: keep the most recently *requested*
    // weeks and drop the rest — a dropped week costs one rebuild, nothing more.
    const body = cachedJson(
      c,
      `report:${period.start}:${redact ? "redacted" : withInsights ? "full" : "light"}`,
      `${fingerprint()}:${today}:${costBasis}`,
      () =>
        // `knownLabels` is a render aid (one pair per indexed project); the SPA
        // derives the same pairs from `/api/projects` for its markdown copy.
        withoutRenderAids(
          redact
            ? buildRedactedDigest(db, pricing, {
                week,
                today,
                costBasis,
                signals: signals(today),
              })
            : buildWeeklyDigest(db, pricing, {
                week,
                today,
                costBasis,
                insights: withInsights ? portfolioDiagnostics(today, costBasis) : [],
              }),
        ),
    );
    capSlots("report:", MAX_REPORT_SLOTS);
    return body;
  });

  api.get("/api/projects/:id/sessions", (c) => {
    const p = projectParam(c);
    return "error" in p ? p.error : c.json(withRefs(listIndexedSessions(db, p.id)));
  });

  // Project-scoped chart series: burn, model mix, scatter, and distributions.
  // Memoized per project id against the same index fingerprint. Unresolvable
  // ids are rejected *before* touching the memo Map — its keyspace must stay
  // bounded by real projects, not by whatever ids clients probe. The memo is
  // keyed by the *resolved* id, so a bare and a qualified reference to one
  // project share a slot instead of each minting their own.
  api.get("/api/projects/:id/trends", (c) => {
    const p = projectParam(c);
    if ("error" in p) return p.error;
    return cachedJson(c, `ptrends:${p.id}`, fingerprint(), () => {
      const trends = projectTrends(db, p.id);
      return { ...trends, scatter: withRefs(trends.scatter) };
    });
  });

  // Files Claude touched across a project's sessions, hottest first.
  api.get("/api/projects/:id/files", (c) => {
    const p = projectParam(c);
    return "error" in p ? p.error : c.json(hotFiles(db, p.id));
  });

  // Registered before "/api/sessions/:id" so "search" isn't captured as an id.
  api.get("/api/sessions/search", (c) => {
    const q = c.req.query("q") ?? "";
    if (q.length > 200) return c.json({ error: "q too long" }, 400);
    const parsed = Number(c.req.query("limit") ?? "100");
    // Clamp: LIMIT -1 is "unlimited" in SQLite, and huge values are abuse.
    const limit = Number.isInteger(parsed) ? Math.min(Math.max(parsed, 1), 1000) : 100;
    const trimmed = q.trim();
    if (!trimmed) {
      c.header("X-Total-Count", "0");
      return c.json([]);
    }
    // An exact reference (session id, file name or pasted path) comes first, then
    // the fuzzy matches. Lookups go through the index; no path is read from input.
    const looksExact = /^[0-9a-f-]{8,}/i.test(trimmed) || /\.jsonl$/i.test(trimmed);
    const exactPath = looksExact ? resolveSession(trimmed)?.path : undefined;
    const exact = exactPath ? indexedSessionById(db, exactPath) : undefined;
    const fuzzy = searchSessions(db, trimmed, limit).filter((r) => r.path !== exactPath);
    const rows = (exact ? [exact, ...fuzzy] : fuzzy).slice(0, limit);
    // The body stays a bare array, so the uncapped match count rides in a header.
    const total = countSearchSessions(db, trimmed, exactPath) + (exact ? 1 : 0);
    c.header("X-Total-Count", String(total));
    return c.json(withRefs(rows));
  });

  /** Indexed rows by path, as every session list sends them. */
  const sessionRows = (paths: string[]) =>
    withRefs(
      paths.flatMap((path): SessionWithProject[] => {
        const row = indexedSessionById(db, path);
        return row ? [row] : [];
      }),
    );

  // What a typed id or pasted path means. An exact indexed path is one session;
  // a bare id or a file name can be several copies, and the reader chooses.
  api.get("/api/sessions/resolve", (c) => {
    const raw = (c.req.query("ref") ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
    if (raw.length > 4096) return c.json({ error: "ref too long" }, 400);
    const input = raw.replace(/^~(?=[\\/])/, homedir());
    return c.json({
      sessions: sessionRows(sessionMatches(db, input)),
    } satisfies SessionResolveResponse);
  });

  // The index is a disposable cache, so an indexed path can be stale — a
  // deleted session file must 404 with a hint, not crash into a 500.
  /** What a page already holds is current while this (and for the analysis, the
   *  price list) stays the same. A re-index
   *  or a changed preference must not cost it a second read of a huge session. */
  const treeVersion = async (path: string): Promise<string | undefined> => {
    try {
      const { parent, subagents } = sessionTree(await sessionSourceAt(path));
      const files = [...(parent ? [parent] : []), ...subagents];
      const stats = await Promise.all(files.map((file) => stat(file).catch(() => null)));
      const parts = stats.map((s, i) => `${files[i]}|${s?.size}|${s?.mtimeMs}`);
      return Bun.hash(parts.join("\n")).toString(36);
    } catch {
      return undefined;
    }
  };
  const readSession = async (path: string) => {
    try {
      // The whole tree: subagent transcripts live beside the parent file and
      // carry spend that belongs to this session.
      const source = await sessionSourceAt(path);
      // Nothing left on disk at all — a stale row, so 404 rather than serve an
      // empty analysis as though the session were merely uneventful. An orphan
      // (parent deleted, subagent transcripts surviving) is *not* this case:
      // it has real work to show and reads normally.
      if (!source.parentExists && source.subagentPaths.length === 0) return undefined;
      return {
        ...(await parseSessionTree(sessionTree(source))),
        agentMeta: source.agentMeta,
        parentMissing: !source.parentExists,
      };
    } catch {
      return undefined;
    }
  };
  const sessionNotFound = {
    error: "session not found in the index; if it is new, run `cc-analyzer index`",
  };
  const staleIndex = {
    error: "session file is missing; re-run `cc-analyzer index`",
    fileMissing: true,
  };

  // The analysis payload plus a server-computed `insights` sibling: the
  // session-scoped what-if needs the pricing table and the cost rank needs the
  // index — neither is available client-side, and folding them in here avoids
  // a second parse of a potentially huge session file for a separate route.
  // The outcome ratios are NOT here: `sessionOutcomes` is bun-free, so the
  // SPA derives them from this same payload.
  api.get("/api/sessions/:id", async (c) => {
    // Hono has already percent-decoded the param; decoding again would throw on
    // a literal `%` in the id.
    const id = c.req.param("id");
    // Indexed lookup only — Web never does direct filesystem path reads from user input (security).
    // CLI supports id|path via resolveSessionSource, but HTTP is DB-derived only to avoid arbitrary file read.
    const row = resolveSession(id);
    if (!row) return c.json(sessionNotFound, 404);
    const resolvedPath = row.path;
    // Old links and hand-typed ids can name several copies; say which others
    // there are. A row's own `ref` names one, so links from lists never do.
    const copies = sessionRows(sessionMatches(db, id).filter((path) => path !== resolvedPath));
    const projectId = row.projectId;
    // The rank depends only on the index, so it memoizes on the fingerprint:
    // flipping between two sessions doesn't rescan the table.
    const rank = memo(
      `rank:${row.path}`,
      fingerprint(),
      () => sessionCostRank(db, row.path) ?? null,
    );
    capSlots("rank:", MAX_RANK_SLOTS);
    const indexed = indexedTotals(db, row.path);
    const shared = {
      projectId,
      ref: withRefs([row])[0]?.ref,
      ...(copies.length > 0 ? { copies } : {}),
    };
    // Before the read, so a line written meanwhile makes the next answer differ.
    const files = await treeVersion(resolvedPath);
    const version = files && `${files}.${pricingRevision}`;
    if (version !== undefined && c.req.query("have") === version) {
      return c.json({
        unchanged: true,
        ...shared,
        insights: { rank, ...(indexed ? { indexed } : {}), costBasis: getCostBasis() },
      } satisfies SessionUnchanged);
    }
    const parsed = await readSession(resolvedPath);
    if (!parsed) return c.json(staleIndex, 404);
    const analysis = analyzeSession(parsed.events, pricing, {
      coverage: parsed.coverage,
      agentMeta: parsed.agentMeta,
    });
    return c.json({
      ...analysis,
      ...shared,
      version,
      parentMissing: parsed.parentMissing,
      insights: {
        // A pure fold over the handful of models just analyzed; not worth a slot.
        whatIf: sessionWhatIf(analysis, pricing),
        rank,
        ...(indexed
          ? {
              indexed: {
                cost: indexed.cost,
                apiCalls: indexed.apiCalls,
                // Transcripts only grow, so the same line count is the same content.
                current: indexed.lines === parsed.coverage.lines,
              },
            }
          : {}),
        costBasis: getCostBasis(),
      } satisfies SessionInsightsPayload,
    });
  });

  api.get("/api/sessions/:id/transcript", async (c) => {
    const rawId = c.req.param("id");
    const path = resolveSession(rawId)?.path;
    if (!path) return c.json(sessionNotFound, 404);
    const version = await treeVersion(path);
    if (version !== undefined) {
      if (c.req.query("have") === version) return c.body(null, 204);
      c.header("X-Session-Version", version);
    }
    const parsed = await readSession(path);
    if (!parsed) return c.json(staleIndex, 404);
    return c.json(buildTranscript(parsed.events));
  });

  const badBoolParam = { error: "redact, transcript and split take 1/true or 0/false" };

  // Shareable per-session export — markdown / html / json, single-file, no server needed
  // to view. Mirrors the CLI `analyze --md|--html|--json --out` builder so both
  // surfaces produce byte-identical reports. Redaction hides prompt/transcript
  // text for external sharing; transcript inclusion is opt-in (size!).
  api.get("/api/sessions/:id/report", async (c) => {
    const id = c.req.param("id");
    const row = resolveSession(id);
    if (!row) return c.json(sessionNotFound, 404);
    const parsed = await readSession(row.path);
    if (!parsed) return c.json(staleIndex, 404);
    const analysis = analyzeSession(parsed.events, pricing, {
      coverage: parsed.coverage,
      agentMeta: parsed.agentMeta,
    });
    const format = (c.req.query("format") ?? "md").toLowerCase();
    if (format !== "md" && format !== "markdown" && format !== "html" && format !== "json")
      return c.json({ error: 'format must be "md", "html", or "json"' }, 400);
    const redact = boolParam(c, "redact");
    const includeTranscript = boolParam(c, "transcript");
    if (redact === undefined || includeTranscript === undefined) return c.json(badBoolParam, 400);
    const type: SessionExportFormat = format === "markdown" ? "md" : format;
    const content = sessionExporter({
      analysis,
      parsed,
      pricing,
      rank: sessionCostRank(db, row.path) ?? null,
      costBasis: getCostBasis(),
      redact,
      includeTranscript,
    })(type);
    // Without an id in the transcript, only a full report may name the file.
    const name = sessionExportFilename(
      analysis.sessionId ?? (redact ? "session" : id),
      type,
      redact,
    );
    c.header("Content-Type", REPORT_CONTENT_TYPE[type]);
    c.header("Content-Disposition", `attachment; filename="${name}"`);
    if (type === "html") {
      c.header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      );
    }
    return c.body(content);
  });

  // Bulk export: portfolio / project / session × json / csv / md / html, mixable,
  // with redact/split privacy. Writes to a temp dir via the shared exportBundle
  // then zips and streams as attachment. Mirrors the CLI `export` so the two
  // can't drift; the zip step uses the `zip` CLI available on macOS/Linux.
  api.get("/api/export", async (c) => {
    const refused = refuseReadOnly(c);
    if (refused) return refused;
    // Single-flight guard to avoid parallel large exports OOMing via /tmp + heap.
    if (isExporting) return c.json({ error: "export already in progress, try again shortly" }, 429);
    const formatRaw = c.req.query("format");
    let formats: ReturnType<typeof parseFormats>;
    try {
      formats = parseFormats(formatRaw ?? undefined);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    const project = c.req.query("project");
    const session = c.req.query("session");
    // Ids only: a path would name a file, and HTTP never reads one the index does not.
    if (session && /[\\/]/.test(session)) return c.json({ error: "session not found" }, 404);
    if (project && session)
      return c.json({ error: "project and session are mutually exclusive" }, 400);
    const scope = session
      ? { kind: "session" as const, idOrPath: session }
      : project
        ? { kind: "project" as const, projectId: project }
        : { kind: "portfolio" as const };
    // Lenient project validation: 404 if unknown, 409 if ambiguous (same rule as /api/projects/:id/*).
    if (scope.kind === "project") {
      const m = resolveIndexedProject(db, scope.projectId);
      if (m.status === "unknown") return c.json({ error: "project not found" }, 404);
      if (m.status === "ambiguous")
        return c.json({ error: "ambiguous project", candidates: m.candidates }, 409);
      scope.projectId = m.id;
    }
    if (scope.kind === "session") {
      // Web is DB-derived only (no arbitrary path read), so an unindexed one is a 404.
      const row = resolveSession(scope.idOrPath);
      if (!row) return c.json(sessionNotFound, 404);
      // Hand on the resolved path: the exporter must write this row, not another
      // one that shares its session id.
      scope.idOrPath = row.path;
    }
    // Index empty guard for portfolio/project (same as stats/insights).
    if (
      (scope.kind === "portfolio" || scope.kind === "project") &&
      db.query("SELECT 1 FROM sessions LIMIT 1").get() === null
    ) {
      return c.json({ error: "index is empty" }, 404);
    }
    const redact = boolParam(c, "redact");
    const split = boolParam(c, "split");
    const includeTranscript = boolParam(c, "transcript");
    if (redact === undefined || split === undefined || includeTranscript === undefined)
      return c.json(badBoolParam, 400);
    if (c.req.query("redact") && split)
      return c.json({ error: "redact and split are mutually exclusive" }, 400);
    const name = exportName(db, scope, split ? "both" : redact ? "redacted" : "full");
    const setDownloadHeaders = (): void => {
      c.header("Content-Type", "application/zip");
      c.header("Content-Disposition", `attachment; filename="${name}.zip"`);
    };
    // Hono answers HEAD with this handler and drops the body, so the stream that
    // removes the temp files and frees the export slot would never run.
    if (c.req.method === "HEAD") {
      setDownloadHeaders();
      return c.body(null);
    }
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join: joinPath } = await import("node:path");
    const tmpBase = mkdtempSync(joinPath(tmpdir(), "cc-analyzer-export-"));
    const outDir = joinPath(tmpBase, name);
    isExporting = true;
    try {
      await exportBundle(db, pricing, {
        scope,
        formats,
        outDir,
        redact,
        split,
        includeTranscript,
        zip: false,
      });
      const zipPath = `${outDir}.zip`;
      let zipped = false;
      try {
        await zipExport(outDir, zipPath);
        zipped = true;
      } catch {
        // no `zip` command here, or it failed: the manifest fallback below
      }
      if (zipped) {
        setDownloadHeaders();
        // Stream file to avoid loading whole 400MB zip into heap (P0 DoS)
        return stream(c, async (s) => {
          const fileStream = Bun.file(zipPath).stream();
          const reader = fileStream.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              await s.write(value);
            }
          } finally {
            reader.releaseLock();
            try {
              rmSync(tmpBase, { recursive: true, force: true });
            } catch (_e) {
              // ignore cleanup failure
            }
            isExporting = false;
          }
        });
      }
      // Fallback: no zip binary — return manifest + hint
      const manifestBuf = await Bun.file(joinPath(outDir, "manifest.json"))
        .arrayBuffer()
        .catch(() => new ArrayBuffer(0));
      const manifestText =
        manifestBuf.byteLength > 0 ? new TextDecoder().decode(manifestBuf) : "{}";
      try {
        rmSync(tmpBase, { recursive: true, force: true });
      } catch (_e) {
        // ignore
      }
      isExporting = false;
      return c.json(
        { error: "zip not available on server", manifest: JSON.parse(manifestText) },
        500,
      );
    } catch (e) {
      try {
        rmSync(tmpBase, { recursive: true, force: true });
      } catch (_e) {
        // ignore cleanup failure
      }
      isExporting = false;
      return c.json({ error: (e as Error).message }, 500);
    }
  });

  // Analyze-with-Claude-Code: spawn a locally-installed `claude` headless and
  // stream its retrospective back to the SPA as NDJSON (one AnalysisEvent per
  // line). This is the tool's one *subprocess* side effect, and it stays
  // read-only over ~/.claude: it points Claude at the session file with
  // `--tools Read` and never `--resume`s (which would append turns to the
  // real session). Safe as an unauthenticated local write because `serve` binds
  // to loopback (server.ts) for a single user and the DNS-rebinding guard
  // applies. The run is the user's own Claude Code session under their normal
  // data dir and costs real tokens, so the SPA makes it explicitly opt-in.
  api.post("/api/sessions/:id/analyze", async (c) => {
    const refused = guardWrite(c);
    if (refused) return refused;
    const row = resolveSession(c.req.param("id"));
    if (!row) return c.json(sessionNotFound, 404);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    const requested = (body as { model?: unknown } | null)?.model;
    const model =
      typeof requested === "string" && requested.length > 0 ? requested : getAnalysisModel();
    if (!isValidModel(model)) return c.json({ error: "invalid model" }, 400);
    const claudeBin = resolveClaude();
    if (!claudeBin) return c.json({ error: CLAUDE_NOT_FOUND_MESSAGE }, 503);
    const parsed = await readSession(row.path);
    if (!parsed) return c.json(staleIndex, 404);
    const analysis = analyzeSession(parsed.events, pricing, {
      coverage: parsed.coverage,
      agentMeta: parsed.agentMeta,
    });
    const whatIf = sessionWhatIf(analysis, pricing);
    c.header("Content-Type", "application/x-ndjson; charset=utf-8");
    c.header("Cache-Control", "no-store");
    return stream(c, async (s) => {
      // Claude Code streams thinking tokens we don't forward, so this response
      // can go silent for a long stretch before its first visible text. Emit a
      // bare newline on an interval as a heartbeat: it keeps bytes flowing so
      // the connection never idles out (see `idleTimeout` in server.ts), and
      // the SPA's NDJSON reader skips blank lines, so it's inert to the client.
      // Kill the child when the client goes away (tab closed, fetch aborted).
      const ac = new AbortController();
      s.onAbort(() => ac.abort());
      const rawSignal = c.req.raw.signal;
      if (rawSignal.aborted) ac.abort();
      else rawSignal.addEventListener("abort", () => ac.abort(), { once: true });
      const heartbeat = setInterval(() => {
        s.write("\n").catch(() => {});
      }, heartbeatMs);
      try {
        for await (const event of runClaudeAnalysis(
          { claudeBin, sessionPath: row.path, analysis, model, whatIf, signal: ac.signal },
          { spawn: deps.spawn },
        )) {
          await s.write(`${JSON.stringify(event)}\n`);
        }
      } finally {
        ac.abort();
        clearInterval(heartbeat);
      }
    });
  });

  return api;
}
