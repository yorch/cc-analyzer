import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  archiveIncompleteLines,
  archiveSessions,
  setProjectAlias,
  unavailableArchive,
} from "../../src/core/archive.ts";
import { type ClaudeRoot, rootSlug } from "../../src/core/claude-roots.ts";
import { openDb } from "../../src/core/db.ts";
import { reindexWarnings } from "../../src/core/index-refresh.ts";
import { inspectIndexStatus } from "../../src/core/index-status.ts";
import { reindex } from "../../src/core/indexer.ts";
import { prefsConfigPath } from "../../src/core/paths.ts";
import {
  readStoredArchiveMachineId,
  setArchiveDuringIndex,
  setArchivePath,
} from "../../src/core/prefs.ts";
import { machineAliasFile } from "../../src/core/project-aliases.ts";
import { type TempStateDir, tempStateDir } from "../helpers/claude-dir.ts";
import { samplePricing } from "../helpers/pricing.ts";

setDefaultTimeout(20_000);

const SAMPLE = readFileSync(
  fileURLToPath(new URL("../fixtures/sample-session.jsonl", import.meta.url)),
  "utf8",
);
const posix = process.platform !== "win32";
const PROJECT = "-Users-me-proj";

let work: string;
let state: TempStateDir;
let repo: string;
let root: ClaudeRoot;
let db: Database;

