import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openDb } from "../../src/core/db.ts";
import type { PortfolioDiagnostic } from "../../src/core/portfolio-diagnostics.ts";
import { sessionRowById } from "../../src/core/queries.ts";
import { sessionsBySignal, withTopSessions } from "../../src/core/session-signal-query.ts";
import {
  callDayNote,
  formatSignalValue,
  SESSION_SIGNALS,
  scopeLabel,
  signalDetail,
  signalEmptyText,
  signalSummary,
} from "../../src/core/session-signals.ts";
import {
  analyticsRollup,
  cacheSummary,
  cacheWasteByProject,
  compactionUsage,
  contextTax,
  costDistribution,
  errorRateByWeek,
  idleVsCache,
  parseCoverage,
  portfolioSummary,
  sidechainSummary,
  spendByDay,
} from "../../src/core/stats.ts";
import { bucketRange, bucketSeries } from "../../src/core/stats-types.ts";
import { insertSession } from "../helpers/sessions.ts";

let db: Database;

beforeAll(() => {
  db = openDb(":memory:");
  for (let i = 0; i < 24; i++) {
    const project =
      i % 3 === 0 ? "alias~group" : i % 3 === 1 ? "aaaaaaaa~-w-app" : "bbbbbbbb~-w-app";
    insertSession(db, {
      path: `/r${i % 2}/.claude/projects/-w-app/s${i}.jsonl`,
      claude_dir: `/r${i % 2}/.claude`,
      project_id: project,
      project_alias: i % 3 === 0 ? "Group" : null,
      project_path: "/w/app",
      session_id: `s${i}`,
      day: `2026-0${1 + (i % 6)}-1${i % 9}`,
      cost_total: i,
      cost_cache_write: i / 2,
      cost_cache_read: i / 20,
      cache_write_5m: 1000 * i,
      cache_read: 400 * i * (i % 5),
      duration_ms: 1000,
      active_ms: 40 * i,
      turns: 10 + i,
      retries: i % 7,
      retries_json: JSON.stringify(i % 7 ? { Bash: i % 7 } : {}),
      tools_json: JSON.stringify({ Bash: 20, Read: 10 }),
      tool_errors_json: JSON.stringify(i % 2 ? { Bash: i } : {}),
      commands_json: JSON.stringify(i % 4 ? { "bun test": 3 } : { ls: 1 }),
      test_fail_streak: i % 4 ? i % 6 : 0,
      redundant_reads: i % 8,
      reread_files_json: JSON.stringify(i % 8 ? ["/w/app/a.ts"] : []),
      correction_turns: i % 5,
      interruption_turns: i % 3,
      compactions: i % 4 === 1 ? 2 : 0,
      compactions_json: JSON.stringify(i % 4 === 1 ? [{ uuid: `c${i}a` }, { uuid: `c${i}b` }] : []),
      first_prompt_tokens: i === 0 ? null : 1000 * i,
      sidechain_cost: i % 5 === 0 ? i / 4 : 0,
      estimated_cost: i % 6 === 0 ? i / 2 : 0,
      pricing_gaps_json: JSON.stringify(
        i === 7 ? [{ model: "claude-new", quality: "unpriced", cost: 0, tokens: 5000 }] : [],
      ),
      versions_json: JSON.stringify(i < 12 ? ["2.1.9"] : ["2.1.9", "2.1.10"]),
      parse_lines: 100,
      parse_errors: i % 3,
      unknown_events: i % 2,
    });
  }
});
afterAll(() => db.close());

