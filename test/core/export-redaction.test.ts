/**
 * A redacted bundle, end to end: transcripts on disk that carry a private name
 * wherever Claude Code writes one, exported in every format.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/core/db.ts";
import type { SessionEvent } from "../../src/core/events.ts";
import { exportBundle } from "../../src/core/export.ts";
import { reindex } from "../../src/core/indexer.ts";
import { tempClaudeDir, tempStateDir } from "../helpers/claude-dir.ts";
import { assistantEvent, promptEvent, toolUseBlock } from "../helpers/events.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";

const ARN = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/PRIV-arn";
const GATEWAY = "PRIV-gateway";
const PUBLIC = "claude-opus-4-7";

let claude: ReturnType<typeof tempClaudeDir>;
let state: ReturnType<typeof tempStateDir>;
let out: string;
let db: Database;

/** One prompt, then one tool call per model; the token counts tell models apart. */
function session(id: string, calls: [model: string, output: number][]): string {
  const at = (s: number) => new Date(Date.UTC(2026, 6, 1, 10, 0, s)).toISOString();
  const events: SessionEvent[] = [promptEvent(`${id}-p`, at(0), "PRIV-prompt")];
  for (const [i, [model, output]] of calls.entries()) {
    const tools = ["PRIVCUSTOMTOOL", "mcp__PRIVMCP-srv__PRIVMTOOL", "Read"].map((name, t) =>
      toolUseBlock(`${id}-${i}-${t}`, name, { q: "PRIV-input" }),
    );
    events.push(
      assistantEvent({
        uuid: `${id}-${i}`,
        timestamp: at(i + 1),
        model,
        content: tools,
        usage: { input_tokens: 100, output_tokens: output },
      }),
    );
  }
  return events
    .map((e) => JSON.stringify({ ...e, sessionId: id, cwd: "/PRIV/project", version: "2.1.0" }))
    .join("\n");
}

beforeAll(async () => {
  claude = tempClaudeDir("cc-analyzer-redaction");
  state = tempStateDir("cc-analyzer-redaction-state");
  out = mkdtempSync(join(tmpdir(), "cc-analyzer-redaction-out-"));
  db = openDb(":memory:");
  const dir = join(claude.dir, "projects", "-PRIV-project");
  mkdirSync(dir, { recursive: true });
  // Numbered per file, the one private model of either session would be model-1.
  const sessions: [string, [string, number][]][] = [
    [
      "sess-a",
      [
        [ARN, 1],
        [PUBLIC, 2],
      ],
    ],
    ["sess-b", [[GATEWAY, 3]]],
    [
      "sess-c",
      [
        [ARN, 4],
        [GATEWAY, 5],
      ],
    ],
  ];
  for (const [id, calls] of sessions) writeFileSync(join(dir, `${id}.jsonl`), session(id, calls));
  await reindex(db, { pricing });
});

afterAll(() => {
  db.close();
  rmSync(out, { recursive: true, force: true });
  claude.cleanup();
  state.cleanup();
});

for (const split of [false, true]) {
  test(`no private name in any file${split ? " of shareable/" : ""}, and no number lost`, async () => {
    const outDir = join(out, `split-${split}`);
    await exportBundle(db, pricing, {
      scope: { kind: "portfolio" },
      formats: new Set(["json", "csv", "md", "html"]),
      outDir,
      redact: !split,
      split,
      includeTranscript: true,
    });
    const base = split ? join(outDir, "shareable") : outDir;
    const files = readdirSync(base, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name));
    expect(files.length).toBe(15);
    for (const file of files) {
      expect(file.slice(base.length)).not.toContain("PRIV");
      expect(readFileSync(file, "utf8")).not.toMatch(/PRIV|123456789012/);
    }

    // One number per model across the whole bundle.
    const read = (path: string) => readFileSync(join(base, path), "utf8");
    const rows = read("csv/models.csv")
      .trim()
      .split("\n")
      .slice(1)
      .map((l) => l.split(","))
      .map(([id, model, , , , output]) => [id, model, output])
      .sort();
    expect(rows).toEqual([
      ["sess-a", PUBLIC, "2"],
      ["sess-a", "model-2", "1"],
      ["sess-b", "model-1", "3"],
      ["sess-c", "model-1", "5"],
      ["sess-c", "model-2", "4"],
    ]);
    const portfolio = JSON.parse(read("portfolio.json")).portfolio.byModel;
    expect(portfolio.map((m: { model: string }) => m.model).sort()).toEqual([
      PUBLIC,
      "model-1",
      "model-2",
    ]);
    const c = JSON.parse(read("sessions/sess-c.json"));
    expect(Object.keys(c.models)).toEqual(["model-2", "model-1"]);
    expect(c.tools).toEqual({ "tool-1": 2, "mcp__mcp-server-1__tool-2": 2, Read: 2 });
    const labels = c.transcript.map((t: { label: string }) => t.label);
    expect(labels.slice(0, 4)).toEqual(["You", "tool-1", "mcp__mcp-server-1__tool-2", "Read"]);
    for (const text of [read("markdown/sess-c.md"), read("html/sess-c.html")])
      for (const name of ["model-1", "model-2", "tool-1", "mcp__mcp-server-1__tool-2", "Read"])
        expect(text).toContain(name);
  });
}