const live = (name: string) => join(root.path, "projects", PROJECT, `${name}.jsonl`);
const own = () => join(repo, "machines", readStoredArchiveMachineId() as string);
const projectsDir = () => join(own(), "roots", root.slug, "projects");
const archived = (name: string) => join(projectsDir(), PROJECT, `${name}.jsonl`);
function put(name: string): string {
  mkdirSync(join(root.path, "projects", PROJECT), { recursive: true });
  writeFileSync(live(name), SAMPLE.replaceAll('"msg_', `"msg_${name}_`));
  return live(name);
}
function git(...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd: repo });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return p.stdout.toString().trim();
}
const dirty = () => git("status", "--porcelain", "--untracked-files=all");
const count = (sql: string) => (db.query(sql).get() as { n: number }).n;
const rowCount = () => count("SELECT COUNT(*) AS n FROM sessions");
const calls = () => count("SELECT COALESCE(SUM(api_calls), 0) AS n FROM sessions");
const index = (opts = {}) => reindex(db, { pricing: samplePricing, roots: [root], ...opts });

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "cc-archive-rec-"));
  state = tempStateDir("cc-archive-rec-state");
  repo = join(work, "archive");
  const path = join(work, "claude");
  root = { path, slug: rootSlug(path), source: "default" };
  setArchivePath(repo);
  db = openDb(join(state.dir, "index.db"));
});
afterEach(() => {
  db.close();
  state.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe("an interrupted archive run", () => {
  test("is finished by the next run, whose temp files never reach a commit", async () => {
    put("one");
    await archiveSessions([root]);
    // As killed mid-copy: a new file, a half-staged rewrite, and a temp file.
    writeFileSync(archived("two"), SAMPLE);
    writeFileSync(archived("one"), "rewritten\n");
    git("add", "machines");
    writeFileSync(join(projectsDir(), PROJECT, ".three.jsonl.4242.tmp"), "partial");
    const result = await archiveSessions([root]);
    expect(result.committed).toBe(true);
    expect(dirty()).toBe("");
    expect(git("ls-files")).toContain(`${PROJECT}/two.jsonl`);
    expect(git("ls-files")).not.toContain(".tmp");
    expect(readFileSync(archived("one"), "utf8")).toBe(readFileSync(live("one"), "utf8"));
    expect((await archiveSessions([root])).committed).toBe(false);
  });

  test("still refuses changes it did not make, and names them", async () => {
    put("one");
    await archiveSessions([root]);
    const refuses = async (file: string) =>
      await expect(archiveSessions([root])).rejects.toThrow(file);

    writeFileSync(join(repo, "notes.txt"), "mine");
    await refuses("notes.txt");
    rmSync(join(repo, "notes.txt"));

    // A hand-edited alias file, even this computer's own.
    writeFileSync(machineAliasFile(repo, readStoredArchiveMachineId() as string), "{}");
    await refuses("project-aliases.json");
    rmSync(machineAliasFile(repo, readStoredArchiveMachineId() as string));

    // A deletion is never an interrupted run of ours.
    rmSync(archived("one"));
    await refuses("one.jsonl");
  });

  test.if(posix)("the user's commit signing and hooks cannot fail the commit", async () => {
    put("one");
    await archiveSessions([root]);
    git("config", "commit.gpgsign", "true");
    git("config", "gpg.program", "/bin/false");
    writeFileSync(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    put("two");
    expect((await archiveSessions([root])).committed).toBe(true);
    expect(dirty()).toBe("");
  });

  test("a failed alias commit is rolled back, so nothing stays blocked", async () => {
    put("one");
    await archiveSessions([root]);
    await setProjectAlias("/Users/me/proj", "First");
    const file = machineAliasFile(repo, readStoredArchiveMachineId() as string);
    const before = readFileSync(file, "utf8");
    writeFileSync(join(repo, ".git", "index.lock"), "");
    await expect(setProjectAlias("/Users/me/proj", "Second")).rejects.toThrow("index.lock");
    expect(readFileSync(file, "utf8")).toBe(before);
    rmSync(join(repo, ".git", "index.lock"));
    expect(await setProjectAlias("/Users/me/proj", "Second")).toBe(true);
    expect(dirty()).toBe("");
  });

  test("two runs at once take turns", async () => {
    for (const name of ["a", "b", "c"]) put(name);
    const [x, y] = await Promise.all([archiveSessions([root]), archiveSessions([root])]);
    expect([x.copied, y.copied].sort()).toEqual([0, 3]);
    expect(dirty()).toBe("");
  });
});

test.skipIf(process.getuid?.() === 0)(
  "one unreadable session is reported and does not cost the others their backup",
  async () => {
    put("bad");
    put("good");
    chmodSync(live("bad"), 0o000);
    try {
      const result = await archiveSessions([root]);
      expect(result).toMatchObject({ copied: 1, unchanged: 0, committed: true });
      expect(result.failed?.map((f) => f.path)).toEqual([live("bad")]);
      expect(archiveIncompleteLines(result).join("\n")).toContain(live("bad"));
    } finally {
      chmodSync(live("bad"), 0o644);
    }
    expect(dirty()).toBe("");
    expect((await archiveSessions([root])).copied).toBe(1);
  },
);

test("indexing survives any archive failure and reports it", async () => {
  put("one");
  await archiveSessions([root]);
  writeFileSync(join(repo, "notes.txt"), "mine");
  setArchiveDuringIndex(true);
  const result = await index();
  expect(result.indexed).toBe(1);
  expect(reindexWarnings(result).join("\n")).toContain("uncommitted changes");
});

test.if(posix)("a symlinked archive directory is reported, by index as well", async () => {
  put("one");
  await archiveSessions([root]);
  const elsewhere = join(work, "elsewhere");
  renameSync(join(projectsDir(), PROJECT), elsewhere);
  symlinkSync(elsewhere, join(projectsDir(), PROJECT));
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "link");
  writeFileSync(live("one"), `${SAMPLE}\n{}\n`);
  const result = await archiveSessions([root]);
  expect(result).toMatchObject({
    copied: 0,
    unchanged: 0,
    refused: [join(projectsDir(), PROJECT)],
  });
  setArchiveDuringIndex(true);
  const warnings = reindexWarnings(await index()).join("\n");
  expect(warnings).toContain("NOT archived");
  expect(warnings).toContain(join(projectsDir(), PROJECT));
});

test.if(posix)("machine.json and the alias file are never written through a symlink", async () => {
  put("one");
  await archiveSessions([root]);
  const victim = join(work, "victim");
  writeFileSync(victim, "precious");
  rmSync(join(own(), "machine.json"));
  symlinkSync(victim, join(own(), "machine.json"));
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "link");
  await expect(archiveSessions([root])).rejects.toThrow("symbolic link");
  await expect(setProjectAlias("/Users/me/proj", "X")).rejects.toThrow("symbolic link");
  expect(readFileSync(victim, "utf8")).toBe("precious");
  expect(existsSync(machineAliasFile(repo, readStoredArchiveMachineId() as string))).toBe(false);
});

test("inherited GIT_* variables cannot send transcripts to another repository", async () => {
  const other = join(work, "other");
  mkdirSync(other);
  Bun.spawnSync(["git", "init", "-q"], { cwd: other });
  put("one");
  process.env.GIT_DIR = join(other, ".git");
  process.env.GIT_WORK_TREE = other;
  try {
    await archiveSessions([root]);
  } finally {
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
  }
  expect(git("ls-files")).toContain("one.jsonl");
  const log = Bun.spawnSync(["git", "rev-parse", "--verify", "-q", "HEAD"], { cwd: other });
  expect(log.exitCode).not.toBe(0);
});

test("a clone made with autocrlf stays byte-identical, so nothing is counted twice", async () => {
  put("one");
  await archiveSessions([root]);
  expect(git("ls-files")).toContain(".gitattributes");
  const clone = join(work, "clone");
  git("clone", "-q", "-c", "core.autocrlf=true", repo, clone);
  setArchivePath(clone);
  await index();
  expect(rowCount()).toBe(1);
});

test("an existing .gitattributes is left alone; an older archive gains one", async () => {
  put("one");
  await archiveSessions([root]);
  git("rm", "-q", ".gitattributes");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "older archive");
  await archiveSessions([root]);
  expect(git("ls-files")).toContain(".gitattributes");
  writeFileSync(join(repo, ".gitattributes"), "* -text\n");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "mine");
  await archiveSessions([root]);
  expect(readFileSync(join(repo, ".gitattributes"), "utf8")).toBe("* -text\n");
});