describe("sessionsBySignal totals equal the numbers the findings cite", () => {
  const all = (signal: (typeof SESSION_SIGNALS)[number], scope = {}) =>
    sessionsBySignal(db, signal, scope);

  test("retries, tests, re-reads, corrections and interruptions", () => {
    const r = analyticsRollup(db);
    expect([all("retries").total, all("retries").sessions]).toEqual([
      r.retries.total,
      r.retries.sessions,
    ]);
    const bash = r.retries.byTool.find((t) => t.tool === "Bash");
    const scoped = all("retries", { tool: "Bash" });
    expect([scoped.total, scoped.sessions]).toEqual([bash?.retries ?? 0, bash?.sessions ?? 0]);
    const streak = all("test-streak");
    expect([streak.sessions, streak.worst, streak.of]).toEqual([
      r.thrash.testThrashSessions,
      r.thrash.worstTestFailStreak,
      r.tests.sessions,
    ]);
    const reads = all("re-reads");
    expect([reads.total, reads.sessions]).toEqual([
      r.thrash.redundantReads,
      r.thrash.rereadSessions,
    ]);
    const co = all("corrections");
    expect([co.total, co.of, co.sessions]).toEqual([
      r.corrections.correctionTurns,
      r.corrections.turns,
      r.corrections.sessions,
    ]);
    expect(all("interruptions").total).toBe(r.corrections.interruptionTurns);
  });

  test("cache waste, per project and per idle bucket", () => {
    const s = cacheSummary(db);
    const waste = all("cache-waste");
    expect(waste.total).toBeCloseTo(s.waste, 9);
    expect(waste.of).toBeCloseTo(s.writeCost, 9);
    for (const p of cacheWasteByProject(db)) {
      const r = all("cache-waste", { projectId: p.projectId });
      expect(r.total).toBeCloseTo(p.waste, 9);
      expect(r.ratio).toBeCloseTo(p.ratio, 9);
    }
    for (const b of idleVsCache(db)) {
      const r = all("cache-waste", { idle: b.bucket });
      expect(r.scanned).toBe(b.sessions);
      expect(r.of > 0 ? r.total / r.of : 0).toBeCloseTo(b.wasteShare, 9);
    }
  });

  test("context tax, compactions and cost, per project", () => {
    for (const p of contextTax(db).byProject) {
      const r = all("context-tax", { projectId: p.projectId });
      expect([r.median, r.p90, r.sessions]).toEqual([p.medianTokens, p.p90Tokens, p.sessions]);
    }
    for (const p of compactionUsage(db).byProject) {
      const r = all("compactions", { projectId: p.projectId });
      expect([r.total, r.sessions, r.scanned]).toEqual([
        p.compactions,
        p.sessionsWithCompaction,
        p.sessions,
      ]);
    }
    expect(all("cost").topDecileShare).toBe(costDistribution(db).topDecileShare);
    expect(all("subagents").total).toBeCloseTo(sidechainSummary(db).cost, 9);
  });

  test("pricing quality, tool errors by period and lines by version", () => {
    const s = portfolioSummary(db);
    const e = all("estimated");
    expect(e.total / e.of).toBeCloseTo(s.estimatedShare, 9);
    expect(all("unpriced").unpriced).toEqual(s.unpriced);
    const week = errorRateByWeek(db)[1];
    const end = new Date(Date.parse(week?.week ?? "") + 6 * 86_400_000).toISOString().slice(0, 10);
    const errors = all("tool-errors", { from: week?.week, to: end });
    expect([errors.total, errors.of]).toEqual([week?.errors ?? 0, week?.toolCalls ?? 0]);
    for (const v of parseCoverage(db).byVersion) {
      const r = all("unparsed", { version: v.version });
      expect([r.total, r.of, r.scanned]).toEqual([
        v.parseErrors + v.unknownEvents,
        v.lines,
        v.sessions,
      ]);
    }
  });

  test("rows are ranked worst first, and a cap never changes the totals", () => {
    for (const signal of SESSION_SIGNALS) {
      const full = all(signal);
      const values = full.rows.map((r) => r.value);
      expect(values).toEqual([...values].sort((a, b) => b - a));
      expect(values.every((v) => v > 0)).toBe(true);
      const capped = sessionsBySignal(db, signal, {}, 2);
      expect(capped.rows).toEqual(full.rows.slice(0, 2));
      expect(signalSummary(capped, "api")).toBe(signalSummary(full, "api"));
    }
  });

  test("a scope a signal has no use for is dropped rather than shown as applied", () => {
    expect(all("cost", { tool: "Bash" }).scope.tool).toBeUndefined();
    expect(all("retries", { tool: "Bash" }).scope.tool).toBe("Bash");
  });

  test("an alias group is one project; an unknown tool, project or empty index is just empty", () => {
    const group = all("cost", { projectId: "alias~group" });
    expect(group.project).toMatchObject({ projectAlias: "Group", claudeDir: "" });
    expect(new Set(group.rows.map((r) => r.claudeDir)).size).toBe(2);
    expect(all("retries", { tool: "constructor" }).rows).toEqual([]);
    expect(all("cost", { projectId: "gone" })).toMatchObject({ scanned: 0, project: null });
    const empty = openDb(":memory:");
    for (const signal of SESSION_SIGNALS) {
      const r = sessionsBySignal(empty, signal);
      expect([r.sessions, r.scanned, r.total]).toEqual([0, 0, 0]);
      expect(signalSummary(r, "subscription")).not.toContain("NaN");
    }
    empty.close();
  });
});

