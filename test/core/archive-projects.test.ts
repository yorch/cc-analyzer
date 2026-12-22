import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  archiveSessions,
  keepArchiveMachine,
  listArchiveRoots,
  setProjectAlias,
} from "../../src/core/archive.ts";
import { type ClaudeRoot, rootSlug } from "../../src/core/claude-roots.ts";
import { openDb } from "../../src/core/db.ts";
import { findProject, listProjects } from "../../src/core/discover.ts";
import { inspectIndexStatus } from "../../src/core/index-status.ts";
import { reindex } from "../../src/core/indexer.ts";
import { prefsConfigPath } from "../../src/core/paths.ts";
import {
  readStoredArchiveMachineId,
  setArchiveDuringIndex,
  setArchiveMachineId,
  setArchivePath,
} from "../../src/core/prefs.ts";
import {
  indexedProjectForPath,
  knownProjectLabels,
  listIndexedProjects,
  resolveIndexedProject,
} from "../../src/core/queries.ts";
import { singleLine } from "../../src/core/terminal-text.ts";
import { type TempStateDir, tempStateDir } from "../helpers/claude-dir.ts";
import { samplePricing } from "../helpers/pricing.ts";

setDefaultTimeout(30_000);

const SAMPLE = readFileSync(
  fileURLToPath(new URL("../fixtures/sample-session.jsonl", import.meta.url)),
  "utf8",
);
const PROJECT = "-Users-dev-proj";
/** The working directory the fixture records. */
const CWD = "/Users/dev/proj";
const DESK = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

let work: string;
let state: TempStateDir;
let repo: string;
let root: ClaudeRoot;
let db: Database;

