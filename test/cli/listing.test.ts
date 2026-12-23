/** Listings and lookups of the CLI on awkward portfolios: groups, orphans, copied files. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { typeableAlias } from "../../src/cli/listing.ts";
import { CACHE_FORMAT_VERSION } from "../../src/core/pricing-source.ts";
import { assistantEvent, promptEvent } from "../helpers/events.ts";
import { samplePricing } from "../helpers/pricing.ts";

// Spawns real `bun` subprocesses; see test/cli/cli.test.ts for the measurement.
setDefaultTimeout(20_000);

const cliPath = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
let tmp = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "cc-analyzer-listing-"));
  mkdirSync(join(tmp, "claude", "projects"), { recursive: true });
  mkdirSync(join(tmp, "state"));
  writeFileSync(
    join(tmp, "state", "pricing.json"),
    JSON.stringify({
      fetchedAt: Date.now(),
      formatVersion: CACHE_FORMAT_VERSION,
      table: samplePricing,
    }),
  );
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function run(args: string[], env: Record<string, string | undefined> = {}, cwd = tmp) {
  const proc = Bun.spawn([process.execPath, cliPath, ...args], {
    cwd,
    env: {
      ...process.env,
      CC_ANALYZER_CLAUDE_DIR: join(tmp, "claude"),
      CC_ANALYZER_STATE_DIR: join(tmp, "state"),
      CC_ANALYZER_NO_UPDATE_CHECK: "1",
      CC_ANALYZER_TELEMETRY: "0",
      PWD: cwd,
      ...env,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** Write a two-event session that ended on `day`; returns its file. */
function put(dir: string, id: string, cwd: string, day: string, file = `${id}.jsonl`): string {
  const path = join(tmp, "claude", "projects", dir, file);
  mkdirSync(dirname(path), { recursive: true });
  const events = [
    promptEvent(`${id}-p`, `${day}T10:00:00.000Z`, `Prompt of ${id}`),
    assistantEvent({ uuid: `${id}-a`, timestamp: `${day}T10:05:00.000Z` }),
  ];
  const side = file.includes("subagents") ? { isSidechain: true } : {};
  writeFileSync(
    path,
    `${events.map((e) => JSON.stringify({ ...e, ...side, sessionId: id, cwd })).join("\n")}\n`,
  );
  return path;
}

const ids = (json: string) => (JSON.parse(json) as { id: string }[]).map((s) => s.id);

test("sessions are listed by last activity, not by file time, with and without an index", async () => {
  const older = put("-w-app", "older", "/w/app", "2026-03-01");
  const newer = put("-w-app", "newer", "/w/app", "2026-04-01");
  // A restore or a clone wrote the older one last.
  utimesSync(newer, new Date("2026-05-01"), new Date("2026-05-01"));
  utimesSync(older, new Date("2026-06-01"), new Date("2026-06-01"));
  const check = async () => {
    const { stdout } = await run(["sessions", "/w/app", "--json"]);
    expect(ids(stdout)).toEqual(["newer", "older"]);
    expect(JSON.parse(stdout)[1]).toMatchObject({
      lastActivity: "2026-03-01T10:05:00.000Z",
      modified: "2026-06-01T00:00:00.000Z",
    });
  };
  await check();
  expect((await run(["index"])).code).toBe(0);
  await check();
  // It went on since it was indexed: the index is out of date for it. Its last
  // event is far from the end, behind lines that carry no date.
  put("-w-app", "older", "/w/app", "2026-07-01");
  const filler = `${JSON.stringify({ type: "x", data: "y".repeat(1000) })}\n`.repeat(100);
  writeFileSync(older, (await Bun.file(older).text()) + filler);
  expect(ids((await run(["sessions", "/w/app", "--json"])).stdout)).toEqual(["older", "newer"]);
});

