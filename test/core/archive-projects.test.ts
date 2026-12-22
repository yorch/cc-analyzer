import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderWeeklyDigest } from "../../src/cli/render.ts";
import { analyzeSession } from "../../src/core/analyze.ts";
import {
  archiveSessions,
  keepArchiveMachine,
  listArchiveRoots,
  setProjectAlias,
} from "../../src/core/archive.ts";
import { type ClaudeRoot, rootSlug } from "../../src/core/claude-roots.ts";
import { openDb } from "../../src/core/db.ts";
import { buildDigestMarkdown, withoutRenderAids } from "../../src/core/digest.ts";
import { buildRedactedDigest, buildWeeklyDigest } from "../../src/core/digest-signals.ts";
import { findProject, listProjects } from "../../src/core/discover.ts";
import { exportBundle } from "../../src/core/export.ts";
import { reindexWarnings } from "../../src/core/index-refresh.ts";
import { inspectIndexStatus } from "../../src/core/index-status.ts";
import { reindex } from "../../src/core/indexer.ts";
import { prefsConfigPath } from "../../src/core/paths.ts";
import {
  readStoredArchiveMachineId,
  recordArchivePathUsed,
  setArchiveDuringIndex,
  setArchiveMachineId,
  setArchivePath,
} from "../../src/core/prefs.ts";
import {
  indexedProjectForPath,
  knownProjectLabels,
  listIndexedProjects,
  resolveIndexedProject,
  sessionMatches,
  sessionRefs,
  sessionRowById,
} from "../../src/core/queries.ts";
import { redactAnalysis } from "../../src/core/redact.ts";
import { sessionsBySignal } from "../../src/core/session-signal-query.ts";
import { portfolioSummary, projectTrends, spendByDay } from "../../src/core/stats.ts";
import { ATTRIBUTION_NOTE } from "../../src/core/stats-types.ts";
import { singleLine } from "../../src/core/terminal-text.ts";
import { type TempStateDir, tempStateDir } from "../helpers/claude-dir.ts";
import { samplePricing } from "../helpers/pricing.ts";
import { usageMismatches } from "../helpers/sessions.ts";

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
/** A session over two days of its own, so a day moved or lost shows. */
const put = (name: string, at = root) => {
  const day = (n: number) => `2026-07-${String(n).padStart(2, "0")}`;
  const first = name.charCodeAt(0) - 96;
  const dir = join(at.path, "projects", PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${name}.jsonl`),
    SAMPLE.replaceAll('"msg_', `"msg_${name}_`)
      .replaceAll("2026-07-01T10:00", `${day(first)}T10:00`)
      .replaceAll("2026-07-01T10:01", `${day(first + 1)}T10:01`),
  );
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
  expect(usageMismatches(db)).toEqual([]);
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

  test("spend by day survives cleanup, re-key, unplug, replug and a rebuild in each state", async () => {
    pullDesk(["d"], { roots: { "0123abcd": "/home/bob/.claude" } });
    await index();
    const days = () => spendByDay(db);
    const money = () => ({ days: days(), totals: totals(), summary: portfolioSummary(db) });
    const before = days();
    const sums = totals();
    expect(before.map((d) => [d.sessions, d.cost > 0])).toEqual(
      [1, 2, 2, 2, 1].map((n) => [n, true]),
    );
    const id = me();
    const away = `${repo}.away`;
    const states: [string, () => void][] = [
      ["cleanup", () => cleanUp("a")],
      ["re-key", () => rmSync(join(state.dir, "archive-machine-id"))],
      ["unplug", () => renameSync(repo, away)],
      ["re-key while away", () => setArchiveMachineId(id)],
      ["replug", () => renameSync(away, repo)],
      [
        "all live sessions gone",
        () => rmSync(join(root.path, "projects", PROJECT), { recursive: true }),
      ],
    ];
    for (const [name, change] of states) {
      change();
      await index();
      expect([name, days(), totals()]).toEqual([name, before, sums]);
      const incremental = money();
      const own = projects();
      await reindex(db, { pricing: samplePricing, roots: [root], rebuild: true });
      expect(usageMismatches(db)).toEqual([]);
      expect([name, money(), projects()]).toEqual([name, incremental, own]);
      const trends = projects().map((p) => projectTrends(db, p.id).daily);
      expect(trends.flat().reduce((s, d) => s + d.cost, 0)).toBeCloseTo(
        portfolioSummary(db).cost,
        9,
      );
    }
    expect(projects().map((p) => [p.name, p.n])).toEqual([
      [null, 3],
      ["desk: .claude", 1],
    ]);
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

test("the sessions behind a finding follow a project across this archive and another computer's", async () => {
  for (const name of ["a", "b"]) put(name);
  await archiveSessions([root]);
  pullDesk(["d"], {}, root.slug);
  cleanUp("a");
  await index();
  const [mine, theirs] = projects();
  const all = sessionsBySignal(db, "cost");
  const [own, other] = [mine, theirs].map((p) =>
    sessionsBySignal(db, "cost", { projectId: p?.id }),
  );
  expect([all.scanned, own?.scanned, other?.scanned]).toEqual([3, 2, 1]);
  expect((own?.total ?? 0) + (other?.total ?? 0)).toBeCloseTo(all.total, 9);
  // The archived half carries its project's directory, not the archive's.
  expect(own?.project?.claudeDir).toBe(root.path);
  expect(new Set(own?.rows.map((r) => r.claudeDir))).toEqual(new Set([root.path]));
  expect(other?.project).toMatchObject({ claudeDir: theirs?.dir, rootName: "desk" });
  // One session continued on both computers: each file is offered by its own name.
  pullDesk(["b"], {}, root.slug);
  const desk = join(repo, "machines", DESK, "roots", root.slug, "projects", PROJECT, "b.jsonl");
  writeFileSync(desk, readFileSync(desk, "utf8").replaceAll("msg_b_", "msg_x_"));
  await index();
  const copies = sessionMatches(db, "b");
  expect(copies).toHaveLength(2);
  const refOf = sessionRefs(db);
  for (const path of copies) expect(sessionRowById(db, refOf(path))?.path).toBe(path);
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

  const strays: [string, () => void][] = [
    [".DS_Store", () => writeFileSync(join(repo, ".DS_Store"), "x")],
    ["lost+found", () => mkdirSync(join(repo, "lost+found"))],
    ["machines", () => mkdirSync(join(repo, "machines"))],
  ];
  for (const [name, leave] of strays) {
    test(`a mount point that holds ${name}: rows stay, the advice works, the file is left alone`, async () => {
      put("b");
      await archiveSessions([root]);
      cleanUp("a");
      await index();
      const before = totals();
      renameSync(repo, `${repo}.away`);
      mkdirSync(repo);
      leave();
      for (const during of [false, true]) {
        setArchiveDuringIndex(during);
        const result = await index();
        expect(result.deleted).toBe(0);
        expect(totals()).toEqual(before);
        const warned = reindexWarnings(result);
        expect(warned).toHaveLength(1);
        expect(warned[0]).toContain(`only other files (${name})`);
        expect(warned[0]).toContain("reconnect it");
        expect(warned[0]).toContain("kept as they are");
        expect(warned[0]).not.toContain("--new");
      }
      setArchiveDuringIndex(false);
      for (const startNew of [false, true]) {
        const run = archiveSessions([root], { startNew });
        await expect(run).rejects.toThrow("only other files");
        await expect(run).rejects.not.toThrow("--new");
      }
      await expect(setProjectAlias(CWD, "X")).rejects.toThrow("only other files");
      expect(readdirSync(repo)).toEqual([name]);

      // The advice: another folder. What only the old archive held is announced.
      setArchivePath(join(work, "elsewhere"));
      expect((await archiveSessions([root])).copied).toBe(1);
      const moved = await index();
      expect(moved.archivedSessionsDropped).toBe(1);
      expect(reindexWarnings(moved).join()).toContain("1 session(s) that only an archive held");

      setArchivePath(repo);
      rmSync(repo, { recursive: true });
      renameSync(`${repo}.away`, repo);
      expect((await index()).archivedSessionsDropped).toBeUndefined();
      expect(totals()).toEqual(before);
    });
  }

  test("a damaged or missing .git: the sessions are still read, writing says what is wrong", async () => {
    await archiveSessions([root]);
    cleanUp("a");
    await index();
    const before = totals();
    for (const hurt of [join(repo, ".git", "HEAD"), join(repo, ".git")]) {
      rmSync(hurt, { recursive: true });
      const result = await index();
      expect(result.archiveUnavailable).toBeUndefined();
      expect(totals()).toEqual(before);
      for (const startNew of [false, true]) {
        const run = archiveSessions([root], { startNew });
        await expect(run).rejects.toThrow("Git repository cannot be used");
        await expect(run).rejects.toThrow("archive set <path>");
      }
    }
  });

  test("a clone that is not checked out yet is not an archive without sessions", async () => {
    await archiveSessions([root]);
    cleanUp("a");
    await index();
    const before = totals();
    rmSync(join(repo, "machines"), { recursive: true });
    const result = await index();
    expect(totals()).toEqual(before);
    expect(reindexWarnings(result).join()).toContain("checkout HEAD -- machines");
    for (const startNew of [false, true]) {
      await expect(archiveSessions([root], { startNew })).rejects.toThrow("checkout HEAD");
    }
    Bun.spawnSync(["git", "checkout", "HEAD", "--", "machines"], { cwd: repo });
    expect((await index()).archiveUnavailable).toBeUndefined();
    expect(totals()).toEqual(before);
  });

  test("an archive nobody wrote to yet is there, and its first run works", async () => {
    mkdirSync(repo);
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
    recordArchivePathUsed(repo); // what `archive set` does with an existing repository
    expect((await index()).archiveUnavailable).toBeUndefined();
    expect((await archiveSessions([root])).copied).toBe(1);
    const clone = join(work, "clone");
    Bun.spawnSync(["git", "clone", "-q", repo, clone]);
    setArchivePath(clone);
    expect((await index()).archiveUnavailable).toBeUndefined();
    expect((await archiveSessions([root])).unchanged).toBe(1);
  });

  test("a folder of other files that was never an archive is refused with a way out", async () => {
    mkdirSync(repo);
    writeFileSync(join(repo, "notes.txt"), "mine");
    for (const startNew of [false, true]) {
      await expect(archiveSessions([root], { startNew })).rejects.toThrow("archive set <path>");
    }
    expect(readdirSync(repo)).toEqual(["notes.txt"]);
    expect(reindexWarnings(await index()).join()).toContain("only other files (notes.txt)");
  });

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

test("what is shared names no computer, directory or project of an archive", async () => {
  root = rootAt("PRIV-live");
  for (const name of ["a", "b"]) put(name);
  await archiveSessions([root]);
  pullDesk(["d", "e"], { label: "PRIV-desk", roots: { "0123abcd": "/home/PRIV-bob/.claude" } });
  cleanUp("a");
  await index();
  const opts = { week: "2026-07-01", today: "2026-07-20", audit: false };
  const full = buildWeeklyDigest(db, samplePricing, opts);
  const safe = buildRedactedDigest(db, samplePricing, opts);
  const texts = (d: typeof full) => [
    buildDigestMarkdown(d),
    renderWeeklyDigest(d),
    JSON.stringify(withoutRenderAids(d)),
  ];
  for (const text of texts(full).slice(0, 2)) expect(text).toContain("PRIV-desk: .claude");
  const secrets = ["PRIV", DESK, me(), hostname(), work, CWD, PROJECT, root.slug];
  const isClean = (text: string) => {
    for (const secret of secrets) expect(text).not.toContain(secret);
  };
  for (const text of texts(safe)) {
    isClean(text);
    // Every string the digest has today has a rule of its own.
    expect(text).not.toContain("[redacted]");
  }
  for (const text of texts(safe).slice(0, 2)) {
    expect(text).toContain(ATTRIBUTION_NOTE);
    expect(text).toContain("Root 1");
    expect(text).toContain("Root 2");
  }
  expect(safe.projects.map((p) => [p.projectAlias, p.cost])).toEqual(
    full.projects.map((p, i) => [`Project ${i + 1}`, p.cost]),
  );

  // A redacted bulk export, and the days in a redacted session.
  const out = join(work, "out");
  await exportBundle(db, samplePricing, {
    scope: { kind: "portfolio" },
    formats: new Set(["json", "csv", "md", "html"]),
    outDir: out,
    redact: true,
    split: false,
    includeTranscript: false,
  });
  const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter((e) =>
    e.isFile(),
  );
  expect(files.length).toBeGreaterThan(3);
  for (const file of files) isClean(readFileSync(join(file.parentPath, file.name), "utf8"));
  const session = redactAnalysis(
    analyzeSession(
      SAMPLE.trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
      samplePricing,
    ),
  );
  expect(session.usageByHour.map((u) => u.day)).toEqual(["2026-07-01", "2026-07-01"]);
});
