import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { openDb } from "../../src/core/db.ts";
import {
  cacheSummary,
  cacheVerdict,
  cacheWasteByProject,
  cacheWasteBySession,
  contextTax,
} from "../../src/core/stats.ts";
import { insertSession } from "../helpers/sessions.ts";

interface Row {
  path: string;
  project: string;
  projectPath: string;
  write: number; // cache-write tokens (5m bucket)
  read: number; // cache-read tokens
  costWrite: number;
}

function insert(db: Database, r: Row): void {
  insertSession(db, {
    path: r.path,
    project_id: r.project,
    project_path: r.projectPath,
    cache_write_5m: r.write,
    cache_read: r.read,
    cost_cache_write: r.costWrite,
    cost_cache_read: 0.1,
    cost_input: 1,
    cost_output: 1,
    cost_total: r.costWrite + 2.1,
  });
}

let db: Database;

beforeAll(() => {
  db = openDb(":memory:");
  // leaky project: wrote 1000, read back 100 (ratio 0.1) → waste ≈ 0.9 × $10 = $9
  insert(db, {
    path: "leaky-1",
    project: "p-leaky",
    projectPath: "/p/leaky",
    write: 1000,
    read: 100,
    costWrite: 10,
  });
  // efficient project: wrote 1000, read 3000 (ratio 3) → fully amortized, waste $0
  insert(db, {
    path: "eff-1",
    project: "p-eff",
    projectPath: "/p/eff",
    write: 1000,
    read: 3000,
    costWrite: 10,
  });
  // mixed project: one wasteful + one efficient session. Aggregate ratio 2.0 looks
  // "efficient", but per-session-then-sum still surfaces the $5 leak.
  insert(db, {
    path: "mix-1",
    project: "p-mix",
    projectPath: "/p/mix",
    write: 500,
    read: 0,
    costWrite: 5,
  });
  insert(db, {
    path: "mix-2",
    project: "p-mix",
    projectPath: "/p/mix",
    write: 500,
    read: 2000,
    costWrite: 5,
  });
  // no-cache project: never wrote to cache → excluded from the hit-list
  insert(db, {
    path: "none-1",
    project: "p-none",
    projectPath: "/p/none",
    write: 0,
    read: 0,
    costWrite: 0,
  });
});

describe("cacheVerdict", () => {
  const verdict = (
    ratio: number,
    over: { waste?: number; rewrites?: number; sessions?: number } = {},
  ) => cacheVerdict({ ratio, writeCost: 10, waste: 0, rewrites: 0, ...over });

  test("thresholds on the read:write ratio", () => {
    expect(verdict(3)).toBe("efficient");
    expect(verdict(2)).toBe("efficient");
    expect(verdict(1.5)).toBe("ok");
    expect(verdict(1)).toBe("ok");
    expect(verdict(0.5)).toBe("leaky");
    expect(verdict(0)).toBe("leaky");
  });

  test("a high ratio does not hide wasted writes or rewrites", () => {
    expect(verdict(8, { waste: 2, rewrites: 4 })).toBe("leaky");
    expect(verdict(8, { waste: 0.5 })).toBe("ok");
    expect(verdict(8, { waste: 0.01, rewrites: 1 })).toBe("ok");
    // One rewrite in a project of 50 sessions is not a verdict on the project.
    expect(verdict(8, { waste: 0.01, rewrites: 1, sessions: 50 })).toBe("efficient");
  });

  test("too few cache writes get no verdict", () => {
    const small = (writeCost: number) =>
      cacheVerdict({ ratio: 0, writeCost, waste: writeCost, rewrites: 0 });
    expect(small(0)).toBe("unrated");
    expect(small(0.0023)).toBe("unrated");
    expect(small(0.5)).toBe("leaky");
  });
});

describe("cacheWasteByProject", () => {
  test("ranks by wasted write $, excludes no-cache projects", () => {
    const rows = cacheWasteByProject(db);
    expect(rows.map((r) => r.projectId)).toEqual(["p-leaky", "p-mix", "p-eff"]);
    expect(rows.find((r) => r.projectId === "p-none")).toBeUndefined();
  });

  test("waste and ratio are computed correctly", () => {
    const byId = Object.fromEntries(cacheWasteByProject(db).map((r) => [r.projectId, r]));
    expect(byId["p-leaky"]?.waste).toBeCloseTo(9, 5);
    expect(byId["p-leaky"]?.ratio).toBeCloseTo(0.1, 5);
    expect(byId["p-eff"]?.waste).toBeCloseTo(0, 5);
    expect(byId["p-eff"]?.ratio).toBeCloseTo(3, 5);
    // per-session-then-sum: aggregate ratio is 2.0 but $5 still leaked
    expect(byId["p-mix"]?.ratio).toBeCloseTo(2, 5);
    expect(byId["p-mix"]?.waste).toBeCloseTo(5, 5);
  });
});

describe("cacheWasteBySession", () => {
  test("ranks a project's sessions, wasteful first", () => {
    const rows = cacheWasteBySession(db, "p-mix");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.sessionId).toBe("mix-1");
    expect(rows[0]?.waste).toBeCloseTo(5, 5);
    expect(rows[1]?.waste).toBeCloseTo(0, 5);
  });
});

describe("cacheSummary", () => {
  test("sums cache write cost and total waste across the portfolio", () => {
    const s = cacheSummary(db);
    expect(s.writeCost).toBeCloseTo(30, 5); // 10 + 10 + 5 + 5
    expect(s.waste).toBeCloseTo(14, 5); // 9 + 0 + 5 + 0
    expect(s.totalCost).toBeGreaterThan(0);
  });
});

describe("contextTax project cut", () => {
  test("keeps a many-session project that one-off projects would crowd out", () => {
    const d = openDb(":memory:");
    for (let i = 0; i < 8; i++) {
      insertSession(d, { path: `/h${i}`, project_id: "heavy", first_prompt_tokens: 60_000 });
    }
    for (let i = 0; i < 30; i++) {
      insertSession(d, { path: `/o${i}`, project_id: `one${i}`, first_prompt_tokens: 70_000 });
    }
    const rows = contextTax(d).byProject;
    expect(rows).toHaveLength(30);
    expect(rows.some((r) => r.projectId === "heavy")).toBe(true);
    d.close();
  });
});