test("a session without its main transcript is counted, listed and opened", async () => {
  const sub = join("gone", "subagents", "agent-a.jsonl");
  const path = put("-w-app", "gone", "/w/app", "2026-03-01", sub);
  const orphan = join(dirname(path), "..", "..", "gone.jsonl");
  put("-w-app", "whole", "/w/app", "2026-03-02");
  expect(JSON.parse((await run(["projects", "--json"])).stdout)[0].sessions).toBe(2);
  expect(ids((await run(["sessions", "/w/app", "--json"])).stdout)).toEqual(["whole", "gone"]);
  for (const ref of ["gone", orphan]) {
    for (const command of ["analyze", "doctor"]) {
      const r = await run([command, ref, "--json"]);
      expect(r.stderr).toContain("main transcript of this session is gone");
      expect(JSON.parse(r.stdout)).toBeObject();
    }
  }
  expect(existsSync(join(tmp, "state", "index.db"))).toBe(false);
  expect((await run(["analyze", join(dirname(orphan), "nope.jsonl")])).code).toBe(1);
  await run(["index"]);
  const out = join(tmp, "out");
  expect((await run(["export", "--session", "gone", "--out", out])).code).toBe(0);
  expect(readdirSync(join(out, "sessions"))).toHaveLength(1);
});