const rootAt = (name: string): ClaudeRoot => {
  const path = join(work, name);
  return { path, slug: rootSlug(path), source: "default" };
};
const put = (name: string, at = root) => {
  const dir = join(at.path, "projects", PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.jsonl`), SAMPLE.replaceAll('"msg_', `"msg_${name}_`));
};
/** Claude Code's own cleanup. */
const cleanUp = (name: string, at = root) =>
  rmSync(join(at.path, "projects", PROJECT, `${name}.jsonl`));
/** Another computer's directory in the archive, as a pull would bring it. */
function pullDesk(names: string[], extra: object = {}, slug = "0123abcd") {
  const at = {
    path: join(repo, "machines", DESK, "roots", slug),
    slug,
    source: "archive",
  } as const;
  for (const name of names) put(name, at);
  writeFileSync(
    join(repo, "machines", DESK, "machine.json"),
    JSON.stringify({ version: 1, id: DESK, label: "desk", hostnames: ["desk"], ...extra }),
  );
}
const me = () => readStoredArchiveMachineId() as string;
/** Live ids first: slugs are hashes, so plain id order would vary by run. */
const order = (id: string) => (id.startsWith("archive-") ? `~${id}` : id);
const projects = () =>
  listIndexedProjects(db)
    .map((p) => ({ id: p.projectId, dir: p.claudeDir, name: p.rootName, n: p.sessions }))
    .sort((a, b) => (order(a.id) < order(b.id) ? -1 : 1));
const totals = () =>
  db
    .query("SELECT COUNT(*) AS n, SUM(cost_total) AS cost, SUM(api_calls) AS calls FROM sessions")
    .get();

/** Index once; `--check` must have predicted it, and a second run has nothing left. */
async function index(roots = [root]) {
  const before = await inspectIndexStatus(db, Date.now(), roots);
  const result = await reindex(db, { pricing: samplePricing, roots });
  expect(result.indexed + result.regrouped).toBe(before.added + before.changed);
  expect(result.deleted).toBe(before.deleted);
  expect(before.stale).toBe(result.indexed + result.regrouped + result.deleted > 0);
  expect((await inspectIndexStatus(db, Date.now(), roots)).stale).toBe(false);
  return result;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "cc-archive-proj-"));
  state = tempStateDir("cc-archive-proj-state");
  repo = join(work, "archive");
  root = rootAt("claude");
  setArchivePath(repo);
  db = openDb(join(state.dir, "index.db"));
});
afterEach(() => {
  db.close();
  state.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe("sessions left only in this computer's archive stay in their project", () => {
  const live = () => ({ id: `${root.slug}~${PROJECT}`, dir: root.path, name: null });

  beforeEach(async () => {
    for (const name of ["a", "b", "c"]) put(name);
    await archiveSessions([root]);
    await index();
  });

  test("after Claude Code cleans up, whether some or all live sessions are gone", async () => {
    const before = totals();
    cleanUp("a");
    await index();
    expect(projects()).toEqual([{ ...live(), n: 3 }]);
    expect(totals()).toEqual(before);
    rmSync(join(root.path, "projects", PROJECT), { recursive: true });
    await index();
    expect(projects()).toEqual([{ ...live(), n: 3 }]);
    expect(totals()).toEqual(before);
    // The listing, which reads the files, says the same.
    const listed = await listProjects([root, ...(await listArchiveRoots(repo, [root]))]);
    expect(listed.map((p) => [p.id, p.root, p.sessionCount])).toEqual([[live().id, root.path, 3]]);
  });

  test("identity lost, then adopted: re-grouped without reading a session", async () => {
    cleanUp("a");
    await index();
    const before = totals();
    const id = me();
    const apart = `archive-${id}-${root.slug}~${PROJECT}`;
    rmSync(join(state.dir, "archive-machine-id"));
    expect(await index()).toMatchObject({ indexed: 0, regrouped: 1 });
    expect(projects().map((p) => [p.id, p.n])).toEqual([
      [live().id, 2],
      [apart, 1],
    ]);
    expect(totals()).toEqual(before);
    // An unresolved identity is never written down by any of this.
    expect(readStoredArchiveMachineId()).toBeUndefined();
    expect(resolveIndexedProject(db, CWD).status).toBe("ambiguous");

    setArchiveMachineId(id);
    expect(await index()).toMatchObject({ indexed: 0, regrouped: 1 });
    expect(projects()).toEqual([{ ...live(), n: 3 }]);
    expect(totals()).toEqual(before);
    // A bookmark of the split project still opens.
    expect(resolveIndexedProject(db, apart)).toEqual({ status: "found", id: live().id });
    const roots = [root, ...(await listArchiveRoots(repo, [root]))];
    expect(await findProject(apart, roots)).toMatchObject({ project: { id: live().id } });
  });

  test("a new identity (keep) leaves the old directory another computer's", async () => {
    cleanUp("a");
    rmSync(join(state.dir, "archive-machine-id"));
    await keepArchiveMachine(repo, { force: true });
    await index();
    expect(projects().map((p) => p.n)).toEqual([2, 1]);
  });

  test("the root is no longer configured, then is again", async () => {
    cleanUp("a");
    const other = rootAt("other");
    put("z", other);
    await index([root, other]);
    const before = totals();
    // Its sessions now come from the archive, as a project of its own.
    await index([other]);
    expect(totals()).toEqual(before);
    expect(projects().map((p) => [p.name, p.n])).toEqual(
      projects().map((p) => (p.dir === other.path ? [null, 1] : [`${hostname()}: claude`, 3])),
    );
    await index([other, root]);
    expect(projects().find((p) => p.dir === root.path)).toEqual({ ...live(), n: 3 });
    expect(totals()).toEqual(before);
  });

  test("archive unplugged: kept rows still follow identity and roots, and are never pruned", async () => {
    cleanUp("a");
    await index();
    const before = totals();
    renameSync(repo, `${repo}.away`);
    expect(await index()).toMatchObject({ indexed: 0, regrouped: 0, deleted: 0 });
    expect(projects()).toEqual([{ ...live(), n: 3 }]);

    const id = me();
    rmSync(join(state.dir, "archive-machine-id"));
    expect(await index()).toMatchObject({ indexed: 0, regrouped: 1, deleted: 0 });
    expect(projects().map((p) => p.n)).toEqual([2, 1]);
    // The archive cannot be asked, so the name it gave earlier is kept.
    expect(projects()[1]?.name).toBe(`${hostname()}: claude`);
    setArchiveMachineId(id);
    await index();
    renameSync(`${repo}.away`, repo);
    expect(await index()).toMatchObject({ indexed: 0, regrouped: 0, deleted: 0 });
    expect(projects()).toEqual([{ ...live(), n: 3 }]);
    expect(totals()).toEqual(before);
  });

  test("the live root unreadable: nothing is lost, doubled or moved", async () => {
    cleanUp("a");
    await index();
    const before = projects();
    const sums = totals();
    renameSync(root.path, `${root.path}.away`);
    await index();
    expect(projects()).toEqual(before);
    expect(totals()).toEqual(sums);
  });

  test("archive unset prunes exactly what only the archive had", async () => {
    cleanUp("a");
    await index();
    setArchivePath(undefined);
    expect(await index()).toMatchObject({ deleted: 1, regrouped: 0 });
    expect(projects()).toEqual([{ ...live(), n: 2 }]);
  });

  test("an alias covers both halves and names one root", async () => {
    cleanUp("a");
    await setProjectAlias(CWD, "Shared");
    await index();
    expect(projects()).toMatchObject([{ dir: root.path, n: 3 }]);
    rmSync(join(state.dir, "archive-machine-id"));
    await index();
    expect(projects()).toMatchObject([{ dir: "", n: 3 }]);
  });

  test("another computer with the same directory (and so the same slug) stays apart", async () => {
    pullDesk(["d"], {}, root.slug);
    await index();
    expect(projects().map((p) => [p.dir === root.path, p.name, p.n])).toEqual([
      [true, null, 3],
      [false, "desk", 1],
    ]);
    // Even its former id cannot lead to our project once its rows are gone.
    const theirs = projects()[1]?.id as string;
    rmSync(join(repo, "machines", DESK), { recursive: true });
    await index();
    expect(resolveIndexedProject(db, theirs)).toEqual({ status: "unknown" });
  });
});

describe("archived projects can be looked up", () => {
  beforeEach(async () => {
    put("a");
    await archiveSessions([root]);
    pullDesk(["d1", "d2"]);
    await index();
  });

  test("a path or bare id held by several projects lists all of them", async () => {
    const all = projects()
      .map((p) => p.id)
      .sort();
    expect(all).toHaveLength(2);
    const roots = [root, ...(await listArchiveRoots(repo, [root]))];
    for (const ref of [CWD, PROJECT]) {
      const match = resolveIndexedProject(db, ref);
      expect(match.status === "ambiguous" && [...match.candidates].sort()).toEqual(all);
      const found = await findProject(ref, roots);
      expect(found.status === "ambiguous" && found.candidates.map((p) => p.id).sort()).toEqual(all);
    }
    for (const id of all) {
      expect(resolveIndexedProject(db, id)).toEqual({ status: "found", id });
      expect((await findProject(id, roots)).status).toBe("found");
    }
  });

  test("one held only by an archived root is found", async () => {
    cleanUp("a");
    rmSync(join(repo, "machines", me(), "roots"), { recursive: true });
    await index();
    const id = `archive-${DESK}-0123abcd~${PROJECT}`;
    for (const ref of [CWD, PROJECT]) {
      expect(resolveIndexedProject(db, ref)).toEqual({ status: "found", id });
    }
  });

  test("`stats --current` prefers the project of this computer", () => {
    // "archive-…" could sort before a slug; make it certain that order is not what decides.
    db.query("UPDATE sessions SET project_id = 'zzz~x' WHERE claude_dir = ?").run(root.path);
    expect(indexedProjectForPath(db, CWD)?.projectId).toBe("zzz~x");
  });
});

describe("names of archived roots", () => {
  const names = async () =>
    (await listArchiveRoots(repo, [root]))
      .filter((r) => r.projectRoot === undefined)
      .map((r) => r.name)
      .sort();

  test("label and recorded directory; ids only where nothing better is known", async () => {
    pullDesk(["d"]);
    expect(await names()).toEqual(["desk"]);
    pullDesk(["e"], {}, "9999abcd");
    expect(await names()).toEqual(["desk: 0123abcd", "desk: 9999abcd"]);
    const roots = { "0123abcd": "/home/bob/.claude", "9999abcd": "/home/bob/work/.claude" };
    pullDesk([], { roots });
    expect(await names()).toEqual(["desk: bob/.claude", "desk: work/.claude"]);
    // Control characters in another computer's label never reach the screen.
    pullDesk([], { label: "de\u001b[31msk\nx", roots: { "0123abcd": 7 } });
    for (const name of await names()) expect(name).toBe(singleLine(name ?? ""));
    writeFileSync(join(repo, "machines", DESK, "machine.json"), "{broken");
    expect(await names()).toEqual(["computer dddddddd: 0123abcd", "computer dddddddd: 9999abcd"]);
  });

  test("two computers with one label are told apart", async () => {
    pullDesk(["d"]);
    const twin = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    cpSync(join(repo, "machines", DESK), join(repo, "machines", twin), { recursive: true });
    writeFileSync(
      join(repo, "machines", twin, "machine.json"),
      JSON.stringify({ version: 1, id: twin, label: "Desk", hostnames: ["x"] }),
    );
    expect(await names()).toEqual(["Desk eeeeeeee", "desk dddddddd"]);
  });

  test("the record gains the source directories, and an alias edit keeps them", async () => {
    put("a");
    await archiveSessions([root]);
    const record = () =>
      JSON.parse(readFileSync(join(repo, "machines", me(), "machine.json"), "utf8"));
    expect(record()).toMatchObject({ version: 1, roots: { [root.slug]: root.path } });
    await setProjectAlias(CWD, "Shared");
    expect(record().roots).toEqual({ [root.slug]: root.path });
    expect((await archiveSessions([root])).committed).toBe(false);
  });

  test("a changed label reaches the index without reading a session", async () => {
    put("a");
    await archiveSessions([root]);
    pullDesk(["d"]);
    await index();
    pullDesk([], { label: "Office" });
    expect(await index()).toMatchObject({ indexed: 0, regrouped: 1 });
    expect(knownProjectLabels(db).map((p) => p.rootName)).toContain("Office");
  });
});

describe("a missing archive that was used before is never replaced silently", () => {
  const editPrefs = (edit: (prefs: Record<string, unknown>) => void) => {
    const prefs = JSON.parse(readFileSync(prefsConfigPath(), "utf8"));
    edit(prefs);
    writeFileSync(prefsConfigPath(), JSON.stringify(prefs));
  };
  const refused = async () => {
    const empty = existsSync(repo);
    await expect(archiveSessions([root])).rejects.toThrow("archive run --new");
    await expect(setProjectAlias(CWD, "X")).rejects.toThrow("archive run --new");
    await expect(setProjectAlias(CWD, undefined)).rejects.toThrow("not available");
    expect(existsSync(repo)).toBe(empty);
    expect(existsSync(join(repo, ".git"))).toBe(false);
  };

  beforeEach(() => put("a"));

  for (const how of ["missing", "an empty mount point"]) {
    test(`${how}: refused until it is back or a new one is asked for`, async () => {
      await archiveSessions([root]);
      renameSync(repo, `${repo}.away`);
      if (how !== "missing") mkdirSync(repo);
      await refused();
      rmSync(repo, { recursive: true, force: true });
      renameSync(`${repo}.away`, repo);
      expect((await archiveSessions([root])).unchanged).toBe(1);

      rmSync(repo, { recursive: true });
      expect((await archiveSessions([root], { startNew: true })).copied).toBe(1);
      expect((await archiveSessions([root])).unchanged).toBe(1);
      await expect(archiveSessions([root], { startNew: true })).rejects.toThrow("without --new");
    });
  }

  test("a computer that only ever read the archive is covered too", async () => {
    mkdirSync(repo);
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
    pullDesk(["d"]);
    await index();
    rmSync(repo, { recursive: true });
    await expect(archiveSessions([root])).rejects.toThrow("archive run --new");
    expect(readStoredArchiveMachineId()).toBeUndefined();
  });

  test("an identity but no record of the path (0.27 and older) counts as used", async () => {
    await archiveSessions([root]);
    rmSync(repo, { recursive: true });
    editPrefs((prefs) => delete prefs.archiveUsedPaths);
    await refused();
    // ...while a genuinely new folder is not held back by it,
    setArchivePath(join(work, "fresh"));
    expect((await archiveSessions([root])).copied).toBe(1);
    // ...and going back is.
    setArchivePath(repo);
    await refused();
  });

  test("the path 0.28 recorded counts as used", async () => {
    await archiveSessions([root]);
    rmSync(repo, { recursive: true });
    editPrefs((prefs) => {
      delete prefs.archiveUsedPaths;
      prefs.archiveWrittenPath = repo;
    });
    await refused();
  });

  test("unset, then set: a used path is remembered, a new one just works", async () => {
    await archiveSessions([root]);
    rmSync(repo, { recursive: true });
    setArchivePath(undefined);
    setArchivePath(repo);
    await refused();
    setArchivePath(undefined);
    setArchivePath(join(work, "fresh"));
    setArchiveDuringIndex(true);
    expect((await index()).archiveSkipped).toBeUndefined();
    expect(existsSync(join(work, "fresh", ".git"))).toBe(true);
  });

  test("first use after `machine keep` is not taken for a missing archive", async () => {
    await keepArchiveMachine(repo);
    expect((await archiveSessions([root])).copied).toBe(1);
  });
});
