import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/core/db.ts";
import { reindex } from "../../src/core/indexer.ts";
import {
  isIndexEmpty,
  knownProjectLabels,
  listAllSessions,
  listIndexedProjects,
  listIndexedSessions,
  resolveIndexedProject,
  searchSessions,
  sessionRowById,
} from "../../src/core/queries.ts";
import { tempClaudeDir } from "../helpers/claude-dir.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";
import { insertSession } from "../helpers/sessions.ts";

const fixture = fileURLToPath(new URL("../fixtures/sample-session.jsonl", import.meta.url));
let claude: ReturnType<typeof tempClaudeDir>;
let db: Database;

beforeAll(async () => {
  claude = tempClaudeDir("cc-analyzer-q");
  const content = await Bun.file(fixture).text();
  mkdirSync(join(claude.dir, "projects", "proj-a"), { recursive: true });
  writeFileSync(join(claude.dir, "projects", "proj-a", "s1.jsonl"), content);
  // A distinct second session (unique message/request ids): a byte-identical
  // copy would be cross-file de-duplicated by the indexer and count $0.
  writeFileSync(
    join(claude.dir, "projects", "proj-a", "s2.jsonl"),
    content.replaceAll('"msg_', '"s2-msg_').replaceAll('"req-', '"s2-req-'),
  );
  db = openDb(":memory:");
  await reindex(db, { pricing });
});

afterAll(() => {
  db.close();
  claude.cleanup();
});

describe("queries", () => {
  test("isIndexEmpty reflects contents", () => {
    expect(isIndexEmpty(db)).toBe(false);
    expect(isIndexEmpty(openDb(":memory:"))).toBe(true);
  });

  test("listIndexedProjects rolls up sessions, cost and tokens", () => {
    const projects = listIndexedProjects(db);
    expect(projects).toHaveLength(1);
    expect(projects[0]?.sessions).toBe(2);
    expect(projects[0]?.projectPath).toBe("/Users/dev/proj");
    expect(projects[0]?.cost).toBeGreaterThan(0);
    // 2 sessions × (io 123, cache 10000) from the fixture
    expect(projects[0]?.ioTokens).toBe(246);
    expect(projects[0]?.cacheTokens).toBe(20000);
  });

  test("listIndexedSessions returns per-session rows with token split", () => {
    const resolved = resolveIndexedProject(db, "proj-a");
    expect(resolved.status).toBe("found");
    const sessions = listIndexedSessions(db, resolved.status === "found" ? resolved.id : "proj-a");
    expect(sessions).toHaveLength(2);
    expect(sessions[0]?.turns).toBe(2);
    expect(typeof sessions[0]?.costEstimated).toBe("boolean");
    expect(sessions[0]?.ioTokens).toBe(123);
    expect(sessions[0]?.cacheTokens).toBe(10000);
  });

  test("listAllSessions returns every session with its project path", () => {
    const all = listAllSessions(db);
    expect(all).toHaveLength(2);
    expect(all[0]?.projectPath).toBe("/Users/dev/proj");
    expect(typeof all[0]?.costEstimated).toBe("boolean");
  });

  test("searchSessions matches on project path and returns project-tagged rows", () => {
    const hits = searchSessions(db, "dev/proj").sessions;
    expect(hits).toHaveLength(2);
    expect(hits[0]?.projectPath).toBe("/Users/dev/proj");
    expect(searchSessions(db, "no-such-session-xyz").total).toBe(0);
  });

  test("searchSessions honors the limit", () => {
    const { sessions, total } = searchSessions(db, "dev/proj", { limit: 1 });
    expect(sessions).toHaveLength(1);
    expect(total).toBe(2);
  });
});