test.if(posix)("a new archive is private; a directory the user made keeps its mode", async () => {
  const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
  const previous = process.umask(0o022);
  try {
    put("one");
    await archiveSessions([root]);
    expect(mode(repo)).toBe("700");
    expect(mode(join(repo, ".git"))).toBe("700");

    repo = join(work, "premade");
    mkdirSync(repo, { mode: 0o755 });
    setArchivePath(repo);
    rmSync(join(state.dir, "archive-machine-id"));
    await archiveSessions([root]);
    expect(mode(repo)).toBe("755");
    expect(mode(join(repo, ".git"))).toBe("700");
    expect(mode(join(repo, "machines"))).toBe("700");
  } finally {
    process.umask(previous);
  }
});

test("copies keep the source file's modification time", async () => {
  const file = put("one");
  utimesSync(file, 1_700_000_000, 1_700_000_000);
  await archiveSessions([root]);
  expect(Math.round(statSync(archived("one")).mtimeMs)).toBe(1_700_000_000_000);
});

describe("an unavailable archive", () => {
  const away = () => `${repo}.away`;
  const alias = () =>
    (db.query("SELECT DISTINCT project_alias AS a FROM sessions").all() as { a: string }[]).map(
      (r) => r.a,
    );

  for (const [how, leave] of [
    ["missing", () => {}],
    ["an empty mount point", () => mkdirSync(repo)],
    [
      "a mount point with a stray file",
      () => {
        mkdirSync(repo);
        writeFileSync(join(repo, ".DS_Store"), "x");
      },
    ],
  ] as const) {
    test(`${how}: rows and aliases stay, indexing goes on, nothing is created`, async () => {
      put("kept");
      put("gone");
      await archiveSessions([root]);
      await setProjectAlias("/Users/dev/proj", "Shared");
      rmSync(live("gone"));
      await index();
      expect(rowCount()).toBe(2);
      const before = calls();
      expect(alias()).toEqual(["Shared"]);

      renameSync(repo, away());
      leave();
      setArchiveDuringIndex(true);
      expect(await unavailableArchive()).toBe(repo);
      expect(await inspectIndexStatus(db, Date.now(), [root])).toMatchObject({
        stale: false,
        archiveUnavailable: repo,
      });
      put("new");
      for (const rebuild of [false, true]) {
        const result = await index({ rebuild });
        expect(result.deleted).toBe(0);
        expect(result.archiveSkipped).toContain("archive unset");
        expect(reindexWarnings(result)).toHaveLength(1);
        expect(rowCount()).toBe(3);
        expect(alias()).toEqual(["Shared"]);
        expect(calls()).toBe(before + before / 2);
      }
      // No second repository was started where the real one is expected.
      expect(existsSync(join(repo, ".git"))).toBe(false);

      rmSync(repo, { recursive: true, force: true });
      renameSync(away(), repo);
      setArchiveDuringIndex(false);
      await index();
      expect(rowCount()).toBe(3);
      expect(alias()).toEqual(["Shared"]);

      // Unset: a deliberate removal, so its rows and aliases go.
      setArchivePath(undefined);
      await index();
      expect(rowCount()).toBe(2);
      expect(alias()).toEqual([null as unknown as string]);
    });
  }

  test("indexing never starts a second archive, even with no archive-only session", async () => {
    put("one");
    setArchiveDuringIndex(true);
    await index(); // first use: created as asked
    expect(existsSync(join(repo, ".git"))).toBe(true);
    renameSync(repo, away());
    expect((await index()).archiveSkipped).toBeDefined();
    expect(existsSync(repo)).toBe(false);
  });

  test("an archive used before the written path was recorded is not started again either", async () => {
    put("one");
    await archiveSessions([root]);
    // As an older version left it: an identity, but no record of the path.
    const prefs = JSON.parse(readFileSync(prefsConfigPath(), "utf8"));
    delete prefs.archiveUsedPaths;
    writeFileSync(prefsConfigPath(), JSON.stringify(prefs));
    setArchiveDuringIndex(true);
    renameSync(repo, away());
    expect((await index()).archiveSkipped).toContain("archive run");
    expect(existsSync(repo)).toBe(false);
  });

  test("the warning says whether the index still holds what came from it", async () => {
    put("kept");
    put("gone");
    await archiveSessions([root]);
    rmSync(live("gone"));
    await index();
    renameSync(repo, away());
    const warning = async () => reindexWarnings(await index()).join("\n");
    expect(await warning()).toContain("are kept as they are");

    // A schema change (or a deleted index) drops the rows while the drive is out.
    db.exec("DELETE FROM sessions; DELETE FROM usage_keys;");
    for (const during of [false, true]) {
      setArchiveDuringIndex(during);
      expect(await warning()).toContain("missing from the numbers until it is back");
      expect(await warning()).not.toContain("kept");
    }
    expect((await inspectIndexStatus(db, Date.now(), [root])).archiveRowsKept).toBe(false);

    renameSync(away(), repo);
    expect(await index()).toMatchObject({ indexed: 1 });
    expect(rowCount()).toBe(2);
  });

  /** A live and an archived copy that each hold a line the other lacks; the live one is older. */
  const diverge = async () => {
    put("one");
    await archiveSessions([root]);
    appendFileSync(archived("one"), '{"type":"summary","summary":"x"}\n');
    appendFileSync(live("one"), '{"type":"mode"}\n');
    utimesSync(live("one"), 1_700_000_000, 1_700_000_000);
  };

  test("a debt an archived row cannot pay yet does not keep the index stale", async () => {
    await diverge();
    await index({ concurrency: 1 });
    expect(rowCount()).toBe(2);
    const before = calls();
    const holder = db.query("SELECT DISTINCT path AS p FROM usage_keys").all() as { p: string }[];
    expect(holder.map((h) => h.p)).toEqual([live("one")]);

    renameSync(repo, away());
    // The live transcript loses its calls: the archived row must take them, later.
    writeFileSync(live("one"), `${SAMPLE.split("\n")[0]}\n`);
    await index();
    const status = () => inspectIndexStatus(db, Date.now(), [root]);
    expect(await status()).toMatchObject({ changed: 1 });
    expect((await index()).indexed).toBe(1);
    expect(await status()).toMatchObject({ stale: false });
    expect((await index()).indexed).toBe(0);
    expect(calls()).toBe(0);

    renameSync(away(), repo);
    expect(await status()).toMatchObject({ changed: 1 });
    expect((await index()).indexed).toBe(1);
    expect(calls()).toBe(before);
    expect(await status()).toMatchObject({ stale: false });
    expect(count("SELECT COUNT(*) AS n FROM reanalyze_keys")).toBe(0);
  });

  test("a rebuild while the archive is away leaves its rows owing too", async () => {
    await diverge();
    await index({ concurrency: 1 });
    const before = calls();
    renameSync(repo, away());
    writeFileSync(live("one"), `${SAMPLE.split("\n")[0]}\n{"type":"mode"}\n`);
    await index({ rebuild: true });
    expect((await inspectIndexStatus(db, Date.now(), [root])).stale).toBe(false);
    renameSync(away(), repo);
    await index();
    expect(rowCount()).toBe(2);
    expect(calls()).toBe(before);
  });

  test("the copies within reach still take over freed calls while the archive is away", async () => {
    await diverge();
    const path = join(work, "claude-2");
    const second: ClaudeRoot = { path, slug: rootSlug(path), source: "default" };
    const copy = join(path, "projects", PROJECT, "one.jsonl");
    mkdirSync(join(path, "projects", PROJECT), { recursive: true });
    writeFileSync(copy, readFileSync(live("one")));
    const both = { roots: [root, second], concurrency: 1 };
    await index(both);
    expect(rowCount()).toBe(3);
    const before = calls();

    renameSync(repo, away());
    writeFileSync(live("one"), `${SAMPLE.split("\n")[0]}\n`);
    await index(both);
    expect(calls()).toBe(0);
    await index(both);
    expect(calls()).toBe(before);
    expect((await inspectIndexStatus(db, Date.now(), both.roots)).stale).toBe(false);

    renameSync(away(), repo);
    await index(both);
    expect(calls()).toBe(before);
    expect((await inspectIndexStatus(db, Date.now(), both.roots)).stale).toBe(false);
  });

  test("a just-configured path does not stop anything", async () => {
    put("one");
    const result = await index();
    expect(result.indexed).toBe(1);
    expect(result.archiveUnavailable).toBe(repo);
  });
});
