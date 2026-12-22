import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ClaudeRoot, rootSlug } from "../../src/core/claude-roots.ts";
import { openDb } from "../../src/core/db.ts";
import { reindexWarnings } from "../../src/core/index-refresh.ts";
import { inspectIndexStatus } from "../../src/core/index-status.ts";
import { reindex } from "../../src/core/indexer.ts";
import { prefsConfigPath } from "../../src/core/paths.ts";
import { tryLock } from "../../src/core/state-files.ts";
import { type TempStateDir, tempStateDir } from "../helpers/claude-dir.ts";
import { samplePricing } from "../helpers/pricing.ts";

setDefaultTimeout(20_000);

const SAMPLE = readFileSync(
  fileURLToPath(new URL("../fixtures/sample-session.jsonl", import.meta.url)),
  "utf8",
);
const src = (file: string) => fileURLToPath(new URL(`../../src/core/${file}`, import.meta.url));

let work: string;
let state: TempStateDir;
let index: string;
let db: Database;
let root: ClaudeRoot;

/** A session with its own message ids, so every session's calls are distinct. */
function put(name: string, ids = name, project = "-Users-me-proj"): string {
  const dir = join(root.path, "projects", project);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.jsonl`);
  writeFileSync(
    file,
    SAMPLE.replaceAll('"msg_', `"msg_${ids}_`).replaceAll('"req-', `"req-${ids}-`),
  );
  return file;
}

const count = (sql: string) => (db.query(sql).get() as { n: number }).n;
const counted = () => count("SELECT COALESCE(SUM(api_calls), 0) AS n FROM sessions");
const ledger = () => count("SELECT COUNT(*) AS n FROM usage_keys");
const run = (opts = {}) => reindex(db, { pricing: samplePricing, roots: [root], ...opts });

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "cc-index-conc-"));
  state = tempStateDir("cc-index-conc-state");
  index = join(state.dir, "index.db");
  const path = join(work, "claude");
  root = { path, slug: rootSlug(path), source: "default" };
  db = openDb(index);
});
afterEach(() => {
  db.close();
  state.cleanup();
  rmSync(work, { recursive: true, force: true });
});

test("a run that loses the race to another process re-plans instead of overwriting its claims", async () => {
  put("one");
  await run();
  put("two");
  let raced = false;
  // Another process indexes the new session and commits while this rebuild is
  // still analyzing. It does not wait for the lock (as after a wait timeout).
  await run({
    rebuild: true,
    concurrency: 1,
    onProgress: () => {
      if (raced) return;
      raced = true;
      put("three");
      const other = Bun.spawnSync([
        process.execPath,
        "-e",
        `const { openDb } = await import(${JSON.stringify(src("db.ts"))});
         const { reindex } = await import(${JSON.stringify(src("indexer.ts"))});
         const db = openDb(${JSON.stringify(index)});
         const r = await reindex(db, { roots: [${JSON.stringify(root)}], lockWaitMs: 0,
           pricing: ${JSON.stringify(samplePricing)} });
         if (r.indexed !== 2) process.exit(9);`,
      ]);
      expect(other.stderr.toString()).toBe("");
      expect(other.exitCode).toBe(0);
    },
  });
  expect(raced).toBe(true);
  expect(count("SELECT COUNT(*) AS n FROM sessions")).toBe(3);
  expect(ledger()).toBe(counted());
  // The damage this used to do: a copy of the raced session counted again.
  const before = counted();
  put("four", "three");
  await run();
  expect(counted()).toBe(before);
});

test("a second run waits for the first and says so; a stuck holder only delays it", async () => {
  put("one");
  const release = tryLock(`${index}.lock`);
  let waits = 0;
  const waiting = run({ onWait: () => waits++ });
  await Bun.sleep(150);
  expect(waits).toBe(1);
  expect(count("SELECT COUNT(*) AS n FROM sessions")).toBe(0);
  release?.();
  expect((await waiting).indexed).toBe(1);

  put("two");
  const stuck = tryLock(`${index}.lock`);
  expect((await run({ lockWaitMs: 150 })).indexed).toBe(1);
  // Reading never needed the lock.
  expect((await inspectIndexStatus(db, Date.now(), [root])).stale).toBe(false);
  stuck?.();
});

test("concurrent runs over one index settle on one ledger", async () => {
  for (let i = 0; i < 6; i++) put(`s${i}`, `m${i % 4}`);
  const others = [openDb(index), openDb(index)];
  try {
    await Promise.all(
      [db, ...others].map((conn, i) =>
        reindex(conn, {
          pricing: samplePricing,
          roots: [root],
          lockWaitMs: 0,
          concurrency: i + 1,
          rebuild: i === 1,
        }),
      ),
    );
  } finally {
    for (const o of others) o.close();
  }
  expect(count("SELECT COUNT(*) AS n FROM sessions")).toBe(6);
  expect(ledger()).toBe(counted());
});

test("damaged settings stop indexing rather than drop the configured roots' rows", async () => {
  put("one");
  await run();
  writeFileSync(prefsConfigPath(), '{"claudeDirs": ["/some');
  await expect(reindex(db, { pricing: samplePricing })).rejects.toThrow("Refusing to index");
  expect(count("SELECT COUNT(*) AS n FROM sessions")).toBe(1);
});

test("sessions that fail to index are named with the reason", async () => {
  const file = put("one");
  put("two");
  const boom = new Proxy(samplePricing, {
    get(target, prop, recv) {
      if (String(prop).startsWith("claude")) throw new Error("boom");
      return Reflect.get(target, prop, recv);
    },
  });
  const result = await run({ pricing: boom });
  expect(result.indexed).toBe(0);
  expect(result.failed.map((f) => f.path)).toContain(file);
  const text = reindexWarnings(result).join("\n");
  expect(text).toContain("2 session(s) could not be indexed");
  expect(text).toContain(`${file}: boom`);
});

test.skipIf(process.getuid?.() === 0)(
  "an unlistable project directory keeps its rows, in index and --check alike",
  async () => {
    put("one");
    put("two", "two", "-Users-me-other");
    const orphanDir = join(root.path, "projects", "-Users-me-other", "gone", "subagents");
    mkdirSync(orphanDir, { recursive: true });
    cpSync(put("tmp", "sub"), join(orphanDir, "agent-a.jsonl"));
    await run();
    const rows = count("SELECT COUNT(*) AS n FROM sessions");
    const total = counted();
    const dir = join(root.path, "projects", "-Users-me-proj");
    chmodSync(dir, 0o000);
    chmodSync(orphanDir, 0o000);
    try {
      expect(await inspectIndexStatus(db, Date.now(), [root])).toMatchObject({ deleted: 0 });
      const result = await run();
      expect(result.deleted).toBe(0);
      expect(result.unreadable.sort()).toEqual([
        join(root.path, "projects", "-Users-me-other", "gone.jsonl"),
        `${dir}/`,
      ]);
      expect(count("SELECT COUNT(*) AS n FROM sessions")).toBe(rows);
      // A rebuild keeps them too.
      expect((await run({ rebuild: true })).deleted).toBe(0);
      expect(counted()).toBe(total);
      expect(ledger()).toBe(total);
    } finally {
      chmodSync(dir, 0o755);
      chmodSync(orphanDir, 0o755);
    }
    // Really deleted now: pruned as before.
    rmSync(dir, { recursive: true });
    expect((await run()).deleted).toBeGreaterThan(0);
  },
);
