/**
 * Spend counts on the day each API call was made: the days must sum to the
 * totals for every cut (portfolio, project, model, digest), whatever a session's
 * timestamps look like.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { analyzeSession } from "../../src/core/analyze.ts";
import { openDb } from "../../src/core/db.ts";
import { weekPeriod } from "../../src/core/digest.ts";
import { buildWeeklyDigest } from "../../src/core/digest-signals.ts";
import type { SessionEvent } from "../../src/core/events.ts";
import { reindex } from "../../src/core/indexer.ts";
import { parseSessionFile } from "../../src/core/parser.ts";
import { bundledPricing } from "../../src/core/pricing-source.ts";
import { sessionWhatIf } from "../../src/core/session-insights.ts";
import {
  activityHeatmap,
  cacheSummary,
  modelMixByDay,
  modelTotals,
  portfolioSummary,
  projectTrends,
  runRate,
  sidechainByDay,
  spendByDay,
  spendByMonth,
  spendByProject,
  streaks,
  whatIfRepricing,
} from "../../src/core/stats.ts";
import {
  bucketSeries,
  fillDailyGaps,
  seriesAverage,
  seriesTotal,
} from "../../src/core/stats-types.ts";
import { tempClaudeDir } from "../helpers/claude-dir.ts";
import { assistantEvent, promptEvent } from "../helpers/events.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";

/** Local wall-clock time, so the suite holds in any timezone. */
const local = (day: number, hour: number, minute = 0, month = 7): string =>
  new Date(2026, month - 1, day, hour, minute).toISOString();

let ids = 0;
const call = (
  timestamp: string,
  o: { model?: string; tokens?: number; side?: boolean; id?: string } = {},
): SessionEvent => {
  ids += 1;
  return assistantEvent({
    uuid: o.id ?? `a${ids}`,
    timestamp,
    model: o.model,
    ...(o.side ? { isSidechain: true } : {}),
    usage: {
      input_tokens: 1000,
      output_tokens: o.tokens ?? 1000,
      cache_read_input_tokens: 5000,
      cache_creation_input_tokens: 4000,
    },
  });
};

let own: ReturnType<typeof tempClaudeDir>;
let db: Database;
beforeEach(() => {
  own = tempClaudeDir("cc-analyzer-usage");
  db = openDb(":memory:");
});
afterEach(() => {
  db.close();
  own.cleanup();
});

function write(project: string, name: string, events: unknown[]): string {
  const dir = join(own.dir, "projects", project);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n"));
  return path;
}

const sum = <T>(rows: T[], of: (row: T) => number) => rows.reduce((s, r) => s + of(r), 0);

/** Sunday 23:30 to Tuesday, over a week and (July 5 is a Sunday) no month edge. */
const overnight = () => [
  promptEvent("u1", local(5, 23, 30), "go"),
  call(local(5, 23, 40), { tokens: 1000 }),
  call(local(6, 0, 20), { tokens: 3000 }),
  call(local(6, 0, 30), { tokens: 500, side: true, model: "claude-haiku-4-5" }),
  call(local(7, 9), { tokens: 2000, model: "claude-haiku-4-5" }),
];

