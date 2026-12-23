import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_FORMAT_VERSION } from "../../src/core/pricing-source.ts";
import { samplePricing } from "../helpers/pricing.ts";

// Spawns real `bun` subprocesses; see test/cli/cli.test.ts for the measurement.
setDefaultTimeout(20_000);

const cliPath = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/sample-session.jsonl", import.meta.url));
const OSC = "\u001b]52;c;ZXZpbA==\u0007";
const HOSTILE = `${OSC}\u001b[2J\u009b31m`;

let tmp = "";
let claude = "";
let work = "";

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "cc-analyzer-args-"));
  claude = join(tmp, "claude");
  work = join(tmp, "work");
  mkdirSync(work);
  mkdirSync(join(tmp, "state"));
  const sample = await Bun.file(fixture).text();
  const put = (dir: string, id: string, text: string) => {
    mkdirSync(join(claude, "projects", dir), { recursive: true });
    writeFileSync(join(claude, "projects", dir, `${id}.jsonl`), text);
  };
  // `shop-web` decodes to the wrong path: only the session's cwd knows better.
  put(
    "-srv-shop-web",
    "sess-web",
    sample.replaceAll("/Users/dev/proj", "/srv/shop-web").replaceAll("sess-1", "sess-web"),
  );
  // Escape sequences in every place a transcript can carry them.
  put(
    "-srv-evil",
    "sess-evil",
    sample
      .replaceAll("sess-1", "sess-evil")
      .replaceAll(/"(?:msg_|req-)/g, (m) => `${m}evil-`)
      .replaceAll('"main"', JSON.stringify(`main${HOSTILE}`))
      .replaceAll('"Bash"', JSON.stringify(`Bash${HOSTILE}`))
      .replaceAll("/Users/dev/proj", `/srv/evil${JSON.stringify(HOSTILE).slice(1, -1)}`)
      .replaceAll("Add a hello", `${JSON.stringify(HOSTILE).slice(1, -1)}Add a hello`),
  );
  writeFileSync(
    join(tmp, "state", "pricing.json"),
    JSON.stringify({
      fetchedAt: Date.now(),
      formatVersion: CACHE_FORMAT_VERSION,
      table: samplePricing,
    }),
  );
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function run(
  args: string[],
  env: Record<string, string> = {},
  /** Shell put in front of the process, and what to do while it runs. */
  opts: { shell?: string; started?: (proc: Bun.Subprocess) => Promise<void> } = {},
) {
  const argv = [process.execPath, cliPath, ...args];
  const wrapped = opts.shell ? ["/bin/sh", "-c", `${opts.shell}\nexec "$@"`, "sh", ...argv] : argv;
  const proc = Bun.spawn(wrapped, {
    cwd: work,
    env: {
      ...process.env,
      CC_ANALYZER_CLAUDE_DIR: claude,
      CC_ANALYZER_STATE_DIR: join(tmp, "state"),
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
    opts.started?.(proc),
  ]);
  return { code, stdout, stderr };
}

describe("project and session listings", () => {
  test("real paths and usable ids, before and after indexing", async () => {
    const before = await run(["projects"]);
    expect(before.stdout).toContain("/srv/shop-web");
    expect(before.stdout).not.toContain("/srv/shop/web");
    expect(before.stdout).toContain("-srv-shop-web");
    // A listing must not create the index as a side effect.
    expect(existsSync(join(tmp, "state", "index.db"))).toBe(false);
    const unindexed = await run(["sessions", "/srv/shop-web"]);
    expect(unindexed.stdout).toContain("not indexed yet");

    expect((await run(["index"])).code).toBe(0);
    expect((await run(["projects"])).stdout).toBe(before.stdout);
    for (const ref of ["-srv-shop-web", "/srv/shop-web", "/srv/x/../shop-web/"]) {
      const r = await run(["sessions", ref]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("sess-web");
      expect(r.stdout).toContain("Add hello function");
      expect(r.stdout).toMatch(/\$0\.\d+/);
    }
  });

  test("--json on both", async () => {
    const projects = JSON.parse((await run(["projects", "--json"])).stdout) as {
      id: string;
      path: string;
      sessions: number;
    }[];
    const web = projects.find((p) => p.path === "/srv/shop-web");
    expect(web?.sessions).toBe(1);
    const sessions = JSON.parse((await run(["sessions", web?.id as string, "--json"])).stdout);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: "sess-web", indexed: true });
    expect(sessions[0].cost).toBeGreaterThan(0);
  });
});

test("terminal output carries no control code from a transcript", async () => {
  const path = join(claude, "projects", "-srv-evil", "sess-evil.jsonl");
  await run(["index"]);
  for (const args of [
    ["analyze", path],
    ["analyze", path, "--md", "--include-transcript"],
    ["analyze", path, "--html", "--include-transcript"],
    ["analyze", path, "--json", "--include-transcript"],
    ["doctor", path],
    ["projects"],
    ["sessions", "-srv-evil"],
    ["stats"],
    ["stats", "--json"],
    ["insights"],
    ["report", "--week", "2026-06-29"],
    ["report", "--week", "2026-06-29", "--md"],
  ]) {
    const r = await run(args);
    expect(r.stderr).not.toContain("error:");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
    expect({ args, hit: /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.exec(r.stdout)?.[0] }).toEqual({
      args,
      hit: undefined,
    });
  }
});

test("text streamed from Claude Code is sanitized, and a failed run says its cost", async () => {
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  const event = (text: string) =>
    JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text } } });
  writeFileSync(join(bin, "events"), `${event("before ")}\n${event(`${HOSTILE}after`)}\n`);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat '${join(bin, "events")}'\n`, { mode: 0o755 });
  const r = await run(["analyze", "sess-web", "--with-claude"], {
    PATH: `${bin}:${process.env.PATH}`,
  });
  expect(r.stdout.trim()).toBe("before after");

  const failed = { type: "result", is_error: true, result: "out of turns", total_cost_usd: 0.05 };
  writeFileSync(join(bin, "events"), `${JSON.stringify(failed)}\n`);
  const f = await run(["analyze", "sess-web", "--with-claude"], {
    PATH: `${bin}:${process.env.PATH}`,
  });
  expect(f.code).toBe(1);
  expect(f.stderr).toContain("error: out of turns");
  expect(f.stderr).toContain("$0.05");
});

describe.skipIf(process.platform === "win32")("a signal during analyze --with-claude", () => {
  /** Signal a run in progress; the stub answers once `finish` exists. */
  async function signalled(signal: NodeJS.Signals, shell = "") {
    const bin = mkdtempSync(join(tmp, "signal-"));
    const at = (name: string) => join(bin, name);
    const answer = JSON.stringify({ type: "result", result: "the answer", total_cost_usd: 0 });
    writeFileSync(
      at("claude"),
      `#!/bin/sh\ntouch '${at("started")}'\nwhile [ ! -e '${at("finish")}' ]; do sleep 0.02; done\necho '${answer}'\n`,
      { mode: 0o755 },
    );
    return await run(
      ["analyze", "sess-web", "--with-claude"],
      { PATH: `${bin}:${process.env.PATH}` },
      {
        shell,
        started: async (proc) => {
          while (proc.exitCode === null && !existsSync(at("started"))) await Bun.sleep(10);
          proc.kill(signal);
          await Bun.sleep(200);
          writeFileSync(at("finish"), "");
        },
      },
    );
  }

  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGQUIT", 131],
    ["SIGHUP", 129],
    ["SIGTERM", 143],
  ] as const) {
    test(`${signal} cancels it, says so and exits ${code}`, async () => {
      const r = await signalled(signal);
      expect(r.stderr).toContain("Interrupted; the Claude run was cancelled.");
      expect(r.code).toBe(code);
    });
  }

  test("under nohup a hangup does not cancel it", async () => {
    const r = await signalled("SIGHUP", "trap '' HUP");
    expect(r.stdout.trim()).toBe("the answer");
    expect(r.code).toBe(0);
  });
});

