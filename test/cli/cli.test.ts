import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_FORMAT_VERSION } from "../../src/core/pricing-source.ts";
import { VERSION } from "../../src/core/version.ts";
import { damageTable } from "../helpers/damage.ts";
import { samplePricing } from "../helpers/pricing.ts";

// Every test here spawns a real `bun` subprocess. This is headroom, not a fix for
// an observed failure: no test in this file exceeded the 5s default even under
// synthetic load 76 on 10 cores (slowest ~1.7s), so 10s is ~6x the worst seen.
setDefaultTimeout(10_000);

const cliPath = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/sample-session.jsonl", import.meta.url));
const tmpDir = join(tmpdir(), `cc-analyzer-cli-${process.pid}-${Date.now()}`);

beforeAll(async () => {
  mkdirSync(join(tmpDir, "claude", "projects", "proj-a"), { recursive: true });
  mkdirSync(join(tmpDir, "claude", "projects", "proj-b"), { recursive: true });
  mkdirSync(join(tmpDir, "state"), { recursive: true });
  mkdirSync(join(tmpDir, "project", "web"), { recursive: true });
  mkdirSync(join(tmpDir, "other-project"), { recursive: true });
  const sample = await Bun.file(fixture).text();
  writeFileSync(
    join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
    sample.replaceAll("/Users/dev/proj", join(tmpDir, "project")),
  );
  writeFileSync(
    join(tmpDir, "claude", "projects", "proj-b", "sess-2.jsonl"),
    sample
      .replaceAll("/Users/dev/proj", join(tmpDir, "other-project"))
      .replaceAll("sess-1", "sess-2"),
  );
  // Seed a fresh pricing cache so no spawned CLI ever touches the network.
  writeFileSync(
    join(tmpDir, "state", "pricing.json"),
    JSON.stringify({
      fetchedAt: Date.now(),
      formatVersion: CACHE_FORMAT_VERSION,
      table: samplePricing,
    }),
  );
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

/** Run the CLI in an isolated env (temp dirs, update check off, no TTY). */
async function run(
  args: string[],
  env: Record<string, string | undefined> = {},
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", cliPath, ...args], {
    cwd,
    env: {
      ...process.env,
      CC_ANALYZER_CLAUDE_DIR: join(tmpDir, "claude"),
      CC_ANALYZER_STATE_DIR: join(tmpDir, "state"),
      CC_ANALYZER_NO_UPDATE_CHECK: "1",
      CC_ANALYZER_TELEMETRY: "0",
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

describe("CLI dispatch & exit codes", () => {
  test("version prints the embedded version and exits 0", async () => {
    const r = await run(["version"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(VERSION);
  });

  test("an unknown command exits 2 with usage", async () => {
    const r = await run(["frobnicate"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown command");
  });

  test("sessions without a projectId exits 2", async () => {
    const r = await run(["sessions"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("missing <project>");
  });

  test("launching the TUI without a TTY exits non-zero with a hint", async () => {
    const r = await run([]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("needs a terminal");
  });

  test("serve rejects a non-numeric --port with exit 2", async () => {
    const r = await run(["serve", "--port=abc"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("invalid --port");
  });

  test("serve checks every --allow-host value before starting", async () => {
    const missing = await run(["serve", "--allow-host=ok.example", "--allow-host"]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("--allow-host needs a value");
    const invalid = await run(["serve", "--allow-host", "ok.example", "--allow-host=http://a/b"]);
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain("invalid --allow-host 'http://a/b'");
  });

  test("analyze --json emits clean JSON on stdout", async () => {
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--json",
    ]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout) as { totals: { turns: number } };
    expect(parsed.totals.turns).toBe(2);
  });

  test("analyze human output includes actionable diagnostics", async () => {
    const r = await run(["analyze", join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl")]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Actionable diagnostics");
    expect(r.stdout).toContain("No notable context or cost patterns");
  });

  test("analyze reports parse coverage, not just skipped lines", async () => {
    const r = await run(["analyze", join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl")]);
    expect(r.code).toBe(0);
    // The fixture parses cleanly but carries one future/unknown event type.
    expect(r.stdout).toContain(
      "(0 unparseable lines skipped, 1 kept as unknown events, of 10 lines)",
    );
  });

  test("analyze --json carries the session's parse coverage", async () => {
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--json",
    ]);
    const parsed = JSON.parse(r.stdout) as {
      parseCoverage: {
        lines: number;
        parseErrors: number;
        unknownEvents: number;
        bookkeepingEvents: number;
      };
    };
    expect(parsed.parseCoverage).toEqual({
      lines: 10,
      parseErrors: 0,
      unknownEvents: 1,
      bookkeepingEvents: 0,
    });
  });

  test("analyze with a missing session exits 1", async () => {
    const r = await run(["analyze", "does-not-exist"]);
    expect(r.code).toBe(1);
  });

  test("a bare id shared by two roots names the other copy; a path does not", async () => {
    const roots = ["one", "two"].map((name) => join(tmpDir, "copies", name));
    const sample = await Bun.file(fixture).text();
    const files = roots.map((root) => {
      mkdirSync(join(root, "projects", "p"), { recursive: true });
      const file = join(root, "projects", "p", "twin.jsonl");
      writeFileSync(file, sample);
      return file;
    });
    const env = {
      CC_ANALYZER_CLAUDE_DIR: roots.join(delimiter),
      CC_ANALYZER_STATE_DIR: join(tmpDir, "copies", "state"),
    };
    mkdirSync(env.CC_ANALYZER_STATE_DIR, { recursive: true });
    cpSync(join(tmpDir, "state", "pricing.json"), join(env.CC_ANALYZER_STATE_DIR, "pricing.json"));
    // Looking up an id must not create an index as a side effect.
    expect((await run(["analyze", "nobody"], env)).code).toBe(1);
    expect(existsSync(join(env.CC_ANALYZER_STATE_DIR, "index.db"))).toBe(false);
    for (const command of ["analyze", "doctor"]) {
      const bare = await run([command, "twin", "--json"], env);
      expect(bare.stderr).toContain("this id has another copy");
      for (const file of files) expect(bare.stderr).toContain(file);
      JSON.parse(bare.stdout); // the note stays off stdout
      const exact = await run([command, files[1] as string, "--json"], env);
      expect(exact.stderr).not.toContain("copy");
    }
    // `insights` can list a session whose main transcript is gone; its printed
    // command has to open it.
    const sub = join(roots[0] as string, "projects", "p", "gone", "subagents");
    mkdirSync(sub, { recursive: true });
    writeFileSync(
      join(sub, "agent-1.jsonl"),
      sample.replaceAll('"isSidechain":false', '"isSidechain":true'),
    );
    expect((await run(["index"], env)).code).toBe(0);
    const orphan = await run(["analyze", "gone"], env);
    expect(orphan.code).toBe(0);
    expect(orphan.stderr).toContain("main transcript of this session is gone");
  });

  test("doctor reports a structurally complete session as healthy", async () => {
    const path = join(tmpDir, "healthy.jsonl");
    writeFileSync(
      path,
      [
        {
          type: "user",
          uuid: "u1",
          parentUuid: null,
          sessionId: "healthy",
          message: { role: "user", content: "hello" },
        },
        {
          type: "assistant",
          uuid: "a1",
          parentUuid: "u1",
          sessionId: "healthy",
          message: { role: "assistant", content: [{ type: "text", text: "done" }] },
        },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n"),
    );
    try {
      const r = await run(["doctor", path]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("Session health: healthy");
      expect(r.stdout).toContain("0 parse errors · 0 unknown events");
      expect(r.stdout).toContain("No structural health problems were detected");
      expect(r.stdout).toContain("Read-only check");
    } finally {
      rmSync(path, { force: true });
    }
  });

  test("doctor --json reports findings and exits 1 for a damaged session", async () => {
    const path = join(tmpDir, "damaged.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        sessionId: "broken",
        message: { role: "user", content: "unfinished" },
      })}\nnot-json\n`,
    );
    try {
      const r = await run(["doctor", path, "--json"]);
      expect(r.code).toBe(1);
      const report = JSON.parse(r.stdout) as {
        status: string;
        findings: Array<{ code: string }>;
      };
      expect(report.status).toBe("damaged");
      expect(report.findings.map((finding) => finding.code)).toContain("unparseable-lines");
    } finally {
      rmSync(path, { force: true });
    }
  });

  test("doctor without a session exits 2", async () => {
    const r = await run(["doctor"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("missing <id|path>");
  });

  test("projects lists the fixture projects", async () => {
    const r = await run(["projects"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("2 projects");
  });

  // A quick command exits in ~100ms, far too little for a cold TLS handshake,
  // and `process.exit()` kills an in-flight socket outright. The event is
  // therefore delivered by a detached child that outlives its parent.
  //
  // This pins that down CAUSALLY rather than by timing. An earlier version
  // asserted the request arrived *after* the parent exited, which a loaded
  // machine can legitimately violate: with the parent descheduled, the freshly
  // booted child can connect first (it failed ~30-50% of runs under CPU
  // contention). What cannot vary is who keeps the connection open: the server
  // holds its response until the test releases it, so a sender that died with
  // the parent shows up as an aborted request, while a surviving poster does not.
  test("a quick command's telemetry is delivered by a process that outlives it", async () => {
    let body: { props?: { name?: string } } | undefined;
    let aborted = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        req.signal.addEventListener("abort", () => {
          aborted = true;
        });
        body = (await req.json()) as { props?: { name?: string } };
        await gate;
        return new Response("", { status: 202 });
      },
    });
    try {
      const r = await run(["projects"], {
        CC_ANALYZER_TELEMETRY_URL: server.url.origin,
        CC_ANALYZER_TELEMETRY: "1",
        DO_NOT_TRACK: undefined,
        CI: undefined,
      });
      // The parent has exited. Nothing waits on the poster, so give it room to
      // boot and connect.
      expect(r.code).toBe(0);
      for (let i = 0; i < 200 && !body; i++) await Bun.sleep(25);
      expect(body?.props?.name).toBe("projects");
      // Let a dead sender's socket be torn down and reported before asserting.
      await Bun.sleep(300);
      expect(aborted).toBe(false);
    } finally {
      release();
      server.stop(true);
    }
  });

  test("the poster subcommand is hidden from help and prints nothing", async () => {
    const help = await run(["help"]);
    expect(help.stdout).not.toContain("__telemetry-post");
    // Reachable by hand, but silent and successful — it is a beacon, not a command.
    const r = await run(["__telemetry-post"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("stats presents a structured, ANSI-free report when piped", async () => {
    expect((await run(["index"])).code).toBe(0);
    const r = await run(["stats"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("◆ cc-analyzer · portfolio");
    expect(r.stdout).toContain("▸ Activity");
    expect(r.stdout).toContain("▸ Efficiency & reliability");
    expect(r.stdout).toContain("✓ Read-only · session data stayed local");
    expect(r.stdout).not.toContain("\u001B[");
  });

  test("stats --current scopes the report from a nested working directory", async () => {
    expect((await run(["index"])).code).toBe(0);
    const portfolio = JSON.parse((await run(["stats", "--json"])).stdout) as {
      scope: { type: string };
      index: { stale: boolean; lastRefreshedAt: string | null };
      summary: { sessions: number; projects: number };
    };
    expect(portfolio.scope).toEqual({ type: "portfolio" });
    expect(portfolio.index.stale).toBe(false);
    expect(portfolio.index.lastRefreshedAt).not.toBeNull();
    expect(portfolio.summary).toMatchObject({ sessions: 2, projects: 2 });

    const projectPath = join(tmpDir, "project");
    const nested = join(projectPath, "web");
    const r = await run(["stats", "--current", "--json"], {}, nested);
    expect(r.code, r.stderr).toBe(0);
    const parsed = JSON.parse(r.stdout) as {
      scope: { type: string; projectId: string; projectPath: string };
      summary: { sessions: number; projects: number };
      byProject: { projectPath: string | null }[];
    };
    expect(parsed.scope).toEqual({
      type: "project",
      projectId: expect.stringMatching(/^[0-9a-f]{8}~proj-a$/),
      projectPath,
    });
    expect(parsed.summary.sessions).toBe(1);
    expect(parsed.summary.projects).toBe(1);
    expect(parsed.byProject).toEqual([]);

    const human = await run(["stats", "--current"], {}, nested);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain(`◆ cc-analyzer · ${projectPath}`);
    expect(human.stdout).toContain("· 1 session ·");
    expect(human.stdout).not.toContain("Top projects by cost");
  });

  test("stats --current explains when the working directory is not indexed", async () => {
    const r = await run(["stats", "--current"], {}, tmpDir);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("No indexed Claude Code project contains");
    expect(r.stderr).toContain("cc-analyzer index");
  });

  test('cost-basis shows "api" by default', async () => {
    const r = await run(["cost-basis"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("api");
  });

  test("cost-basis sets and round-trips subscription, then resets to api", async () => {
    try {
      const set = await run(["cost-basis", "subscription"]);
      expect(set.code, set.stderr).toBe(0);
      expect(set.stdout).toContain("subscription");

      const show = await run(["cost-basis"]);
      expect(show.code).toBe(0);
      expect(show.stdout).toContain("subscription");
    } finally {
      // Reset so later tests in this shared state dir see the default basis.
      expect((await run(["cost-basis", "api"])).code).toBe(0);
    }
  });

  test("cost-basis rejects an unknown value", async () => {
    const r = await run(["cost-basis", "bogus"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: cc-analyzer cost-basis");
  });

  test("stats carries the subscription framing note, and omits it for api", async () => {
    expect((await run(["index"])).code).toBe(0);

    const apiRun = await run(["stats"]);
    expect(apiRun.code, apiRun.stderr).toBe(0);
    expect(apiRun.stdout).not.toContain("API-equivalent value");

    try {
      expect((await run(["cost-basis", "subscription"])).code).toBe(0);
      const subRun = await run(["stats"]);
      expect(subRun.code, subRun.stderr).toBe(0);
      expect(subRun.stdout).toContain("API-equivalent value");
      expect(subRun.stdout).toContain("not a bill");
    } finally {
      expect((await run(["cost-basis", "api"])).code).toBe(0);
    }
  });

  test("audit reports the inventory and its findings, and --json is clean", async () => {
    // An installed setup that the fixture sessions never touch.
    mkdirSync(join(tmpDir, "claude", "skills", "tidy"), { recursive: true });
    writeFileSync(join(tmpDir, "claude", "skills", "tidy", "SKILL.md"), "# tidy\n");
    mkdirSync(join(tmpDir, "claude", "agents"), { recursive: true });
    writeFileSync(join(tmpDir, "claude", "agents", "reviewer.md"), "# reviewer\n");
    try {
      expect((await run(["index"])).code).toBe(0);

      const human = await run(["audit"]);
      expect(human.code, human.stderr).toBe(0);
      expect(human.stdout).toContain("◆ cc-analyzer · setup audit");
      expect(human.stdout).toContain("▸ Inventory");
      expect(human.stdout).toContain("▸ Findings");
      expect(human.stdout).toContain("Machine-local and historical");
      expect(human.stdout).not.toContain("[");

      const parsed = JSON.parse((await run(["audit", "--json"])).stdout) as {
        counts: { skills: number; agents: number };
        findings: { code: string; subject: string }[];
      };
      expect(parsed.counts).toMatchObject({ skills: 1, agents: 1 });
      expect(parsed.findings.map((f) => f.code).sort()).toEqual(["unused-agent", "unused-skill"]);
    } finally {
      rmSync(join(tmpDir, "claude", "skills"), { recursive: true, force: true });
      rmSync(join(tmpDir, "claude", "agents"), { recursive: true, force: true });
      rmSync(join(tmpDir, "claude", "agents.tmp"), { force: true });
    }
  });

  test("audit rolls installed plugins up into a Plugins table and the JSON", async () => {
    const plugin = join(tmpDir, "claude", "plugins", "toolkit");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(plugin, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "toolkit" }),
    );
    mkdirSync(join(plugin, "skills", "deploy"), { recursive: true });
    writeFileSync(join(plugin, "skills", "deploy", "SKILL.md"), "# deploy\n");
    try {
      expect((await run(["index"])).code).toBe(0);

      const human = await run(["audit"]);
      expect(human.code, human.stderr).toBe(0);
      expect(human.stdout).toContain("▸ Plugins");
      expect(human.stdout).toContain("toolkit");
      // The turn-$ column carries the shared skill-cost caveat.
      expect(human.stdout).toContain("Turn-scoped cost is the cost of the turns");

      const parsed = JSON.parse((await run(["audit", "--json"])).stdout) as {
        plugins: { plugin: string; skillsShipped: number; skillsUsed: number }[];
        findings: { code: string; subject: string }[];
      };
      expect(parsed.plugins).toHaveLength(1);
      expect(parsed.plugins[0]).toMatchObject({
        plugin: "toolkit",
        skillsShipped: 1,
        skillsUsed: 0,
      });
      // One finding for the dead plugin, not one per shipped component.
      expect(parsed.findings.filter((f) => f.code === "unused-skill")).toEqual([]);
      expect(parsed.findings.map((f) => f.code)).toContain("unused-plugin");
    } finally {
      rmSync(join(tmpDir, "claude", "plugins"), { recursive: true, force: true });
    }
  });

  test("insights renders ranked portfolio findings, and --json is clean", async () => {
    expect((await run(["index"])).code).toBe(0);

    const human = await run(["insights"]);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain("◆ cc-analyzer · portfolio insights");
    expect(human.stdout).toContain("▸ Findings");
    // Two tiny fixture sessions cross no conservative threshold.
    expect(human.stdout).toContain("rules checked");
    expect(human.stdout).not.toContain("[");

    const parsed = JSON.parse((await run(["insights", "--json"])).stdout) as {
      code: string;
      severity: string;
    }[];
    expect(Array.isArray(parsed)).toBe(true);
  });

  // The fixture sessions are dated 2026-07-01 (a Wednesday), i.e. the ISO week
  // 2026-06-29 → 2026-07-05.
  const FIXTURE_WEEK = "2026-07-01";

  test("report renders the weekly digest for the requested week", async () => {
    expect((await run(["index"])).code).toBe(0);

    const human = await run(["report", "--week", FIXTURE_WEEK]);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain("◆ cc-analyzer · weekly digest");
    expect(human.stdout).toContain("2026-06-29 → 2026-07-05 · vs 2026-06-22 → 2026-06-28");
    expect(human.stdout).toContain("▸ Summary");
    expect(human.stdout).toContain("▸ Insights · current state, whole portfolio");
    // Both fixture sessions started in that week.
    expect(human.stdout).toContain("sessions");
    expect(human.stdout).not.toContain("\u001B[");
  });

  test("report --md prints paste-ready markdown, --json the plain digest", async () => {
    const md = await run(["report", `--week=${FIXTURE_WEEK}`, "--md"]);
    expect(md.code, md.stderr).toBe(0);
    expect(md.stdout.startsWith("## Claude Code weekly digest — 2026-06-29 → 2026-07-05")).toBe(
      true,
    );
    expect(md.stdout).toContain("### Summary");
    expect(md.stdout).toContain("Generated by `cc-analyzer report`.");
    expect(md.stdout).not.toContain("\u001B[");

    const parsed = JSON.parse((await run(["report", "--week", FIXTURE_WEEK, "--json"])).stdout) as {
      period: { start: string; end: string };
      headline: { sessions: { current: number } };
      insights: unknown[];
    };
    expect(parsed.period).toEqual({ start: "2026-06-29", end: "2026-07-05" });
    expect(parsed.headline.sessions.current).toBe(2);
    expect(Array.isArray(parsed.insights)).toBe(true);
    // `knownLabels` is a render aid, not data: it never ships in the JSON.
    expect("knownLabels" in parsed).toBe(false);
  });

  test("report --redact names no project in any of its three forms", async () => {
    const full = await run(["report", "--week", FIXTURE_WEEK, "--md"]);
    expect(full.stdout).toContain("Private: includes project names and paths");
    for (const form of [[], ["--md"], ["--json"]]) {
      const r = await run(["report", "--week", FIXTURE_WEEK, "--redact", ...form]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("Project 1");
      expect(r.stdout).not.toContain(tmpDir);
      expect(r.stdout).not.toContain("proj-");
    }
  });

  test("report defaults to the last complete week; an empty one is not an error", async () => {
    const r = await run(["report"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("◆ cc-analyzer · weekly digest");
  });

  test("report rejects a --week with no value instead of eating the next flag", async () => {
    for (const args of [
      ["report", "--week"],
      ["report", "--week", "--md"],
      ["report", "--week="],
    ]) {
      const r = await run(args);
      expect(r.code, r.stderr).toBe(2);
      expect(r.stderr).toContain("missing value for --week");
      expect(r.stdout).toBe("");
    }
  });

  test("report: an inline --week=-value is a value (rejected as a bad date), not 'missing'", async () => {
    const r = await run(["report", "--week=-2026-06-30"]);
    expect(r.code, r.stderr).toBe(2);
    expect(r.stderr).not.toContain("missing value for --week");
  });

  test("report refuses --md and --json together", async () => {
    const r = await run(["report", "--md", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("cannot be used together");
    expect(r.stdout).toBe("");
  });

  test("report refuses a week that has not started, and says why", async () => {
    const r = await run(["report", "--week", "2098-01-01"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("has not started yet (today is ");
    expect(r.stdout).toBe("");
  });

  test("report rejects a malformed --week and refuses an empty index", async () => {
    const bad = await run(["report", "--week", "last-monday"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("invalid --week");

    const emptyState = join(tmpDir, "empty-state");
    mkdirSync(emptyState, { recursive: true });
    try {
      const empty = await run(["report"], { CC_ANALYZER_STATE_DIR: emptyState });
      expect(empty.code).toBe(1);
      expect(empty.stderr).toContain("Index is empty");
    } finally {
      rmSync(emptyState, { recursive: true, force: true });
    }
  });

  test("index --check reports portfolio parse coverage from the indexed rows", async () => {
    const r = await run(["index", "--check"]);
    expect(r.code).toBe(0);
    // Two fixture sessions × 10 lines, one unknown event type each.
    expect(r.stdout).toContain("Parse coverage: 90.00% of 20 indexed lines fully parsed");
    expect(r.stdout).toContain("(0 unreadable, 2 unknown events)");
  });

  test("index --check reports exact stale counts without refreshing", async () => {
    expect((await run(["index", "--check"])).code).toBe(0);
    const added = join(tmpDir, "claude", "projects", "proj-b", "new-session.jsonl");
    writeFileSync(added, "{}\n");
    try {
      const stale = await run(["index", "--check"]);
      expect(stale.code).toBe(1);
      expect(stale.stdout).toContain("Index is stale: 1 new, 0 changed, 0 deleted sessions.");
    } finally {
      rmSync(added, { force: true });
    }
  });
});

describe("Claude data directories", () => {
  const second = join(tmpDir, "claude-2");

  test("--claude-dir= overrides the environment for one invocation", async () => {
    const r = await run([`--claude-dir=${second}`, "projects"]);
    expect(r.code, r.stderr).toBe(0);
    // The second root is empty, so the env-configured projects must not appear.
    expect(r.stdout).toContain("No projects found under:");
    expect(r.stdout).toContain(second);
  });

  test("the flag may appear before the command", async () => {
    const r = await run([`--claude-dir=${second}`, "projects"]);
    expect(r.code, r.stderr).toBe(0);
    const after = await run(["projects", `--claude-dir=${second}`]);
    expect(after.stdout).toBe(r.stdout);
  });

  test("the flag is stripped from argv rather than read as a positional", async () => {
    // Without stripping, the path would land in positional[0] and be taken as
    // the project id, so this would fail on a missing operand instead.
    const r = await run([`--claude-dir=${second}`, "sessions"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("missing <project>");
  });

  test("the space-separated form is rejected rather than silently ignored", async () => {
    const r = await run(["--claude-dir", second, "projects"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--claude-dir=<path>");
  });

  test("a valueless flag exits 2", async () => {
    const r = await run(["--claude-dir=", "projects"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("needs a path");
  });

  test("several roots are analyzed together, each project tagged with its dir", async () => {
    mkdirSync(join(second, "projects", "proj-c"), { recursive: true });
    const sample = readFileSync(fixture, "utf8");
    writeFileSync(join(second, "projects", "proj-c", "sess-3.jsonl"), sample);
    try {
      const r = await run([`--claude-dir=${join(tmpDir, "claude")}:${second}`, "projects"]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("3 projects");
      expect(r.stdout).toContain("claude dir");
    } finally {
      rmSync(second, { recursive: true, force: true });
    }
  });

  test("the empty state names the directories actually searched", async () => {
    const r = await run([`--claude-dir=${join(tmpDir, "nowhere")}`, "projects"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(join(tmpDir, "nowhere"));
    expect(r.stdout).toContain("--claude-dir");
  });

  test("claude-dir reports the resolved dirs and where they came from", async () => {
    const r = await run(["claude-dir"], { CC_ANALYZER_CLAUDE_DIR: undefined });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Reading Claude Code data from:");
  });

  test("claude-dir does not nudge a working setup to configure anything", async () => {
    // The default ~/.claude and an inherited CLAUDE_CONFIG_DIR persist nothing
    // and are both fine; telling those users to set something reads as a fault.
    const r = await run(["claude-dir"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(join(tmpDir, "claude"));
    expect(r.stdout).not.toContain("claude-dir set");
    expect(r.stdout).not.toContain("No Claude sessions found");
  });

  test("claude-dir marks a directory with no projects/ and then offers a fix", async () => {
    const r = await run(["claude-dir"], { CC_ANALYZER_CLAUDE_DIR: join(tmpDir, "nowhere") });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("no projects/ directory");
    expect(r.stdout).toContain("No Claude sessions found");
    expect(r.stdout).toContain("cc-analyzer claude-dir set");
  });

  test("claude-dir honours CLAUDE_CONFIG_DIR when nothing else is configured", async () => {
    const r = await run(["claude-dir"], {
      CC_ANALYZER_CLAUDE_DIR: undefined,
      CLAUDE_CONFIG_DIR: second,
    });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(second);
    expect(r.stdout).toContain("CLAUDE_CONFIG_DIR");
  });

  test("claude-dir set/add/remove persist, and reset clears", async () => {
    const prefsState = join(tmpDir, "prefs-state");
    mkdirSync(prefsState, { recursive: true });
    const env = { CC_ANALYZER_STATE_DIR: prefsState, CC_ANALYZER_CLAUDE_DIR: undefined };
    try {
      expect((await run(["claude-dir", "set", second], env)).code).toBe(0);
      const added = await run(["claude-dir", "add", join(tmpDir, "claude")], env);
      expect(added.stdout).toContain(second);
      expect(added.stdout).toContain(join(tmpDir, "claude"));

      const removed = await run(["claude-dir", "remove", second], env);
      expect(removed.code).toBe(0);
      expect(removed.stdout).not.toContain(`${second}  (`);

      const reset = await run(["claude-dir", "reset"], env);
      expect(reset.code).toBe(0);
      expect(reset.stdout).toContain("Cleared.");
    } finally {
      rmSync(prefsState, { recursive: true, force: true });
    }
  });

  // The index always covers every configured directory, so a one-invocation
  // scope is either ignored (reads) or destructive (`index` prunes the rest).
  for (const cmd of ["index", "stats", "audit", "insights", "report", "serve"]) {
    test(`--claude-dir is refused on \`${cmd}\`, which reads the index`, async () => {
      const r = await run([`--claude-dir=${second}`, cmd]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("--claude-dir cannot be used with");
      expect(r.stderr).toContain("cc-analyzer claude-dir set <path>");
    });
  }

  test("the refusal on `index` names the destructive consequence, not just the no-op", async () => {
    const r = await run([`--claude-dir=${second}`, "index"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("drop the rows");
  });

  test("--claude-dir still works on the commands that read session files", async () => {
    for (const cmd of [["projects"], ["sessions"], ["analyze"], ["doctor"]]) {
      const r = await run([`--claude-dir=${second}`, ...cmd]);
      // 0 or a usage/not-found code — anything but the guard's refusal.
      expect(r.stderr).not.toContain("--claude-dir cannot be used with");
    }
  });

  test("the env override is not guarded — it stays the test/CI escape hatch", async () => {
    // Every other CLI test drives index-backed commands through this variable.
    const r = await run(["stats"], { CC_ANALYZER_CLAUDE_DIR: join(tmpDir, "claude") });
    expect(r.stderr).not.toContain("cannot be used with");
  });

  test("the first `add` keeps the root already in effect", async () => {
    // With nothing persisted, the effective root comes from a lower tier. Since
    // the prefs tier is exclusive, writing a one-element list would silently
    // drop it — and the next `index` would prune every one of its rows.
    const prefsState = join(tmpDir, "add-state");
    mkdirSync(prefsState, { recursive: true });
    const inEffect = join(tmpDir, "claude");
    try {
      const r = await run(["claude-dir", "add", second], {
        CC_ANALYZER_STATE_DIR: prefsState,
        CC_ANALYZER_CLAUDE_DIR: undefined,
        CLAUDE_CONFIG_DIR: inEffect,
      });
      expect(r.code, r.stderr).toBe(0);
      // Both the previously-effective root and the newly added one.
      expect(r.stdout).toContain(inEffect);
      expect(r.stdout).toContain(second);

      const stored = JSON.parse(readFileSync(join(prefsState, "prefs.json"), "utf8")) as {
        claudeDirs: string[];
      };
      expect(stored.claudeDirs).toEqual([inEffect, second]);
    } finally {
      rmSync(prefsState, { recursive: true, force: true });
    }
  });

  test("`set` still replaces rather than appending", async () => {
    const prefsState = join(tmpDir, "set-state");
    mkdirSync(prefsState, { recursive: true });
    try {
      const env = {
        CC_ANALYZER_STATE_DIR: prefsState,
        CC_ANALYZER_CLAUDE_DIR: undefined,
        CLAUDE_CONFIG_DIR: join(tmpDir, "claude"),
      };
      await run(["claude-dir", "set", second], env);
      const stored = JSON.parse(readFileSync(join(prefsState, "prefs.json"), "utf8")) as {
        claudeDirs: string[];
      };
      expect(stored.claudeDirs).toEqual([second]);
    } finally {
      rmSync(prefsState, { recursive: true, force: true });
    }
  });

  test("`sessions` accepts a bare project name, not just the stored id", async () => {
    // Stored ids are root-qualified; nobody should have to type a hash.
    const r = await run(["sessions", "proj-a"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("sess-1");
  });

  test("`sessions` accepts the full stored id too", async () => {
    const list = await run(["projects"]);
    expect(list.code, list.stderr).toBe(0);
    // Round-trip through the index-independent path: resolve, then use.
    const r = await run(["sessions", "proj-a"]);
    expect(r.code).toBe(0);
  });

  test("an ambiguous bare name lists the candidates instead of picking one", async () => {
    // Same encoded project name under two roots — the collision the id scheme
    // exists to preserve. Silently choosing one would be the old failure mode.
    const other = join(tmpDir, "amb-root");
    mkdirSync(join(other, "projects", "proj-a"), { recursive: true });
    writeFileSync(join(other, "projects", "proj-a", "s.jsonl"), readFileSync(fixture, "utf8"));
    try {
      const r = await run([
        `--claude-dir=${join(tmpDir, "claude")}:${other}`,
        "sessions",
        "proj-a",
      ]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("matches 2 projects");
      expect(r.stderr).toContain("Use the full id");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("an unknown project name is reported as unknown", async () => {
    const r = await run(["sessions", "-no-such-project"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("No project");
  });

  test("`add` does not bake a one-invocation --claude-dir root into prefs", async () => {
    // The flag is scoped to a single command; persisting it would silently make
    // a throwaway directory permanent, and drop the real one on the next index.
    const prefsState = join(tmpDir, "transient-state");
    mkdirSync(prefsState, { recursive: true });
    const persistent = join(tmpDir, "claude");
    try {
      const r = await run([`--claude-dir=${second}`, "claude-dir", "add", join(tmpDir, "added")], {
        CC_ANALYZER_STATE_DIR: prefsState,
        CC_ANALYZER_CLAUDE_DIR: undefined,
        CLAUDE_CONFIG_DIR: persistent,
      });
      expect(r.code, r.stderr).toBe(0);
      const stored = JSON.parse(readFileSync(join(prefsState, "prefs.json"), "utf8")) as {
        claudeDirs: string[];
      };
      // The persistent root plus the added one — not the flag's.
      expect(stored.claudeDirs).toEqual([persistent, join(tmpDir, "added")]);
      expect(stored.claudeDirs).not.toContain(second);
      // …and the confirmation admits the flag is still overriding.
      expect(r.stdout).toContain("overriding the stored list");
    } finally {
      rmSync(prefsState, { recursive: true, force: true });
    }
  });

  test("archive alias current maps the working directory and commits it", async () => {
    const stateDir = join(tmpDir, "alias-current-state");
    const archiveDir = join(tmpDir, "alias-current-archive");
    const projectDir = join(tmpDir, "project");
    const env = { CC_ANALYZER_STATE_DIR: stateDir, PWD: projectDir };
    const configured = await run(["archive", "set", archiveDir], env, projectDir);
    expect(configured.code, configured.stderr).toBe(0);
    // Alias edits are stored per computer, so they need a recorded identity.
    const kept = await run(["archive", "machine", "keep"], env, projectDir);
    expect(kept.code, kept.stderr).toBe(0);
    const set = await run(["archive", "alias", "current", "Acme App"], env, projectDir);
    expect(set.code, set.stderr).toBe(0);
    expect(set.stdout).toContain("Commit created locally");
    const listed = await run(["archive", "alias", "list"], env, projectDir);
    expect(listed.stdout).toContain(projectDir);
    expect(listed.stdout).toContain("Acme App");
  });

  test("a used archive that is gone stops writes until --new is given", async () => {
    const archiveDir = join(tmpDir, "gone-archive");
    const env = { CC_ANALYZER_STATE_DIR: join(tmpDir, "gone-archive-state") };
    expect((await run(["archive", "set", archiveDir], env)).code).toBe(0);
    expect((await run(["archive", "run"], env)).code).toBe(0);
    rmSync(archiveDir, { recursive: true });

    for (const args of [
      ["archive", "run"],
      ["archive", "alias", "set", "/tmp/x", "X"],
      ["archive", "alias", "remove", "/tmp/x"],
      ["archive", "alias", "current", "X"],
    ]) {
      const refused = await run(args, env);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("cc-analyzer archive run --new");
      expect(await Bun.file(join(archiveDir, ".git", "HEAD")).exists()).toBe(false);
    }

    expect((await run(["archive", "run", "--new"], env)).code).toBe(0);
    expect(await Bun.file(join(archiveDir, ".git", "HEAD")).exists()).toBe(true);
    // Nothing is missing any more, and the flag belongs to `run` alone.
    expect((await run(["archive", "run", "--new"], env)).code).toBe(1);
    expect((await run(["archive", "show", "--new"], env)).code).toBe(2);
  });

  test("archive alias current preserves the shell's logical PWD spelling", async () => {
    const stateDir = join(tmpDir, "alias-logical-state");
    const archiveDir = join(tmpDir, "alias-logical-archive");
    const logicalPath = "/logical/path/to/acme";
    const env = { CC_ANALYZER_STATE_DIR: stateDir, PWD: logicalPath };
    expect((await run(["archive", "set", archiveDir], env)).code).toBe(0);
    expect((await run(["archive", "machine", "keep"], env)).code).toBe(0);
    const set = await run(
      ["archive", "alias", "current", "Acme App"],
      env,
      join(tmpDir, "project"),
    );
    expect(set.code, set.stderr).toBe(0);
    const listed = await run(["archive", "alias", "list"], env);
    expect(listed.stdout).toContain(logicalPath);
    expect(listed.stdout).not.toContain(join(tmpDir, "project"));
  });

  test("archive alias current requires a name", async () => {
    const r = await run(["archive", "alias", "current"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("current <name>");
  });

  test("claude-dir rejects a bad subcommand and a missing operand", async () => {
    expect((await run(["claude-dir", "frobnicate"])).code).toBe(2);
    expect((await run(["claude-dir", "add"])).code).toBe(2);
  });
});

describe("argument handling", () => {
  test("--help after any subcommand prints help and never acts", async () => {
    for (const cmd of ["update", "index", "serve", "analyze", "sessions", "doctor"]) {
      const r = await run([cmd, "--help"]);
      expect(r.code, cmd).toBe(0);
      expect(r.stdout, cmd).toContain("Usage:");
    }
    const short = await run(["analyze", "-h"]);
    expect(short.code).toBe(0);
    expect(short.stdout).toContain("Usage:");
  });

  test("an unknown flag is an error on commands with a known flag set", async () => {
    for (const cmd of ["stats", "report", "audit", "insights", "doctor"]) {
      const r = await run([cmd, "--bogus"]);
      expect(r.code, cmd).toBe(2);
      expect(r.stderr, cmd).toContain("unknown flag '--bogus'");
    }
  });

  test("an unknown command reports on stderr and exits 2", async () => {
    const r = await run(["frobnicate"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown command 'frobnicate'");
    expect(r.stdout).toBe("");
  });

  test("serve validates --port/--host in the space form too", async () => {
    expect((await run(["serve", "--port", "nope"])).code).toBe(2);
    expect((await run(["serve", "--port", "99999"])).code).toBe(2);
    expect((await run(["serve", "--host="])).code).toBe(2);
    expect((await run(["serve", "--port"])).code).toBe(2);
  });

  test("a flag with no value does not swallow the next flag", async () => {
    const r = await run(["analyze", fixture, "--out", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--out needs a value");
  });

  test("claude-dir set rejects extra paths", async () => {
    const r = await run(["claude-dir", "set", "/a", "/b"]);
    expect(r.code).toBe(2);
  });
});

describe("setup mistakes are explained", () => {
  const scratch = (name: string) => {
    const dir = join(tmpDir, name);
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(
      join(dir, "state", "pricing.json"),
      readFileSync(join(tmpDir, "state", "pricing.json")),
    );
    return { dir, env: { CC_ANALYZER_STATE_DIR: join(dir, "state") } };
  };

  test("a data directory without sessions never sends the user in a circle", async () => {
    const { dir, env } = scratch("empty-root");
    const wrong = { ...env, CC_ANALYZER_CLAUDE_DIR: join(dir, "nowhere") };
    // Never indexed: `index` is the right next step.
    expect((await run(["stats"], wrong)).stderr).toContain("Run `cc-analyzer index` first");
    const index = await run(["index"], wrong);
    expect(index.code).toBe(0);
    expect(index.stderr).toContain(join(dir, "nowhere"));
    expect(index.stderr).toContain("claude-dir set");
    for (const cmd of [["stats"], ["audit"], ["insights"], ["report"], ["index", "--check"]]) {
      const r = await run(cmd, wrong);
      expect(r.stderr, cmd.join(" ")).toContain(join(dir, "nowhere"));
      expect(r.stderr, cmd.join(" ")).not.toContain("index` first");
    }
  });

  test("claude-dir set warns about a directory without projects/ and suggests the parent", async () => {
    const { env } = scratch("projects-dir");
    const inner = join(tmpDir, "claude", "projects");
    const r = await run(["claude-dir", "set", inner], env);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("no projects/ directory");
    expect(r.stderr).toContain(`Did you mean '${join(tmpDir, "claude")}'?`);
  });

  test("an unavailable archive does not break reads, and unset forgets it", async () => {
    const { dir, env } = scratch("archive-gone");
    const repo = join(dir, "not-there");
    expect((await run(["archive", "set", repo], env)).code).toBe(0);
    for (const cmd of [["index"], ["stats"], ["projects"], ["index", "--check"]]) {
      const r = await run(cmd, env);
      expect(r.code, cmd.join(" ")).toBe(0);
      expect(r.stderr, cmd.join(" ")).toContain("archive unset");
    }
    const unset = await run(["archive", "unset"], env);
    expect(unset.code).toBe(0);
    expect(unset.stdout).toContain(repo);
    expect((await run(["archive", "show"], env)).stdout).toContain("(not configured)");
    expect((await run(["stats"], env)).stderr).toBe("");
  });

  test("a damaged index is named by reports and replaced by index", async () => {
    const { dir, env } = scratch("damaged");
    const index = join(dir, "state", "index.db");
    const corrupt = `${index}.corrupt`;
    expect((await run(["index"], env)).code).toBe(0);
    const good = (await run(["stats"], env)).stdout;

    damageTable(index, "sessions");
    for (const cmd of [["stats"], ["index", "--check"]]) {
      const r = await run(cmd, env);
      expect(r.code, cmd.join(" ")).toBe(1);
      expect(r.stderr, cmd.join(" ")).toContain(index);
      expect(r.stderr, cmd.join(" ")).toContain("index --rebuild");
      expect(existsSync(corrupt)).toBe(false);
    }
    const repaired = await run(["index"], env);
    expect(repaired.code).toBe(0);
    expect(repaired.stderr).toContain(corrupt);
    expect((await run(["stats"], env)).stdout).toBe(good);

    // An incremental run does not read this table; a rebuild checks everything.
    rmSync(corrupt);
    damageTable(index, "usage_keys");
    const rebuilt = await run(["index", "--rebuild"], env);
    expect(rebuilt.code).toBe(0);
    expect(rebuilt.stderr).toContain(corrupt);
    expect((await run(["index", "--rebuild"], env)).stderr).not.toContain("damaged");
  });

  test("a setting that cannot be saved is an error", async () => {
    const { dir, env } = scratch("unsaved");
    mkdirSync(join(dir, "state", "prefs.json"));
    for (const cmd of [
      ["cost-basis", "subscription"],
      ["archive", "index", "on"],
    ]) {
      const r = await run(cmd, env);
      expect(r.code, cmd.join(" ")).toBe(1);
      expect(r.stderr, cmd.join(" ")).toContain("Could not save the setting");
      expect(r.stdout, cmd.join(" ")).toBe("");
    }
  });
});