describe("spend by the day of the call", () => {
  test("a session past midnight is split, and every cut sums to its totals", async () => {
    write("p1", "night", overnight());
    write("p1", "plain", [promptEvent("u1", local(7, 10), "go"), call(local(7, 10, 5))]);
    write("p2", "june", [promptEvent("u1", local(30, 23, 50, 6), "x"), call(local(1, 0, 5))]);
    await reindex(db, { pricing });

    const total = portfolioSummary(db).cost;
    expect(total).toBeGreaterThan(0);
    const daily = spendByDay(db);
    // June 30 has no call, but its session started then.
    expect(daily.map((d) => [d.day, d.sessions])).toEqual([
      ["2026-06-30", 1],
      ["2026-07-01", 1],
      ["2026-07-05", 1],
      ["2026-07-06", 1],
      ["2026-07-07", 2],
    ]);
    expect(daily[0]?.cost).toBe(0);
    expect(daily[2]?.cost).toBeGreaterThan(0);
    expect(daily[3]?.cost).toBeGreaterThan(daily[2]?.cost ?? 0);

    expect(sum(daily, (d) => d.cost)).toBeCloseTo(total, 9);
    expect(sum(spendByMonth(db), (m) => m.cost)).toBeCloseTo(total, 9);
    expect(sum(modelMixByDay(db), (m) => m.cost)).toBeCloseTo(total, 9);
    expect(sum(activityHeatmap(db), (c) => c.cost)).toBeCloseTo(total, 9);
    expect(sum(sidechainByDay(db), (d) => d.totalCost)).toBeCloseTo(total, 9);
    expect(sum(sidechainByDay(db), (d) => d.sidechainCost)).toBeCloseTo(
      (db.query("SELECT SUM(sidechain_cost) AS c FROM sessions").get() as { c: number }).c,
      9,
    );
    for (const p of spendByProject(db)) {
      expect(sum(spendByDay(db, p.projectId), (d) => d.cost)).toBeCloseTo(p.cost, 9);
      const trends = projectTrends(db, p.projectId);
      expect(sum(trends.modelMix, (m) => m.cost)).toBeCloseTo(p.cost, 9);
    }
    for (const [model, m] of modelTotals(db)) {
      const days = modelMixByDay(db).filter((r) => r.model === model);
      expect(sum(days, (d) => d.cost)).toBeCloseTo(m.cost, 9);
    }
    expect(runRate(db, "2026-07-31").monthToDate).toBeCloseTo(total, 9);
    expect(streaks(db, "2026-07-07")).toMatchObject({ activeDays: 5, currentStreak: 3 });
    expect(portfolioSummary(db)).toMatchObject({ firstDay: "2026-06-30", lastDay: "2026-07-07" });
  });

  test("a digest week is the sum of its days, and the weeks lose nothing between them", async () => {
    write("p1", "night", overnight());
    await reindex(db, { pricing });
    const digest = (week: string) =>
      buildWeeklyDigest(db, pricing, { week, today: "2026-07-20", audit: false });
    const daily = spendByDay(db);
    const inWeek = (day: string) => {
      const { start, end } = weekPeriod(day);
      return sum(
        daily.filter((d) => d.day >= start && d.day <= end),
        (d) => d.cost,
      );
    };
    const [before, after] = [digest("2026-07-05"), digest("2026-07-06")];
    for (const [d, day] of [
      [before, "2026-07-05"],
      [after, "2026-07-06"],
    ] as const) {
      expect(d.headline.cost.current).toBeCloseTo(inWeek(day), 9);
      expect(d.headline.sessions.current).toBe(1);
      expect(sum(d.projects, (p) => p.cost)).toBeCloseTo(d.headline.cost.current, 9);
      expect(sum(d.models, (m) => m.cost)).toBeCloseTo(d.headline.cost.current, 9);
      expect(d.cache.totalCost).toBeCloseTo(d.headline.cost.current, 9);
    }
    expect(after.headline.cost.prior).toBeCloseTo(before.headline.cost.current, 9);
    expect(before.cache.waste + after.cache.waste).toBeCloseTo(cacheSummary(db).waste, 9);
    // Activity stays whole on the day the session started.
    expect(before.reliability.turns).toBe(1);
    expect(after.reliability.turns).toBe(0);
  });

  test("weeks, months and totals count a session once, quiet days stay at zero", async () => {
    write("p1", "night", overnight());
    write("p2", "june", [promptEvent("u1", local(29, 12, 0, 6), "x"), call(local(2, 0, 5))]);
    await reindex(db, { pricing });
    const daily = spendByDay(db);
    const filled = fillDailyGaps(daily);
    expect(filled).toHaveLength(9); // June 29 … July 7
    expect(bucketSeries(filled, "week").map((w) => w.sessions)).toEqual([2, 1]);
    expect(bucketSeries(filled, "month").map((m) => m.sessions)).toEqual([1, 2]);
    expect(seriesTotal(daily, "sessions")).toBe(2);
    expect(seriesTotal(filled, "cost")).toBeCloseTo(portfolioSummary(db).cost, 9);
    // The average is that of the bars, not of the sessions: 2 + 1 over two weeks.
    expect(seriesAverage([2, 1], "sessions")).toBe(1.5);
  });

  test("the burn average describes the bars", () => {
    expect(seriesAverage([3, 3, 3, 3], "sessions")).toBe(3);
    expect(seriesAverage([1, 0, 0], "sessions")).toBe(0.3);
    expect(seriesAverage([100, 201], "sessions")).toBe(151);
    expect(seriesAverage([1, 0.5], "cost")).toBe(0.75);
    expect(seriesAverage([], "sessions")).toBe(0);
  });

  test("repeats a changed session and drops a deleted one with it", async () => {
    const path = write("p1", "s", overnight());
    await reindex(db, { pricing });
    write("p1", "s", [promptEvent("u1", local(9, 9), "go"), call(local(9, 9, 5))]);
    await reindex(db, { pricing });
    expect(spendByDay(db).map((d) => d.day)).toEqual(["2026-07-09"]);
    write("p1", "other", [promptEvent("u1", local(9, 9), "go"), call(local(9, 9, 5))]);
    rmSync(path);
    await reindex(db, { pricing });
    expect(db.query("SELECT COUNT(DISTINCT path) AS n FROM session_usage").get()).toEqual({ n: 1 });
  });

  test("a call copied into a second file counts on its day once", async () => {
    const shared = call(local(5, 12), { id: "shared" });
    write("p1", "parent", [promptEvent("u1", local(5, 11), "go"), shared]);
    write("p1", "copy", [
      promptEvent("u1", local(5, 11), "go"),
      shared,
      call(local(8, 12), { id: "mine" }),
    ]);
    await reindex(db, { pricing });
    const daily = spendByDay(db);
    expect(sum(daily, (d) => d.cost)).toBeCloseTo(portfolioSummary(db).cost, 9);
    expect(daily[0]?.cost).toBeCloseTo(daily[1]?.cost ?? 0, 9);
  });
});