test("one finding's project list and portfolio list do not read alike", () => {
  expect(scopeLabel({ projectId: "p" })).toBe("this project");
  expect(scopeLabel({})).toBe("");
});

test("a period names the sessions by their start, which is what it selects", () => {
  expect(scopeLabel({ from: "2026-02-16", to: "2026-03-15" })).toBe(
    "started 2026-02-16 to 2026-03-15",
  );
  expect(scopeLabel({ from: "2026-02-16" })).toBe("started 2026-02-16 or later");
  expect(scopeLabel({ to: "2026-03-15" })).toBe("started 2026-03-15 or earlier");
});

test("values and details read as sentences", () => {
  expect(formatSignalValue("retries", { value: 1 })).toBe("1 retry");
  expect(formatSignalValue("cache-waste", { value: 2, of: 4 })).toBe(
    "$2.00 of $4.00 in cache writes wasted (est.)",
  );
  const row = sessionsBySignal(db, "corrections").rows[0];
  if (!row) throw new Error("no row");
  expect(signalDetail("corrections", row)).toMatch(/^\d+% of \d+ turns$/);
});

test("withTopSessions attaches openable sessions and leaves the finding alone", () => {
  const finding: PortfolioDiagnostic = {
    code: "retry-churn",
    severity: "info",
    title: "t",
    evidence: "e",
    action: "a",
    evidenceTargets: [
      { kind: "sessions", signal: "retries", tool: "Bash" },
      { kind: "section", section: "setup" },
    ],
  };
  const [out] = withTopSessions(db, [finding]);
  const target = out?.evidenceTargets?.[0];
  if (target?.kind !== "sessions") throw new Error("no sessions target");
  expect(target.top).toHaveLength(3);
  expect(target.sessions).toBe(sessionsBySignal(db, "retries", { tool: "Bash" }).sessions);
  for (const s of target.top ?? []) expect(sessionRowById(db, s.ref)?.path).toBe(s.path);
  expect(out?.evidenceTargets?.[1]).toEqual({ kind: "section", section: "setup" });
  expect(finding.evidenceTargets?.[0]).not.toHaveProperty("top");
  // A finding from an older build carries no targets.
  const { evidenceTargets: _drop, ...old } = finding;
  expect(withTopSessions(db, [old])).toEqual([old]);
});

test("an empty list is good news only where the signal is a problem", () => {
  expect(signalEmptyText("retries", 3)).toBe(
    "None of the 3 sessions here has any retried tool calls. That is good news.",
  );
  for (const signal of ["cost", "subagents", "context-tax"] as const)
    expect(signalEmptyText(signal, 1)).not.toContain("good news");
});

test("a compaction a continuation inherited counts for the session it happened in", () => {
  const db = openDb(":memory:");
  const row = (path: string, project_id: string, inherited?: true) =>
    insertSession(db, {
      path,
      project_id,
      compactions: inherited ? 0 : 1,
      compactions_json: JSON.stringify([{ uuid: "c1", trigger: "auto", inherited }]),
    });
  row("/a-continuation.jsonl", "p1", true);
  row("/b-original.jsonl", "p1");
  row("/c-copy.jsonl", "p2");
  expect(sessionsBySignal(db, "compactions").rows.map((r) => r.path)).toEqual([
    "/b-original.jsonl",
  ]);
  expect(compactionUsage(db).summary).toMatchObject({ sessions: 1, compactions: 1, inherited: 0 });
  expect(compactionUsage(db).byProject.map((p) => p.projectId)).toEqual(["p1"]);
  db.close();
});

