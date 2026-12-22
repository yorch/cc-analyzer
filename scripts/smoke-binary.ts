/**
 * Run the compiled binary the way a user does: version, index, stats, serve.
 * Tests exercise the source tree; only this catches a failure that exists in the
 * bundle alone (a module missing under `--compile`, the SPA not embedded).
 *
 *   bun run scripts/smoke-binary.ts [dist/cc-analyzer]
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../package.json";

const root = resolve(import.meta.dir, "..");
const bin = resolve(process.argv[2] ?? join(root, "dist/cc-analyzer"));
const work = mkdtempSync(join(tmpdir(), "cc-analyzer-smoke-"));
const project = join(work, "claude/projects/-smoke-project");
mkdirSync(project, { recursive: true });
cpSync(join(root, "test/fixtures/sample-session.jsonl"), join(project, "smoke.jsonl"));

const env = {
  ...process.env,
  CC_ANALYZER_CLAUDE_DIR: join(work, "claude"),
  CC_ANALYZER_STATE_DIR: join(work, "state"),
  CC_ANALYZER_TELEMETRY: "0",
  CC_ANALYZER_NO_UPDATE_CHECK: "1",
};

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`smoke check failed: ${what}`);
  console.log(`ok: ${what}`);
}

async function run(...args: string[]): Promise<string> {
  const proc = Bun.spawn([bin, ...args], { cwd: work, env, stdout: "pipe", stderr: "inherit" });
  const out = await new Response(proc.stdout).text();
  check((await proc.exited) === 0, `${args.join(" ")} exits 0`);
  return out;
}

async function smokeServe(): Promise<void> {
  // Let the OS pick a free port, then hand it to the server.
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const base = `http://127.0.0.1:${probe.port}`;
  await probe.stop(true);
  const server = Bun.spawn([bin, "serve", `--port=${new URL(base).port}`], {
    cwd: work,
    env,
    stdout: "ignore",
    stderr: "inherit",
  });
  try {
    let page: Response | undefined;
    for (let i = 0; i < 100 && !page && server.exitCode === null; i++) {
      page = await fetch(base).catch(() => undefined);
      if (!page) await Bun.sleep(100);
    }
    check(page?.status === 200, "serve answers /");
    check((await page?.text())?.includes('id="root"') === true, "the web UI is embedded");
    const projects = await (await fetch(`${base}/api/projects`)).json();
    check(Array.isArray(projects) && projects.length === 1, "the API lists the project");
  } finally {
    server.kill();
    await server.exited;
  }
}

try {
  check((await run("--version")).trim().endsWith(pkg.version), `--version is ${pkg.version}`);
  await run("index");
  const stats = JSON.parse(await run("stats", "--json")) as { summary: { sessions: number } };
  check(stats.summary.sessions === 1, "stats counts the indexed session");
  await smokeServe();
} finally {
  rmSync(work, { recursive: true, force: true });
}
