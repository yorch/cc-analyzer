import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_FORMAT_VERSION } from "../../src/core/pricing-source.ts";
import { samplePricing } from "../helpers/pricing.ts";

// Spawns real `bun` subprocesses; see test/cli/cli.test.ts for the measurement.
setDefaultTimeout(10_000);

const cliPath = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/sample-session.jsonl", import.meta.url));
const tmpDir = join(tmpdir(), `cc-analyzer-export-${process.pid}-${Date.now()}`);

beforeAll(async () => {
  mkdirSync(join(tmpDir, "claude", "projects", "proj-a"), { recursive: true });
  mkdirSync(join(tmpDir, "state"), { recursive: true });
  const sample = await Bun.file(fixture).text();
  writeFileSync(
    join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
    sample.replaceAll("/Users/dev/proj", join(tmpDir, "project")),
  );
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

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", cliPath, ...args], {
    env: {
      ...process.env,
      CC_ANALYZER_CLAUDE_DIR: join(tmpDir, "claude"),
      CC_ANALYZER_STATE_DIR: join(tmpDir, "state"),
      CC_ANALYZER_NO_UPDATE_CHECK: "1",
      CC_ANALYZER_TELEMETRY: "0",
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

describe("analyze export", () => {
  test("analyze --md emits markdown with expected sections", async () => {
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--md",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("# Session:");
    expect(r.stdout).toContain("## Overview");
    expect(r.stdout).toContain("## Health");
  });

  test("analyze --html emits standalone html", async () => {
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--html",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("<!doctype html>");
    expect(r.stdout).toContain("cc-analyzer");
  });

  test("analyze --md --redact hides prompt", async () => {
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--md",
      "--redact",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("[redacted]");
    expect(r.stdout).toContain("Redacted export");
  });

  test("analyze --json --redact strips PII fields", async () => {
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--json",
      "--redact",
    ]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.stdout) as Record<string, unknown> & { turns: { prompt: string }[] };
    expect(j.title).toBe("[redacted]");
    expect(j.projectPath).toBe("[redacted]");
    expect(j.filesTouched).not.toContain("hello.ts");
    expect(j.turns[0]?.prompt).toBe("[redacted]");
  });

  test("analyze --md --out writes file", async () => {
    const out = join(tmpDir, "out.md");
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--md",
      "--out",
      out,
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Wrote md export");
    expect(readFileSync(out, "utf8")).toContain("# Session:");
  });

  test("analyze --md --out with directory auto-names", async () => {
    const dir = join(tmpDir, "export-dir");
    mkdirSync(dir, { recursive: true });
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--md",
      "--out",
      dir,
    ]);
    expect(r.code).toBe(0);
    // should write cc-analyzer-sess-1.md inside dir
    expect(existsSync(join(dir, "cc-analyzer-sess-1.md"))).toBe(true);
  });

  test("--out never replaces a file silently, and --force only an earlier report", async () => {
    const dir = join(tmpDir, "overwrite");
    mkdirSync(dir);
    const session = join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl");
    const analyze = (...args: string[]) => run(["analyze", session, ...args]);

    // Redacted and full never share a name.
    const redacted = await analyze("--md", "--redact", "--out", dir);
    expect(redacted.code).toBe(0);
    expect(redacted.stderr).toContain("Redacted export:");
    expect((await analyze("--md", "--out", dir)).stderr).toContain("contains prompts");
    const shared = join(dir, "cc-analyzer-sess-1-redacted.md");
    expect(readFileSync(shared, "utf8")).not.toContain("hello function");

    const again = await analyze("--md", "--out", shared);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already exists");
    expect(readFileSync(shared, "utf8")).not.toContain("hello function");
    // Any format of report is ours to replace.
    for (const format of ["--html", "--json", "--md"])
      expect((await analyze(format, "--out", shared, "--force")).code).toBe(0);
    expect(readFileSync(shared, "utf8")).toContain("hello function");

    const mine = join(dir, "notes.md");
    writeFileSync(mine, "my notes");
    const forced = await analyze("--md", "--out", mine, "--force");
    expect(forced.code).toBe(1);
    expect(forced.stderr).toContain("not an earlier cc-analyzer report");
    expect(readFileSync(mine, "utf8")).toBe("my notes");

    // Nothing to lose: an empty `mktemp` file, a device.
    writeFileSync(mine, "");
    expect((await analyze("--md", "--out", mine)).code).toBe(0);
    if (process.platform !== "win32") {
      const device = await analyze("--md", "--out", "/dev/null");
      expect(device.code).toBe(0);
      expect(device.stdout).toContain("to /dev/null\n");
    }
    expect((await analyze("--md", "--force")).code).toBe(2);
  });

  test("analyze --md --json mutually exclusive", async () => {
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--md",
      "--json",
    ]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("cannot be used together");
  });

  test("analyze --out without format exits 2", async () => {
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--out",
      join(tmpDir, "out.md"),
    ]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--out requires");
  });

  test("analyze --redact without format exits 2", async () => {
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--redact",
    ]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("require --md");
  });

  test("analyze --html --include-transcript includes transcript", async () => {
    const r = await run([
      "analyze",
      join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl"),
      "--md",
      "--include-transcript",
    ]);
    expect(r.code).toBe(0);
    // sample fixture has no transcript items? but builder should show count or empty
    expect(r.stdout).toContain("Transcript");
  });

  test("--redact on every format leaks no session text", async () => {
    const path = join(tmpDir, "claude", "projects", "proj-a", "sess-1.jsonl");
    for (const fmt of ["--json", "--md", "--html"]) {
      const r = await run(["analyze", path, fmt, "--redact", "--include-transcript"]);
      expect(r.code).toBe(0);
      for (const leak of ["hello function", "hello.ts", "Let me write it", tmpDir]) {
        expect({ fmt, leak, found: r.stdout.includes(leak) }).toEqual({ fmt, leak, found: false });
      }
    }
  });

  test("export with a valueless --project is an error, not a portfolio export", async () => {
    const r = await run(["export", "--project", "--out", join(tmpDir, "should-not-exist")]);
    expect(r.code).not.toBe(0);
    expect(existsSync(join(tmpDir, "should-not-exist"))).toBe(false);
  });
});