test("projects that share an alias are one row, and the alias lists them all", async () => {
  put("-w-a", "one", "/w/a", "2026-03-01");
  put("-w-b", "two", "/w/b", "2026-03-02");
  put("-w-c", "three", "/w/c", "2026-03-03");
  await run(["archive", "set", join(tmp, "archive")]);
  await run(["archive", "run"]);
  await run(["index"]);
  for (const path of ["/w/a", "/w/b"]) {
    const r = await run(["archive", "alias", "set", path, "Shop Web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain("no indexed session");
  }
  expect((await run(["archive", "alias", "set", "/w/zzz", "Other"])).stderr).toContain(
    "no indexed session ran in /w/zzz",
  );
  await run(["index"]);

  const { stdout } = await run(["projects"]);
  expect(stdout).toContain("2 projects");
  expect(stdout).toMatch(/ 2 {2}Shop Web .*"Shop Web"/);
  // Scripts keep one entry per directory.
  expect(JSON.parse((await run(["projects", "--json"])).stdout)).toHaveLength(3);
  expect(ids((await run(["sessions", "Shop Web", "--json"])).stdout)).toEqual(["two", "one"]);
  const member = await run(["sessions", "/w/a", "--json"]);
  expect(ids(member.stdout)).toEqual(["one"]);
  expect(member.stderr).toContain('cc-analyzer sessions "Shop Web"');

  renameSync(join(tmp, "archive"), join(tmp, "elsewhere"));
  const away = await run(["archive", "alias", "list"]);
  expect(away.code).toBe(0);
  expect(away.stderr).toContain("not available");
  expect(away.stdout).toContain("/w/b");
  expect(away.stdout).toContain("Shop Web");
  // Sessions that exist only there stay, and the run says so.
  rmSync(join(tmp, "claude", "projects", "-w-c", "three.jsonl"));
  renameSync(join(tmp, "elsewhere"), join(tmp, "archive"));
  await run(["index"]);
  renameSync(join(tmp, "archive"), join(tmp, "elsewhere"));
  expect((await run(["index"])).stdout).toContain("1 more session was kept");
});

test("setting an archive of other computers asks who this one is", async () => {
  put("-w-a", "one", "/w/a", "2026-03-01");
  await run(["archive", "set", join(tmp, "archive")]);
  await run(["archive", "run"]);
  mkdirSync(join(tmp, "state2"));
  const r = await run(["archive", "set", join(tmp, "archive")], {
    CC_ANALYZER_STATE_DIR: join(tmp, "state2"),
  });
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("archive machine adopt");
  expect(r.stdout).toContain("archive machine keep");
});

test("an index that was never built, or that an update emptied, says so", async () => {
  const none = await run(["index", "--check"]);
  expect(none.code).toBe(0);
  expect(none.stdout).toContain("There is no index yet.");
  put("-w-a", "one", "/w/a", "2026-03-01");
  const waiting = await run(["index", "--check"]);
  expect(waiting.code).toBe(1);
  expect(waiting.stdout).toContain("no index yet: 1 session to index");
  expect((await run(["stats"])).stderr).toContain("Index is empty. Run `cc-analyzer index` first.");

  await run(["index"]);
  outdateIndex();
  for (const command of ["stats", "insights", "report", "audit"]) {
    const r = await run([command]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("needs a rebuild after the update");
  }
  expect((await run(["index", "--check"])).stdout).toContain("needs a rebuild after the update");
  await run(["index"]);
  expect((await run(["stats"])).code).toBe(0);
  expect((await run(["index", "--check"])).stdout).toContain("Index is current");
});

/** The CLI's index as another version left it: opening it empties it. */
function outdateIndex() {
  const db = new Database(join(tmp, "state", "index.db"));
  db.run("UPDATE meta SET value = '25' WHERE key = 'schema_version'");
  db.close();
}

test("after an update, no command blames the reference for what only the index knows", async () => {
  const project = join(tmp, "real", "app");
  mkdirSync(project, { recursive: true });
  const dir = project.replaceAll(/[^A-Za-z0-9]/g, "-");
  const file = put(dir, "one", project, "2026-03-01");
  await run(["archive", "set", join(tmp, "archive")]);
  await run(["archive", "run"]);
  expect((await run(["archive", "alias", "set", project, "shared"])).code).toBe(0);
  await run(["index"]);
  const current = await run(["stats", "--current"], {}, project);
  expect(current.code, current.stderr).toBe(0);
  outdateIndex();

  const rebuild = "The index needs a rebuild after the update of cc-analyzer";
  for (const args of [
    ["stats", "--current"],
    ["sessions", "shared"],
    ["export", "--project", "shared"],
    ["export", "--project", dir],
    ["export", "--session", "one"],
    ["analyze", "one~abc"],
  ]) {
    const r = await run(args, {}, project);
    expect({ args, code: r.code }).toEqual({ args, code: 1 });
    expect(r.stderr).toContain(`${rebuild}. Run \`cc-analyzer index\` once.`);
    expect(r.stderr).not.toContain("cc-analyzer projects");
  }
  for (const args of [["projects"], ["projects", "--json"]]) {
    const listed = await run(args);
    expect(listed.code).toBe(0);
    expect(listed.stderr).toContain(rebuild);
  }
  // What is on disk needs no index.
  expect(ids((await run(["sessions", project, "--json"])).stdout)).toEqual(["one"]);
  const out = join(tmp, "out");
  expect((await run(["export", "--session", file, "--out", out])).code).toBe(0);

  renameSync(join(tmp, "archive"), join(tmp, "elsewhere"));
  const away = await run(["archive", "alias", "list"]);
  expect(away.stderr).toContain(rebuild);
  expect(away.stderr + away.stdout).not.toMatch(/last built with|No indexed session/);
  renameSync(join(tmp, "elsewhere"), join(tmp, "archive"));

  await run(["index"]);
  expect(ids((await run(["sessions", "shared", "--json"])).stdout)).toEqual(["one"]);
  expect((await run(["projects"])).stderr).not.toContain(rebuild);
});

test("two aliases of one project directory are two rows, as in stats", async () => {
  // Both paths encode to `-w-my-app`.
  put("-w-my-app", "dash-1", "/w/my-app", "2026-03-01");
  put("-w-my-app", "dash-2", "/w/my-app", "2026-03-02");
  put("-w-my-app", "slash", "/w/my/app", "2026-03-03");
  put("-w-other", "other", "/w/other", "2026-03-04");
  await run(["archive", "set", join(tmp, "archive")]);
  await run(["archive", "run"]);
  const alias = async (path: string, name?: string) => {
    const args = name ? ["set", path, name] : ["remove", path];
    expect((await run(["archive", "alias", ...args])).code).toBe(0);
    await run(["index"]);
  };
  type Listed = { name: string; sessions: number; path: string };
  const counts = async () => {
    const listed = JSON.parse((await run(["projects", "--json"])).stdout) as Listed[];
    const stats = JSON.parse((await run(["stats", "--json"])).stdout) as {
      byProject: { projectPath: string; projectAlias: string | null; sessions: number }[];
    };
    const sorted = (rows: [string, number][]) => Object.fromEntries(rows.sort());
    const shown = sorted(listed.map((p) => [p.name, p.sessions]));
    expect(shown).toEqual(
      sorted(stats.byProject.map((p) => [p.projectAlias ?? p.projectPath, p.sessions])),
    );
    return shown;
  };
  const sessions = async (ref: string) => ids((await run(["sessions", ref, "--json"])).stdout);

  await alias("/w/my-app", "Dash");
  // Only one of the two paths has an alias: the other stays a project of its own.
  expect(await counts()).toEqual({ Dash: 2, "/w/my/app": 1, "/w/other": 1 });
  expect(await sessions("Dash")).toEqual(["dash-2", "dash-1"]);
  expect(await sessions("/w/my/app")).toEqual(["slash"]);
  expect(await sessions("-w-my-app")).toEqual(["slash"]);
  expect((await run(["sessions", "-w-my-app"])).stderr).toContain("  cc-analyzer sessions Dash");

  await alias("/w/my/app", "Slash");
  expect(await counts()).toEqual({ Dash: 2, Slash: 1, "/w/other": 1 });
  expect((await run(["projects"])).stdout).toContain("3 projects");
  expect(await sessions("Dash")).toEqual(["dash-2", "dash-1"]);
  expect(await sessions("Slash")).toEqual(["slash"]);
  expect(await sessions("/w/my-app")).toEqual(["dash-2", "dash-1"]);
  // The directory itself, when no session of it is without an alias.
  expect(await sessions("-w-my-app")).toEqual(["slash", "dash-2", "dash-1"]);
  // One that is not indexed yet goes by where it ran.
  put("-w-my-app", "fresh", "/w/my/app", "2026-03-05");
  expect(await sessions("Slash")).toEqual(["fresh", "slash"]);
  expect(await sessions("Dash")).toEqual(["dash-2", "dash-1"]);
  await run(["index"]);

  // A group of one of them and another project.
  await alias("/w/other", "Slash");
  expect((await run(["projects"])).stdout).toMatch(/ 3 {2}Slash /);
  expect(await sessions("Slash")).toEqual(["fresh", "other", "slash"]);
  const member = await run(["sessions", "/w/my/app"]);
  expect(member.stderr).toContain("cc-analyzer sessions Slash");
});

test("doctor names the lines it means", async () => {
  const path = put("-w-a", "one", "/w/a", "2026-03-01");
  writeFileSync(path, `${await Bun.file(path).text()}{broken\n{"type":"user","message":7}\n`);
  const { stdout } = await run(["doctor", path]);
  expect(stdout).toContain("  Line 3\n");
  expect(stdout).toContain("  Line 4\n");
});

test("telemetry on says when the environment still turns it off", async () => {
  const env = { CC_ANALYZER_TELEMETRY: undefined, CI: undefined };
  const off = await run(["telemetry", "on"], { ...env, DO_NOT_TRACK: "1" });
  expect(off.code).toBe(0);
  expect(off.stdout).toContain("still OFF");
  expect(off.stdout).toContain("DO_NOT_TRACK");
});

test("help for one command, and a short error for one that does not exist", async () => {
  for (const args of [
    ["help", "index"],
    ["index", "--help"],
  ]) {
    const r = await run(args);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("--rebuild");
    expect(r.stdout).not.toContain("cc-analyzer stats");
  }
  for (const args of [["indx"], ["help", "indx"]]) {
    const r = await run(args);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toContain("Did you mean `index`?");
  }
});

test("an alias is printed as it can be typed", () => {
  expect(typeableAlias("shop")).toBe("shop");
  expect(typeableAlias("Shop Web")).toBe('"Shop Web"');
  expect(typeableAlias("Shop $(x)")).toMatch(/^alias~/);
  expect(typeableAlias("-flag")).toMatch(/^alias~/);
});
