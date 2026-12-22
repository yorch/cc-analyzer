import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  indexErrorMessage,
  openDb,
  readSchemaVersion,
  replaceIfDamaged,
  SCHEMA_VERSION,
} from "../../src/core/db.ts";
import { loadPricing } from "../../src/core/pricing-source.ts";
import { acquireLock, tryLock, writeStateFile } from "../../src/core/state-files.ts";
import { setTelemetryEnabled, telemetryStatus } from "../../src/core/telemetry.ts";
import { type TempStateDir, tempStateDir } from "../helpers/claude-dir.ts";
import { damageTable } from "../helpers/damage.ts";

setDefaultTimeout(20_000);

const src = (file: string) => fileURLToPath(new URL(`../../src/core/${file}`, import.meta.url));
const posix = process.platform !== "win32";
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

let state: TempStateDir;
let index: string;

beforeEach(() => {
  state = tempStateDir("cc-state-files");
  index = join(state.dir, "index.db");
});
afterEach(() => state.cleanup());

/** Run a snippet in a fresh bun process that can import from src/core. */
function child(code: string) {
  return Bun.spawn([process.execPath, "-e", code], {
    env: { ...process.env, CC_ANALYZER_STATE_DIR: state.dir },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("locks", () => {
  test("exclude a second holder until released, and tell the waiter once", async () => {
    const path = join(state.dir, "x.lock");
    const release = tryLock(path);
    expect(release).toBeDefined();
    expect(tryLock(path)).toBeUndefined();
    let waits = 0;
    expect(await acquireLock(path, 250, () => waits++)).toBeUndefined();
    expect(waits).toBe(1);
    release?.();
    const again = await acquireLock(path, 0);
    expect(again).toBeDefined();
    again?.();
  });

  test("a killed holder leaves nothing to clean up", async () => {
    const path = join(state.dir, "x.lock");
    const holder = child(
      `const { tryLock } = await import(${JSON.stringify(src("state-files.ts"))});
       if (!tryLock(${JSON.stringify(path)})) process.exit(3);
       console.log("held");
       await Bun.sleep(60_000);`,
    );
    const reader = holder.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
    expect(tryLock(path)).toBeUndefined();
    holder.kill("SIGKILL");
    await holder.exited;
    const release = tryLock(path, 2000);
    expect(release).toBeDefined();
    release?.();
  });
});

describe("private, atomic state files", () => {
  test.if(posix)("the index, its WAL files, and settings are readable by the owner only", () => {
    const previous = process.umask(0o022);
    try {
      const db = openDb(index);
      writeStateFile(join(state.dir, "prefs.json"), "{}");
      expect(mode(index)).toBe("600");
      for (const f of ["index.db-wal", "index.db-shm"]) {
        if (existsSync(join(state.dir, f))) expect(mode(join(state.dir, f))).toBe("600");
      }
      expect(mode(join(state.dir, "prefs.json"))).toBe("600");
      db.close();
    } finally {
      process.umask(previous);
    }
  });

  test.if(posix)(
    "a new state dir is 0700; a loose index from an older version is tightened",
    () => {
      const nested = join(state.dir, "nested");
      process.env.CC_ANALYZER_STATE_DIR = nested;
      openDb(join(nested, "index.db")).close();
      expect(mode(nested)).toBe("700");
      chmodSync(join(nested, "index.db"), 0o644);
      openDb(join(nested, "index.db")).close();
      expect(mode(join(nested, "index.db"))).toBe("600");
      process.env.CC_ANALYZER_STATE_DIR = state.dir;
    },
  );

  test.if(posix)("an existing directory the user chose keeps its mode", () => {
    chmodSync(state.dir, 0o755);
    openDb(index).close();
    expect(mode(state.dir)).toBe("755");
  });

  test.if(posix)(
    "the pricing cache and its retry stamp are private and replaced whole",
    async () => {
      const cache = join(state.dir, "pricing.json");
      const retry = join(state.dir, "pricing-retry");
      for (const path of [cache, retry]) {
        writeFileSync(path, "left by an older version");
        chmodSync(path, 0o644);
      }
      const entry = { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
      const ok = async () => Response.json({ "claude-opus-5": entry });
      expect((await loadPricing({ force: true, fetchImpl: ok })).source).toBe("remote");
      const down = async () => new Response("", { status: 503 });
      expect((await loadPricing({ force: true, fetchImpl: down })).source).toBe("cache");
      expect(mode(cache)).toBe("600");
      expect(mode(retry)).toBe("600");
      expect(readdirSync(state.dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    },
  );

  test("a failed write keeps the old file and leaves no temp file", () => {
    const path = join(state.dir, "prefs.json");
    writeStateFile(path, "old");
    // The rename cannot replace a directory.
    const dir = join(state.dir, "taken");
    writeStateFile(join(dir, "inner"), "x");
    expect(() => writeStateFile(dir, "new")).toThrow();
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(readdirSync(state.dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("a damaged telemetry.json never re-enables what may have been an opt-out", () => {
    const saved = { ...process.env };
    for (const k of ["CC_ANALYZER_TELEMETRY", "DO_NOT_TRACK", "CI"]) delete process.env[k];
    try {
      expect(telemetryStatus().enabled).toBe(true);
      writeFileSync(join(state.dir, "telemetry.json"), '{"enabled": fal');
      expect(telemetryStatus().enabled).toBe(false);
      setTelemetryEnabled(true);
      expect(telemetryStatus().enabled).toBe(true);
    } finally {
      for (const k of ["CC_ANALYZER_TELEMETRY", "DO_NOT_TRACK", "CI"]) {
        if (saved[k] !== undefined) process.env[k] = saved[k];
      }
    }
  });
});

describe("openDb", () => {
  const sessions = (db: Database) =>
    (db.query("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;

  test("waits for a concurrent writer instead of failing at once", () => {
    const db = openDb(index);
    expect((db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(5000);
    db.close();
  });

  test("many processes can create the index at the same moment", async () => {
    const code = `const { openDb } = await import(${JSON.stringify(src("db.ts"))});
      const db = openDb(${JSON.stringify(index)});
      db.query("SELECT COUNT(*) FROM reanalyze_keys").get(); db.close();`;
    const children = Array.from({ length: 8 }, () => child(code));
    const results = await Promise.all(
      children.map(async (c) => ({
        code: await c.exited,
        err: await new Response(c.stderr).text(),
      })),
    );
    expect(results).toEqual(children.map(() => ({ code: 0, err: "" })));
  });

  test("a schema change drops the old rows and stamps the new version", () => {
    let db = openDb(index);
    db.exec("INSERT INTO sessions (path, claude_dir, project_id) VALUES ('p', 'c', 'i')");
    db.exec("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
    db.close();
    db = openDb(index);
    expect(sessions(db)).toBe(0);
    expect(readSchemaVersion(db)).toBe(SCHEMA_VERSION);
    db.close();
  });

  test("a damaged index is set aside and replaced, with a note", () => {
    writeFileSync(index, "this is not a database, just some text that is long enough".repeat(40));
    const notes: string[] = [];
    const db = openDb(index, (line) => notes.push(line));
    expect(sessions(db)).toBe(0);
    db.close();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`${index}.corrupt`);
    expect(readFileSync(`${index}.corrupt`, "utf8")).toStartWith("this is not a database");
  });

  test("damage past the first pages is confirmed by SQLite before anything is moved", () => {
    const notes: string[] = [];
    const warn = (line: string) => notes.push(line);
    let db = openDb(index);
    db.exec("INSERT INTO sessions (path, claude_dir, project_id) VALUES ('p', 'c', 'i')");
    expect(replaceIfDamaged(db, warn)).toBeUndefined();
    expect(sessions(db)).toBe(1); // still open
    // A locked file is not a damaged one.
    db.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;");
    const blocked = new Database(index);
    expect(() => replaceIfDamaged(blocked, warn)).toThrow("database is locked");
    expect(indexErrorMessage(new Error("database is locked"), index)).toBe("database is locked");
    blocked.close();
    db.exec("COMMIT");
    db.close();

    damageTable(index, "sessions");
    db = openDb(index, warn); // opening it does not meet the damage
    expect(notes).toEqual([]);
    let error: unknown;
    try {
      db.query("SELECT title FROM sessions").all();
    } catch (e) {
      error = e;
    }
    expect(indexErrorMessage(error, index)).toContain(index);

    // While another process is indexing the file stays where it is.
    const held = tryLock(`${index}.lock`);
    expect(() => replaceIfDamaged(db, warn)).toThrow("integrity check failed");
    held?.();
    expect(existsSync(`${index}.corrupt`)).toBe(false);

    const fresh = replaceIfDamaged(openDb(index, warn), warn) as Database;
    expect(sessions(fresh)).toBe(0);
    expect(replaceIfDamaged(fresh, warn)).toBeUndefined();
    fresh.close();
    expect(notes).toHaveLength(1);
    expect(readFileSync(`${index}.corrupt`).includes(Buffer.alloc(4096, 0xaa))).toBe(true);
  }, 15_000);
});