test("searchSessions finds joined emoji and Persian words however they are typed", () => {
  const own = openDb(":memory:");
  insertSession(own, { path: "/p/a.jsonl", title: "👨\u200d👩\u200d👧 کتاب\u200cها" });
  insertSession(own, { path: "/p/b.jsonl", title: "other" });
  for (const q of ["👨\u200d👩\u200d👧", "👩", "کتاب\u200cها", "کتابها", "کتاب"])
    expect(searchSessions(own, q).sessions.map((r) => r.path)).toEqual(["/p/a.jsonl"]);
  own.close();
});

describe("sessionRowById resolution order", () => {
  function seed(rows: [string, string, string, number][]) {
    const d = openDb(":memory:");
    for (const [path, claudeDir, sessionId, mtime] of rows) {
      d.query(
        "INSERT INTO sessions (path, claude_dir, project_id, session_id, mtime_ms, size_bytes) VALUES (?, ?, 'p', ?, ?, 1)",
      ).run(path, claudeDir, sessionId, mtime);
    }
    return d;
  }

  test("live root beats archive root regardless of mtime", () => {
    const d = seed([
      ["/r/machines/m1/roots/x/projects/p/abc.jsonl", "/r/machines/m1/roots/x", "abc", 9],
      ["/home/.claude/projects/p/abc.jsonl", "/home/.claude", "abc", 1],
    ]);
    expect(sessionRowById(d, "abc")?.path).toBe("/home/.claude/projects/p/abc.jsonl");
  });

  test("basename match works with backslash separators and breaks ties by mtime", () => {
    const d = seed([
      ["C:\\u\\.claude\\projects\\p\\zzz.jsonl", "C:\\u\\.claude", "other", 1],
      ["/a/projects/p/zzz.jsonl", "/a", "other2", 5],
    ]);
    // No session_id match: falls to basename; newest mtime among exact basenames wins.
    expect(sessionRowById(d, "zzz")?.path).toBe("/a/projects/p/zzz.jsonl");
    const d2 = seed([["C:\\u\\projects\\p\\zzz.jsonl", "C:\\u", "o", 1]]);
    expect(sessionRowById(d2, "zzz")?.path).toBe("C:\\u\\projects\\p\\zzz.jsonl");
  });
});

describe("alias groups spanning Claude roots", () => {
  const ins = (d: Database, path: string, root: string, pid: string, alias: string | null) =>
    d
      .prepare(
        "INSERT INTO sessions (path, claude_dir, project_id, project_alias, project_path, session_id, mtime_ms, size_bytes) VALUES (?, ?, ?, ?, '/w/app', ?, 1, 1)",
      )
      .run(path, root, pid, alias, path);

  test("claudeDir is '' only when the group spans roots", () => {
    const d = openDb(":memory:");
    ins(d, "/a/1", "/a/.claude", "aaaaaaaa~al", "app");
    ins(d, "/b/1", "/b/.claude", "aaaaaaaa~al", "app");
    ins(d, "/c/1", "/c/.claude", "cccccccc~x", null);
    ins(d, "/c/2", "/c/.claude", "cccccccc~x", null);
    ins(d, "/d/1", "/a/.claude", "dddddddd~one", "solo");
    const byId = (rows: { projectId: string; claudeDir: string }[]) =>
      Object.fromEntries(rows.map((r) => [r.projectId, r.claudeDir]));
    const expected = {
      "aaaaaaaa~al": "",
      "cccccccc~x": "/c/.claude",
      "dddddddd~one": "/a/.claude",
    };
    expect(byId(listIndexedProjects(d))).toEqual(expected);
    expect(byId(knownProjectLabels(d))).toEqual(expected);
    d.close();
  });
});