test("one long prompt among short ones in an hour rules out a small-window model", async () => {
  // A subagent's prompt counts, and a repeated line of the same response does not add up.
  const long = assistantEvent({
    uuid: "long",
    timestamp: local(5, 10, 20),
    isSidechain: true,
    usage: { input_tokens: 1000, output_tokens: 5, cache_read_input_tokens: 299_000 },
  });
  const path = write("p1", "mixed", [
    promptEvent("u1", local(5, 10), "go"),
    ...Array.from({ length: 50 }, (_, i) => call(local(5, 10, 5), { id: `short${i}` })),
    long,
    long,
  ]);
  await reindex(db, { pricing });
  const table = {
    ...bundledPricing,
    "claude-haiku-5-5": { ...bundledPricing["claude-haiku-5-5"], maxInputTokens: 200_000 },
  } as typeof bundledPricing;
  const analysis = analyzeSession((await parseSessionFile(path)).events, pricing);
  for (const { summary } of [whatIfRepricing(db, table), sessionWhatIf(analysis, table)]) {
    expect(summary.excluded).toEqual([
      { model: "claude-haiku-5-5", window: 200_000, prompt: 300_000 },
    ]);
    expect(summary.bestModel).not.toBe("claude-haiku-5-5");
    expect(summary.fallbackAlternatives).toBe(true);
  }
});

describe("calls without a usable timestamp", () => {
  const hours = (events: SessionEvent[]) => analyzeSession(events, pricing).usageByHour;

  test("take the day of the event before them, else the session's first dated one", () => {
    const rows = hours([
      call("not a date"),
      promptEvent("u1", local(5, 10), "go"),
      call(local(5, 10, 5)),
      call(local(6, 11)),
      call("9999-12-31T00:00:00.000Z"),
    ]);
    expect(rows.map((r) => [r.day, r.hour, r.apiCalls])).toEqual([
      ["2026-07-05", 10, 2],
      ["2026-07-06", 11, 2],
    ]);
  });

  test("a session with no dates at all lands on its file's day, with all its money", async () => {
    const path = write("p1", "undated", [call(""), call("nope")]);
    const when = new Date(2026, 6, 15, 13);
    utimesSync(path, when, when);
    await reindex(db, { pricing });
    const daily = spendByDay(db);
    expect(daily.map((d) => d.day)).toEqual(["2026-07-15"]);
    expect(daily[0]?.cost).toBeCloseTo(portfolioSummary(db).cost, 9);
    expect(daily[0]?.cost).toBeGreaterThan(0);
  });
});

test("days are local ones, across a daylight-saving change too", async () => {
  // Berlin fell back on 2026-10-25 at 03:00: the day has 25 hours.
  const script = `
    import { analyzeSession } from ${JSON.stringify(join(import.meta.dir, "../../src/core/analyze.ts"))};
    const call = (id, timestamp) => ({ type: "assistant", uuid: id, timestamp, message: {
      id, role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 1 } } });
    const rows = analyzeSession([
      call("a", "2026-10-24T21:59:00Z"), call("b", "2026-10-24T22:01:00Z"),
      call("c", "2026-10-25T00:30:00Z"), call("d", "2026-10-25T01:30:00Z"),
      call("e", "2026-10-25T22:59:00Z"), call("f", "2026-10-25T23:01:00Z"),
    ], {}).usageByHour;
    console.log(JSON.stringify(rows.map((r) => [r.day, r.hour, r.apiCalls])));`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, TZ: "Europe/Berlin" },
    stdout: "pipe",
  });
  expect(JSON.parse(await new Response(child.stdout).text())).toEqual([
    ["2026-10-24", 23, 1],
    ["2026-10-25", 0, 1],
    ["2026-10-25", 2, 2],
    ["2026-10-25", 23, 1],
    ["2026-10-26", 0, 1],
  ]);
});
