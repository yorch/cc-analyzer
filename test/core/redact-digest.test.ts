import { expect, test } from "bun:test";
import { renderWeeklyDigest } from "../../src/cli/render.ts";
import { openDb } from "../../src/core/db.ts";
import { buildDigestMarkdown, withoutRenderAids } from "../../src/core/digest.ts";
import { buildRedactedDigest, buildWeeklyDigest } from "../../src/core/digest-signals.ts";
import {
  buildPortfolioDiagnostics,
  PORTFOLIO_DIAGNOSTIC_CODES,
  type PortfolioSignals,
} from "../../src/core/portfolio-diagnostics.ts";
import { assemblePortfolioSignals } from "../../src/core/portfolio-signals.ts";
import { redactDigest } from "../../src/core/redact.ts";
import { shiftDay } from "../../src/core/stats-types.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";
import { insertSession } from "../helpers/sessions.ts";

const WEEK = "2026-07-06";
const OPTS = { week: WEEK, today: "2026-07-15", audit: false };

/** Two roots, an alias, a skill: every kind of name a digest table can hold. */
function seeded() {
  const db = openDb(":memory:");
  const base = { day: WEEK, cost_total: 12, turns: 3 };
  insertSession(db, {
    ...base,
    path: "a",
    title: "PRIV-title",
    project_id: "p1",
    project_path: "/home/ana/clients/PRIV-merger",
    claude_dir: "/home/PRIV-ana/.claude",
    models_json: JSON.stringify({ "claude-opus-4-7": { apiCalls: 5, cost: { total: 12 } } }),
    skills_json: JSON.stringify({ "PRIV-skill": 2 }),
    skill_turn_costs_json: JSON.stringify({ "PRIV-skill": { turns: 2, cost: 3 } }),
  });
  insertSession(db, {
    ...base,
    path: "b",
    cost_total: 5,
    project_id: "alias~PRIV",
    project_alias: "PRIV-alias",
    project_path: "/work/PRIV-two",
    claude_dir: "/work/PRIV-root/.claude",
  });
  return db;
}

/** Signals under which every rule fires, with a private name wherever one can be. */
function everyRule(db: ReturnType<typeof openDb>): PortfolioSignals {
  const s = assemblePortfolioSignals(db, pricing, { audit: false });
  const project = {
    projectId: "PRIV-id",
    projectAlias: "PRIV-alias",
    projectPath: "/PRIV/path",
    claudeDir: "/PRIV/.claude",
  };
  Object.assign(s.stats.summary, {
    sessions: 100,
    cost: 100,
    estimatedShare: 0.5,
    unpriced: [{ model: "PRIV-deployment", tokens: 5_000_000 }],
    cacheWriteTokens: 1_000_000,
    cacheReadTokens: 10_000,
  });
  Object.assign(s.stats.distribution, { sessions: 100, topDecileShare: 0.9 });
  Object.assign(s.stats.sidechain, { cost: 80, totalCost: 100, calls: 9, share: 0.8 });
  s.cache.summary = { writeCost: 50, readCost: 1, waste: 40, totalCost: 100 };
  s.cache.projects = [{ ...project, waste: 30 } as PortfolioSignals["cache"]["projects"][number]];
  s.cache.idleBuckets = [0.05, 0.1, 0.6, 0.7].map((wasteShare, i) => ({
    bucket: ["<25% idle", "25–50% idle", "50–75% idle", "75%+ idle"][i] as string,
    sessions: 9,
    ratio: 5 - i,
    wasteShare,
  }));
  s.compactions.byProject = [
    { ...project, sessions: 10, sessionsWithCompaction: 9, compactions: 12, share: 0.9 },
  ];
  s.contextTax.byProject = [
    { ...project, sessions: 10, avgTokens: 60_000, medianTokens: 60_000, p90Tokens: 70_000 },
  ];
  Object.assign(s.whatIf.summary, {
    actualCost: 100,
    bestModel: "claude-haiku-4-5",
    bestCost: 20,
    bestDelta: -80,
  });
  s.whatIf.rows = [
    { model: "PRIV-model", calls: 1, cost: 1, alternatives: [] },
  ] as PortfolioSignals["whatIf"]["rows"];
  s.rollup.retries = {
    total: 90,
    testReruns: 0,
    sessions: 9,
    byTool: [{ tool: "mcp__PRIV-server__PRIV-lookup", retries: 90, sessions: 9 }],
  };
  s.errorWeekly = Array.from({ length: 9 }, (_, i) => ({
    week: shiftDay("2026-01-05", 7 * i),
    toolCalls: 500,
    errors: i < 5 ? 5 : 50,
    errorRate: 0,
  }));
  s.parseCoverage = {
    summary: {} as never,
    byVersion: [
      {
        version: "2.1.9",
        sessions: 3,
        lines: 50_000,
        parseErrors: 5_000,
        unknownEvents: 1,
        unparsedShare: 0.1,
      },
    ] as never,
  };
  s.rollup.tests = { runs: 50, failures: 40, sessions: 10, failureRate: 0.8 };
  s.rollup.thrash = {
    editTestSessions: 0,
    testThrashSessions: 9,
    worstTestFailStreak: 9,
    redundantReads: 900,
    rereadSessions: 90,
    topRereadFiles: [{ file: "/PRIV/secret-plan.md", sessions: 9 }],
  };
  Object.assign(s.rollup.corrections, { turns: 900, correctionTurns: 300, correctionShare: 0.33 });
  s.audit = {
    today: "2026-07-15",
    findings: [
      {
        code: "unused-mcp-server",
        severity: "warning",
        title: 'MCP server "PRIV-idle" is never used',
        evidence: "PRIV",
        action: "PRIV",
        subject: "PRIV-idle",
      },
    ],
  } as unknown as PortfolioSignals["audit"];
  return s;
}