test("last activity is the last event, not when the file was copied", () => {
  const copies = openDb(":memory:");
  // Archived copies: written newest-first, all at one later moment.
  const add = (id: string, end_time: string | null, mtime_ms: number) =>
    insertSession(copies, { path: `/a/${id}.jsonl`, session_id: id, end_time, mtime_ms });
  add("old", "2026-01-02T03:04:05.678Z", 3_000_000_000_000);
  add("new", "2026-05-01T00:00:00.000Z", 2_900_000_000_000);
  add("empty", null, 1_000);
  const ids = (rows: { sessionId: string | null }[]) => rows.map((r) => r.sessionId);
  expect(ids(listIndexedSessions(copies, "p1"))).toEqual(["new", "old", "empty"]);
  expect(ids(listAllSessions(copies))).toEqual(["new", "old", "empty"]);
  expect(ids(searchSessions(copies, "/p/one").sessions)).toEqual(["new", "old", "empty"]);
  expect(listAllSessions(copies)[1]?.mtimeMs).toBe(Date.parse("2026-01-02T03:04:05.678Z"));
  expect(listAllSessions(copies)[2]?.mtimeMs).toBe(1_000);
  expect(listIndexedProjects(copies)[0]?.lastActivityMs).toBe(Date.parse("2026-05-01T00:00:00Z"));
  copies.close();
});

describe("searchSessions: what matches", () => {
  const d = openDb(":memory:");
  const add = (path: string, row: Record<string, string | number | null>) =>
    insertSession(d, { path, session_id: path, project_path: "/w/app", ...row });
  add("/a.jsonl", { title: "bulkmatch number 7 in many", project_alias: "Shop Web" });
  add("/b.jsonl", { title: "bulkmatch number 8 in many" });
  add("/c.jsonl", { title: 'reach 100% of "all_users"', project_path: "/w/my app/x" });
  add("/d.jsonl", { title: "\u00dcbersicht", project_path: "/w/my/other-app" });
  add("/e.jsonl", { title: null, session_id: "3f2a-11", project_path: null });
  const found = (q: string, narrow?: string) =>
    searchSessions(d, q, { narrow })
      .sessions.map((s) => s.path)
      .sort();

  test("every word, in any order and any field", () => {
    expect(found("number many")).toEqual(["/a.jsonl", "/b.jsonl"]);
    expect(found("many  7 NUMBER")).toEqual(["/a.jsonl"]);
    expect(found("7 web w/app")).toEqual(["/a.jsonl"]);
    expect(found("number nowhere")).toEqual([]);
    expect(found("shop web")).toEqual(["/a.jsonl"]);
    expect(found("3f2a")).toEqual(["/e.jsonl"]);
  });

  test("wildcards, quotes and accents are what was typed", () => {
    expect(found("%")).toEqual(["/c.jsonl"]);
    expect(found("_")).toEqual(["/c.jsonl"]);
    expect(found("*")).toEqual([]);
    expect(found('"all_users"')).toEqual(["/c.jsonl"]);
    expect(found("\u00fcbersicht")).toEqual(["/d.jsonl"]);
    expect(found("u\u0308ber")).toEqual(["/d.jsonl"]);
  });

  test("a typed path with a space is that path", () => {
    expect(found("/w/my app")).toEqual(["/c.jsonl"]);
    // Not a path any project has: words again.
    expect(found("/w/my other")).toEqual(["/d.jsonl"]);
  });

  test("narrowing looks at every match, not only at those listed", () => {
    const narrowed = searchSessions(d, "bulkmatch", { limit: 1, narrow: "7 " });
    expect(narrowed.sessions.map((s) => s.path)).toEqual(["/a.jsonl"]);
    expect(narrowed.total).toBe(1);
    expect(found("bulkmatch", "web")).toEqual(["/a.jsonl"]);
    expect(found("bulkmatch", "  ")).toHaveLength(2);
  });

  test("nothing typed matches nothing, and a row can be left out of the total", () => {
    expect(searchSessions(d, " ").total).toBe(0);
    expect(searchSessions(d, "shop web", { exceptPath: "/a.jsonl" }).total).toBe(0);
    expect(searchSessions(d, Array.from({ length: 5000 }, (_, i) => `w${i}`).join(" ")).total).toBe(
      0,
    );
  });
});