test.skipIf(process.platform === "win32")(
  "a reader that stops reading ends the Claude run, without an error",
  async () => {
    const bin = mkdtempSync(join(tmp, "pipe-"));
    const line = JSON.stringify({
      type: "stream_event",
      event: { delta: { type: "text_delta", text: "word\n" } },
    });
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\necho $$ > '${join(bin, "pid")}'\nfor i in $(seq 100); do printf '%s\\n' '${line}'; sleep 0.05; done\n`,
      { mode: 0o755 },
    );
    const r = await run(
      ["analyze", "sess-web", "--with-claude"],
      { PATH: `${bin}:${process.env.PATH}` },
      { shell: `"$@" 2> '${join(bin, "stderr")}' | head -1\nexit` },
    );
    expect(r.stdout).toBe("word\n");
    const stderr = readFileSync(join(bin, "stderr"), "utf8").trim();
    expect(stderr).toMatch(/^Analyzing with Claude Code[^\n]*$/);
    const pid = Number(readFileSync(join(bin, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  },
);

test("arguments that are not understood exit 2 instead of being ignored", async () => {
  for (const args of [
    ["projects", "--bogus"],
    ["projects", "extra"],
    ["sessions", "x", "--bogus"],
    ["stats", "-j"],
    ["stats", "extra"],
    ["analyze", "a", "b"],
    ["analyze", "a", "--md=1"],
    ["analyze", "a", "--json=true"],
    ["version", "--bogus"],
    ["telemetry", "status", "--bogus"],
    ["cost-basis", "--bogus"],
    ["claude-dir", "--bogus"],
    ["pricing", "update", "--bogus"],
    ["export", "-o", "dir"],
    ["export", "--zip=1"],
  ]) {
    const r = await run(args);
    expect({ args, code: r.code }).toEqual({ args, code: 2 });
    expect(r.stderr).toStartWith("error: ");
  }
});

test("a file that is not a session is an error, not a $0 report", async () => {
  const empty = join(work, "empty.jsonl");
  const script = join(work, "notes.jsonl");
  writeFileSync(empty, "");
  writeFileSync(script, 'print("hi")\n{"name":"x"}\n');
  for (const path of [empty, script]) {
    for (const extra of [[], ["--json"]]) {
      const r = await run(["analyze", path, ...extra]);
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("cc-analyzer doctor");
    }
  }
});

describe("export", () => {
  const written = () => readdirSync(work).filter((f) => f.startsWith("cc-analyzer-export"));

  test("a typo writes nothing", async () => {
    await run(["index"]);
    expect((await run(["export", "nope"])).code).toBe(1);
    expect(written()).toEqual([]);
  });

  test("--project takes a listed id in the space form, or a path", async () => {
    for (const [i, ref] of ["-srv-shop-web", "/srv/shop-web"].entries()) {
      const r = await run(["export", "--project", ref, "--out", `p${i}`]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("Exported 1 session ");
    }
  });

  test("a second default export of the day gets its own folder", async () => {
    const first = await run(["export", "sess-web"]);
    expect(first.stderr).toContain("contains prompts");
    const r = await run(["export", "sess-web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(written().sort()[1]).toEndWith("-2");
    // The name says what is inside; a redacted one leaves out a private file name.
    const redacted = await run(["export", "sess-web", "--redact"]);
    expect(redacted.stderr).toContain("Redacted export:");
    expect(redacted.stdout).toMatch(/cc-analyzer-export-session-redacted-\d{4}-\d\d-\d\d\n/);
  });

  test("--zip without a zip command fails and writes nothing", async () => {
    const r = await run(["export", "sess-web", "--out", "nozip", "--zip"], {
      PATH: "/nonexistent",
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("`zip` command was not found");
    expect(r.stdout).toBe("");
    expect(existsSync(join(work, "nozip"))).toBe(false);
  });
});