describe("a range of call days", () => {
  // s1 runs from Sunday into Monday, s2 only on Monday, s3 for free on Monday.
  const db = openDb(":memory:");
  insertSession(db, { path: "/s1.jsonl", project_id: "a", day: "2026-07-05", cost_total: 4 });
  insertSession(db, { path: "/s2.jsonl", project_id: "b", day: "2026-07-06", cost_total: 3 });
  insertSession(db, { path: "/s3.jsonl", project_id: "b", day: "2026-07-06", retries: 2 });
  db.run(
    `INSERT INTO session_usage SELECT path, '2026-07-06', hour, model, api_calls, input_tokens,
      output_tokens, cache_write_5m, cache_write_1h, cache_read, cost_input, cost_output,
      5, cost_cache_read, 6, sidechain_calls, 1.5, 2, max_prompt
      FROM session_usage WHERE path = '/s1.jsonl'`,
  );
  db.run(
    `UPDATE sessions SET cost_total = 10, cost_cache_write = 5, sidechain_cost = 1.5,
      cache_waste = 2 WHERE path = '/s1.jsonl'`,
  );
  afterAll(() => db.close());
  const on = (day: string) => ({ activeFrom: day, activeTo: day });

  test("the cost list equals the day, the week and the project it was opened from", () => {
    for (const projectId of [undefined, "a", "b"]) {
      const daily = spendByDay(db, projectId);
      for (const d of daily) {
        const r = sessionsBySignal(db, "cost", { ...on(d.day), projectId });
        expect([r.total, r.sessions]).toEqual([d.cost, d.sessions]);
      }
      for (const by of ["week", "month"] as const) {
        for (const p of bucketSeries(daily, by).filter((b) => b.sessions > 0)) {
          const { start, end } = bucketRange(p.label, by);
          const r = sessionsBySignal(db, "cost", { projectId, activeFrom: start, activeTo: end });
          expect([r.total, r.sessions]).toEqual([p.cost, p.sessions]);
        }
      }
    }
  });

  test("a session counts for its part of the range and says what it is part of", () => {
    const r = sessionsBySignal(db, "cost", on("2026-07-06"));
    expect(r.rows.map((s) => [s.path, s.value, s.of])).toEqual([
      ["/s1.jsonl", 6, 10],
      ["/s2.jsonl", 3, undefined],
      ["/s3.jsonl", 0, undefined],
    ]);
    expect(signalDetail("cost", r.rows[0] as never)).toBe("60% of the session's $10.00");
    expect(r).not.toHaveProperty("topDecileShare");
    expect(callDayNote("cost", r.scope)).toContain("only the API calls of these days");
  });

  test("a start-day range still means the day a session started", () => {
    const day = "2026-07-06";
    const r = sessionsBySignal(db, "cost", { from: day, to: day });
    expect(r.rows.map((s) => s.path)).toEqual(["/s2.jsonl"]);
    expect(callDayNote("cost", r.scope)).toBeUndefined();
    expect(scopeLabel(r.scope)).toBe("started 2026-07-06 to 2026-07-06");
    expect(scopeLabel(on(day))).toBe("API calls on 2026-07-06");
  });

  test("cache waste and subagents are measured in the range, other signals per session", () => {
    const sunday = on("2026-07-05");
    const monday = on("2026-07-06");
    expect(sessionsBySignal(db, "cache-waste", sunday).total).toBe(0);
    expect(sessionsBySignal(db, "cache-waste", monday)).toMatchObject({ total: 2, of: 5 });
    expect(sessionsBySignal(db, "subagents", monday)).toMatchObject({ total: 1.5, of: 9 });
    const retries = sessionsBySignal(db, "retries", monday);
    expect(retries).toMatchObject({ total: 2, scanned: 3, sessions: 1 });
    expect(callDayNote("retries", retries.scope)).toContain("cover each whole session");
  });
});

test("bucketRange covers whole weeks and months, the short ones too", () => {
  expect(bucketRange("2026-07-06", "week")).toEqual({ start: "2026-07-06", end: "2026-07-12" });
  expect(bucketRange("2026-02", "month")).toEqual({ start: "2026-02-01", end: "2026-02-28" });
  expect(bucketRange("2026-12", "month")).toEqual({ start: "2026-12-01", end: "2026-12-31" });
});
