import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeSession } from "../../src/core/analyze.ts";
import { setClaudeRootsOverride } from "../../src/core/claude-roots.ts";
import { openDb } from "../../src/core/db.ts";
import { reindexWarnings } from "../../src/core/index-refresh.ts";
import { inspectIndexStatus } from "../../src/core/index-status.ts";
import { reindex } from "../../src/core/indexer.ts";
import { type TempStateDir, tempStateDir } from "../helpers/claude-dir.ts";
import { assistantEvent, clock } from "../helpers/events.ts";
import { samplePricing } from "../helpers/pricing.ts";
import { usageMismatches } from "../helpers/sessions.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/sample-session.jsonl", import.meta.url));

let work: string;
let state: TempStateDir;
let db: Database;
let savedClaude: string | undefined;

function seed(root: string, mtimeSec: number): string {
  const dir = join(root, "projects", "-Users-me-proj");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "sess.jsonl");
  cpSync(FIXTURE, file);
  utimesSync(file, mtimeSec, mtimeSec);
  return file;
}

beforeEach(() => {
  savedClaude = process.env.CC_ANALYZER_CLAUDE_DIR;
  work = mkdtempSync(join(tmpdir(), "cc-ledger-atomic-"));
  state = tempStateDir("cc-ledger-atomic-state");
  db = openDb(":memory:");
});

afterEach(() => {
  setClaudeRootsOverride(null);
  if (savedClaude === undefined) delete process.env.CC_ANALYZER_CLAUDE_DIR;
  else process.env.CC_ANALYZER_CLAUDE_DIR = savedClaude;
  db.close();
  state.cleanup();
  rmSync(work, { recursive: true, force: true });
});

const ledgerSize = () =>
  (db.query("SELECT COUNT(*) AS n FROM usage_keys").get() as { n: number }).n;

test("an interrupted --rebuild leaves the ledger intact (DELETE is inside the transaction)", async () => {
  const root = join(work, "a");
  seed(root, 1_000);
  setClaudeRootsOverride([root]);
  await reindex(db, { pricing: samplePricing, concurrency: 1 });
  const before = ledgerSize();
  expect(before).toBeGreaterThan(0);

  const failing = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") {
        return (sql: string) => {
          if (sql.startsWith("INSERT OR REPLACE INTO meta")) throw new Error("interrupted");
          return target.query(sql);
        };
      }
      const v = Reflect.get(target, prop);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  await expect(
    reindex(failing, { pricing: samplePricing, concurrency: 1, rebuild: true }),
  ).rejects.toThrow("interrupted");
  expect(ledgerSize()).toBe(before);
});

test("a failed analysis releases its claims and owes its siblings a re-analysis", async () => {
  const a = join(work, "a");
  const b = join(work, "b");
  seed(a, 1_000); // older: analyzed (and failing) first
  seed(b, 2_000);
  setClaudeRootsOverride([a, b]);
  let first = true;
  const flaky = new Proxy(samplePricing, {
    get(target, prop, recv) {
      if (first && typeof prop === "string" && prop.startsWith("claude")) {
        first = false;
        throw new Error("boom");
      }
      return Reflect.get(target, prop, recv);
    },
  });
  await reindex(db, { pricing: flaky, concurrency: 1 });
  const rows = db.query("SELECT path, api_calls FROM sessions").all() as {
    path: string;
    api_calls: number;
  }[];
  // Exactly one row survived and it counted the calls (claims were released).
  expect(rows).toHaveLength(1);
  expect(rows[0]?.api_calls).toBeGreaterThan(0);
  // The failed file's session is owed a re-analysis.
  expect((db.query("SELECT COUNT(*) AS n FROM reanalyze_keys").get() as { n: number }).n).toBe(1);

  // Next run (healthy): both copies index; total calls are single-counted.
  await reindex(db, { pricing: samplePricing, concurrency: 1 });
  const total = db.query("SELECT SUM(api_calls) AS n FROM sessions").get() as { n: number };
  const keys = ledgerSize();
  expect(total.n).toBe(keys);
});

const at = clock(2026, 7, 1);
/** Two calls in one hour whose values are not what Claude Code writes. */
const oddCalls = (model: (i: number) => unknown, usage: Record<string, unknown>) =>
  [0, 1].map((i) =>
    assistantEvent({ uuid: `odd${i}`, timestamp: at(i), model: model(i) as string, usage }),
  );
const ODD = {
  "names that are one name in SQLite": oddCalls((i) => String.fromCharCode(0xd800 + i), {
    input_tokens: 1,
    output_tokens: 1,
  }),
  "counts whose sum overflows": oddCalls(() => "claude-opus-4-7", {
    output_tokens: 1,
    cache_read_input_tokens: 1.7e308,
    cache_creation_input_tokens: 1.7e308,
  }),
  "negative counts": oddCalls(() => "claude-opus-4-7", { input_tokens: -5, output_tokens: -1 }),
  "a model that is no string": oddCalls((i) => ({ i }), { input_tokens: 1, output_tokens: 1 }),
};