test("no private name survives in any rendering, whichever rules fire", () => {
  const db = seeded();
  const signals = everyRule(db);
  const raw = buildWeeklyDigest(db, pricing, {
    ...OPTS,
    insights: buildPortfolioDiagnostics(signals),
  });
  expect(new Set(raw.insights.map((f) => f.code))).toEqual(new Set(PORTFOLIO_DIAGNOSTIC_CODES));

  const safe = redactDigest(raw, signals);
  const texts = (d: typeof raw) => [
    buildDigestMarkdown(d),
    renderWeeklyDigest(d),
    JSON.stringify(withoutRenderAids(d)),
  ];
  for (const text of texts(raw)) expect(text).toContain("PRIV");
  for (const text of texts(safe)) {
    expect(text).not.toContain("PRIV");
    expect(text).not.toContain("/home/");
    expect(text).not.toContain(".claude");
  }

  // Findings point at sessions, projects and tools of this computer: not in a copy.
  expect(raw.insights.every((f) => (f.evidenceTargets?.length ?? 0) > 0)).toBe(true);
  expect(safe.insights.some((f) => "evidenceTargets" in f)).toBe(false);

  // Same findings, same numbers: only the names differ.
  expect(safe.insights.map((f) => [f.code, f.severity, f.title])).toEqual(
    raw.insights.map((f) => [f.code, f.severity, f.title]),
  );
  expect(safe.headline).toEqual(raw.headline);
  expect(safe.models).toEqual(raw.models);
  expect(safe.period).toEqual(raw.period);
  const evidence = (code: string) => safe.insights.find((f) => f.code === code)?.evidence;
  expect(evidence("retry-churn")).toStartWith("mcp__mcp-server-1__tool-1 was retried");
  expect(evidence("reread-heavy")).toContain("the most re-read file is file-1 (9 sessions)");
  expect(evidence("setup-debt")).toContain('"unused-mcp-server"');
  expect(evidence("model-downshift-opportunity")).toContain("claude-haiku-4-5");
});

test("a name reads the same everywhere in one digest", () => {
  const db = seeded();
  const signals = everyRule(db);
  signals.cache.projects = signals.cache.projects.map((p) => ({ ...p, projectId: "alias~PRIV" }));
  const d = redactDigest(buildWeeklyDigest(db, pricing, OPTS), signals);
  expect(d.projects.map((p) => [p.projectAlias, p.projectPath, p.claudeDir])).toEqual([
    ["Project 1", null, "Root 1"],
    ["Project 2", null, "Root 2"],
  ]);
  expect(d.insights.find((f) => f.code === "cache-waste-heavy")?.projectAlias).toBe("Project 2");
  const md = buildDigestMarkdown(d);
  expect(md).toContain("| Project 1 | $12.00 | 1 | +$12.00 (none the week before) | Root 1 |");
  expect(md).toContain("| skill-1 | 2 | 2 | $3.00 |");
});

test("the findings keep the digest's cost basis", () => {
  const db = seeded();
  const signals = everyRule(db);
  for (const costBasis of ["api", "subscription"] as const) {
    const digest = buildWeeklyDigest(db, pricing, { ...OPTS, costBasis });
    expect(redactDigest(digest, signals).insights.map((f) => f.title)).toEqual(
      buildPortfolioDiagnostics(signals, costBasis).map((f) => f.title),
    );
  }
});

test("a string field added later is redacted by default, and the input is untouched", () => {
  const db = seeded();
  const digest = buildWeeklyDigest(db, pricing, OPTS);
  Object.assign(digest, { owner: "PRIV-new", tags: ["PRIV-new"] });
  Object.assign(digest.projects[0] as object, { note: "PRIV-new" });
  Object.assign(digest.models[0] as object, { model: "PRIV-gateway-model" });
  const before = structuredClone(digest);
  const text = JSON.stringify(redactDigest(digest, everyRule(db)));
  expect(text).not.toContain("PRIV");
  expect(text).toContain('"owner":"[redacted]"');
  expect(text).toContain('"model":"model-1"');
  expect(digest).toEqual(before);
});

test("an empty redacted week still names the newest week, and keeps its command redacted", () => {
  const d = buildRedactedDigest(seeded(), pricing, { ...OPTS, week: "2020-01-06" });
  expect(d.newestDay).toBe(WEEK);
  for (const render of [buildDigestMarkdown, renderWeeklyDigest]) {
    expect(render(d)).toContain(`cc-analyzer report --week ${WEEK} --redact`);
  }
});

test("both forms say what they hold, also for a week without sessions", () => {
  const db = seeded();
  for (const week of [WEEK, "2020-01-06"]) {
    const full = buildWeeklyDigest(db, pricing, { ...OPTS, week });
    const safe = buildRedactedDigest(db, pricing, { ...OPTS, week });
    expect([full.redacted, safe.redacted]).toEqual([false, true]);
    for (const render of [buildDigestMarkdown, renderWeeklyDigest]) {
      expect(render(full)).toContain("includes project names and paths");
      expect(render(safe)).toContain("Redacted for sharing");
      expect(render(safe)).not.toContain("PRIV");
    }
  }
});