for (const [what, events] of Object.entries(ODD)) {
  test(`${what}: indexed like any other session, and every surface agrees`, async () => {
    const root = join(work, "a");
    const good = seed(root, 1_000);
    const odd = join(good, "..", "odd.jsonl");
    writeFileSync(odd, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
    setClaudeRootsOverride([root]);
    const result = await reindex(db, { pricing: samplePricing });
    expect(result).toMatchObject({ indexed: 2, failed: [] });
    expect((await inspectIndexStatus(db)).stale).toBe(false);
    expect(usageMismatches(db)).toEqual([]);
    const row = db.query("SELECT * FROM sessions WHERE path = ?").get(odd) as Record<
      string,
      number
    >;
    const { totals } = analyzeSession(events, samplePricing);
    expect(row).toMatchObject({
      api_calls: 2,
      cost_total: totals.cost.total,
      input_tokens: totals.tokens.inputTokens,
      cache_read: totals.tokens.cacheReadTokens,
    });
    expect(Number.isFinite(row.cost_total)).toBe(true);
    expect(row.cost_total).toBeGreaterThanOrEqual(0);
  });
}

/** The database refuses `path`'s usage rows, after its `sessions` row went in. */
const refuse = (path: string) =>
  db.exec(
    `CREATE TRIGGER refuse BEFORE INSERT ON session_usage WHEN NEW.path = '${path}'
      BEGIN SELECT RAISE(ABORT, 'refused'); END`,
  );
const grow = (file: string, id: string, mtimeSec: number) => {
  const line = JSON.stringify(assistantEvent({ uuid: id, timestamp: at(5) }));
  writeFileSync(file, `${readFileSync(file, "utf8").trimEnd()}\n${line}\n`);
  utimesSync(file, mtimeSec, mtimeSec);
};
const calls = () =>
  db.query("SELECT path, api_calls AS n FROM sessions ORDER BY path").all() as {
    path: string;
    n: number;
  }[];

test("a row the database refuses is named, keeps its old numbers and stops nobody else", async () => {
  const bad = seed(join(work, "a"), 1_000);
  const other = seed(join(work, "b"), 1_000);
  setClaudeRootsOverride([join(work, "a"), join(work, "b")]);
  // Its own calls, so the two share nothing but the session key.
  writeFileSync(other, readFileSync(other, "utf8").replaceAll('"msg_', '"other_'));
  await reindex(db, { pricing: samplePricing });
  const before = calls();
  const claims = () => db.query("SELECT key FROM usage_keys WHERE path = ? ORDER BY key").all(bad);
  const claimsBefore = claims();

  grow(bad, "new1", 2_000);
  grow(other, "new2", 2_000);
  refuse(bad);
  const result = await reindex(db, { pricing: samplePricing });
  expect(result).toMatchObject({ indexed: 1, failed: [{ path: bad, message: "refused" }] });
  expect(reindexWarnings(result).join("\n")).toContain(bad);
  expect(calls()).toEqual(before.map((r) => (r.path === bad ? r : { ...r, n: r.n + 1 })));
  expect(claims()).toEqual(claimsBefore);
  expect(usageMismatches(db)).toEqual([]);
  // Still pending, as `index` will try it again.
  expect((await inspectIndexStatus(db)).stale).toBe(true);

  db.exec("DROP TRIGGER refuse");
  while ((await inspectIndexStatus(db)).stale) await reindex(db, { pricing: samplePricing });
  expect(calls()).toEqual(before.map((r) => ({ ...r, n: r.n + 1 })));
  expect(ledgerSize()).toBe(calls().reduce((sum, r) => sum + r.n, 0));
});

test("calls a refused file had claimed go to the file that also holds them", async () => {
  // A continuation under another session id: nothing but the claims links them.
  const bad = seed(join(work, "a"), 1_000);
  const copy = join(bad, "..", "continued.jsonl");
  cpSync(FIXTURE, copy);
  setClaudeRootsOverride([join(work, "a")]);
  refuse(bad);
  for (const rebuild of [false, true]) {
    const result = await reindex(db, { pricing: samplePricing, concurrency: 1, rebuild });
    expect(result.failed.map((f) => f.path)).toEqual([bad]);
    expect(calls()).toEqual([{ path: copy, n: ledgerSize() }]);
    expect(ledgerSize()).toBeGreaterThan(0);
  }
});

test("a failure that is not about one row still stops the run and changes nothing", async () => {
  seed(join(work, "a"), 1_000);
  setClaudeRootsOverride([join(work, "a")]);
  const full = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") {
        return (sql: string) => {
          if (!sql.startsWith("INSERT INTO session_usage")) return target.query(sql);
          const run = () => {
            throw Object.assign(new Error("disk is full"), { code: "SQLITE_FULL" });
          };
          return { run };
        };
      }
      const v = Reflect.get(target, prop);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  await expect(reindex(full, { pricing: samplePricing })).rejects.toThrow("disk is full");
  expect(calls()).toEqual([]);
});
