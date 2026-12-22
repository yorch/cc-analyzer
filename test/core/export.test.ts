import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/core/db.ts";
import {
  csvEscape,
  exportBundle,
  freeExportName,
  parseFormats,
  parseScope,
  writeCsv,
} from "../../src/core/export.ts";
import { reindex } from "../../src/core/indexer.ts";
import { sessionRowById } from "../../src/core/queries.ts";
import { tempClaudeDir, tempStateDir } from "../helpers/claude-dir.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";

const fixture = fileURLToPath(new URL("../fixtures/sample-session.jsonl", import.meta.url));
const CANARY = "CANARYPROMPT";

let claude: ReturnType<typeof tempClaudeDir>;
let state: ReturnType<typeof tempStateDir>;
let out: string;
let db: Database;
let projectId = "";

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) files.push(...walk(p));
    else files.push(p);
  }
  return files;
}

beforeAll(async () => {
  claude = tempClaudeDir("cc-analyzer-export");
  state = tempStateDir("cc-analyzer-export-state");
  out = mkdtempSync(join(tmpdir(), "cc-analyzer-export-out-"));
  const base = (await Bun.file(fixture).text())
    .replace("Add a hello function", `${CANARY} add a hello function`)
    .replaceAll("main", "CANARYBRANCH");
  const distinct = (n: number) =>
    base
      .replaceAll('"msg_', `"s${n}-msg_`)
      .replaceAll('"req-', `"s${n}-req-`)
      .replaceAll("sess-1", `sess-${n}`);
  mkdirSync(join(claude.dir, "projects", "proj-a"), { recursive: true });
  mkdirSync(join(claude.dir, "projects", "proj-b"), { recursive: true });
  writeFileSync(join(claude.dir, "projects", "proj-a", "sess-1.jsonl"), distinct(1));
  writeFileSync(join(claude.dir, "projects", "proj-a", "sess-2.jsonl"), distinct(2));
  writeFileSync(join(claude.dir, "projects", "proj-b", "sess-3.jsonl"), distinct(3));
  db = openDb(":memory:");
  await reindex(db, { pricing });
  projectId = (
    db.query("SELECT project_id FROM sessions WHERE path LIKE '%proj-a%' LIMIT 1").get() as {
      project_id: string;
    }
  ).project_id;
});

afterAll(() => {
  db.close();
  rmSync(out, { recursive: true, force: true });
  claude.cleanup();
  state.cleanup();
});

describe("parseScope", () => {
  test("a typo never falls through to the whole portfolio", () => {
    expect(parseScope(["nope"])).toEqual({ kind: "session", idOrPath: "nope" });
    expect(() => parseScope(["-o", "dir"])).toThrow(/unknown flag '-o'/);
    expect(() => parseScope(["a", "b"])).toThrow(/unexpected argument 'b'/);
    expect(() => parseScope(["--project", "p", "extra"])).toThrow(/unexpected argument/);
  });
  test("a bare encoded id is a value for --project in the space form too", () => {
    expect(parseScope(["--project", "-home-ana-x", "--redact"])).toEqual({
      kind: "project",
      projectId: "-home-ana-x",
    });
  });
  test("defaults to portfolio", () => {
    expect(parseScope([])).toEqual({ kind: "portfolio" });
    expect(parseScope(["--format", "json"])).toEqual({ kind: "portfolio" });
  });
  test("project / session, spaced and = forms", () => {
    expect(parseScope(["--project", "p"])).toEqual({ kind: "project", projectId: "p" });
    expect(parseScope(["--project=p"])).toEqual({ kind: "project", projectId: "p" });
    expect(parseScope(["--session", "abc"])).toEqual({ kind: "session", idOrPath: "abc" });
    expect(parseScope(["--session=abc"])).toEqual({ kind: "session", idOrPath: "abc" });
  });
  test("mutually exclusive", () => {
    expect(() => parseScope(["--project", "p", "--session", "s"])).toThrow(/mutually exclusive/);
  });
  test("valueless or flag-shaped values are errors, never the whole portfolio", () => {
    for (const args of [
      ["--project"],
      ["--session"],
      ["--project="],
      ["--session="],
      ["--project", "--format", "json"],
      ["--session", "--redact"],
    ]) {
      expect(() => parseScope(args)).toThrow(/needs a value/);
    }
  });
  test("inline = values may start with '-' (encoded project ids)", () => {
    expect(parseScope(["--project=-Users-proj"])).toEqual({
      kind: "project",
      projectId: "-Users-proj",
    });
    expect(parseScope(["--session=-abc"])).toEqual({ kind: "session", idOrPath: "-abc" });
  });
  test("positional path becomes a session", () => {
    expect(parseScope(["/a/b.jsonl"])).toEqual({ kind: "session", idOrPath: "/a/b.jsonl" });
    expect(parseScope(["--format", "json,csv"])).toEqual({ kind: "portfolio" });
  });
});

describe("parseFormats", () => {
  test("default json, aliases, all", () => {
    expect([...parseFormats()]).toEqual(["json"]);
    expect([...parseFormats("json, CSV,markdown")].sort()).toEqual(["csv", "json", "md"]);
    expect(parseFormats("all").size).toBe(4);
  });
  test("rejects unknown and empty", () => {
    expect(() => parseFormats("pdf")).toThrow(/unknown format/);
    expect(() => parseFormats(",")).toThrow(/needs a value/);
  });
});

describe("csv", () => {
  test("csvEscape quotes commas, quotes, newlines", () => {
    expect(csvEscape("plain")).toBe("plain");
    expect(csvEscape("a,b")).toBe('"a,b"');
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
    expect(csvEscape("l1\nl2")).toBe('"l1\nl2"');
    expect(csvEscape("l1\r\nl2")).toBe('"l1\r\nl2"');
    expect(csvEscape(undefined)).toBe("");
  });
  test("csvEscape neutralizes formula injection but leaves plain numbers", () => {
    expect(csvEscape("=SUM(A1)")).toBe(`"'=SUM(A1)"`);
    expect(csvEscape("@cmd")).toBe(`"'@cmd"`);
    expect(csvEscape("-1.5")).toBe("-1.5");
    expect(csvEscape("-cmd")).toBe(`"'-cmd"`);
  });
  test("writeCsv writes header + rows with trailing newline", () => {
    const p = join(out, "t.csv");
    writeCsv(p, ["a", "b"], [["1", "x,y"]]);
    expect(readFileSync(p, "utf-8")).toBe('a,b\n1,"x,y"\n');
  });
});

describe("exportBundle", () => {
  const base = {
    formats: new Set(["json", "csv", "md", "html"] as const),
    redact: false,
    split: false,
    includeTranscript: true,
  };

  test("portfolio scope writes portfolio.json, sessions.json and per-session files", async () => {
    const dir = join(out, "portfolio");
    const res = await exportBundle(db, pricing, {
      ...base,
      formats: new Set(base.formats),
      scope: { kind: "portfolio" },
      outDir: dir,
    });
    expect(res.sessions).toBe(3);
    expect(res.skipped).toBe(0);
    for (const f of [
      "manifest.json",
      "portfolio.json",
      "sessions.json",
      "csv/sessions.csv",
      "csv/turns.csv",
      "csv/models.csv",
    ]) {
      expect(existsSync(join(dir, f))).toBe(true);
    }
    expect(readdirSync(join(dir, "sessions"))).toHaveLength(3);
    expect(readdirSync(join(dir, "markdown"))).toHaveLength(3);
    expect(readdirSync(join(dir, "html"))).toHaveLength(3);
    const sessionJson = JSON.parse(readFileSync(join(dir, "sessions", "sess-1.json"), "utf-8"));
    expect(sessionJson.parseErrors).toBe(0);
    expect(JSON.stringify(sessionJson)).toContain(CANARY);
  });

  test("project scope covers only that project", async () => {
    const dir = join(out, "project");
    const res = await exportBundle(db, pricing, {
      ...base,
      formats: new Set(["json", "csv"]),
      scope: { kind: "project", projectId },
      outDir: dir,
    });
    expect(res.sessions).toBe(2);
    expect(existsSync(join(dir, "project.json"))).toBe(true);
    expect(readdirSync(join(dir, "sessions"))).toHaveLength(2);
  });

  test("project.json carries that project's own totals; the redacted one keeps no text", async () => {
    for (const redact of [false, true]) {
      const dir = join(out, `project-stats-${redact}`);
      await exportBundle(db, pricing, {
        ...base,
        redact,
        formats: new Set(["json"]),
        scope: { kind: "project", projectId },
        outDir: dir,
      });
      const text = readFileSync(join(dir, "project.json"), "utf-8");
      const { stats } = JSON.parse(text);
      expect(stats.summary.sessions).toBe(2);
      expect(stats.summary.cost).toBeGreaterThan(0);
      expect(stats.byMonth.length).toBeGreaterThan(0);
      expect(stats.byModel.length).toBeGreaterThan(0);
      if (redact) expect(text).not.toContain("/Users/");
    }
  });

  describe("an export never merges into something else", () => {
    const run = (outDir: string, extra: Partial<Parameters<typeof exportBundle>[2]> = {}) =>
      exportBundle(db, pricing, {
        ...base,
        formats: new Set(base.formats),
        scope: { kind: "session", idOrPath: "sess-1" },
        outDir,
        ...extra,
      });
    const redacted = { redact: true, formats: new Set(["json"] as const) };

    test("a used folder is refused; --force replaces it and leaves no private file", async () => {
      const dir = join(out, "reuse");
      await run(dir, { zip: true });
      const before = walk(dir).length;
      await expect(run(dir, redacted)).rejects.toThrow(/not empty/);
      await expect(run(join(out, "reuse2"), { zip: true })).resolves.toBeDefined();
      expect(walk(dir)).toHaveLength(before);

      writeFileSync(join(dir, "mine.txt"), "MINE");
      const res = await run(dir, { ...redacted, zip: true, force: true });
      expect(existsSync(join(dir, "html"))).toBe(false);
      expect(existsSync(join(dir, "csv"))).toBe(false);
      expect(readFileSync(join(dir, "mine.txt"), "utf-8")).toBe("MINE");
      for (const f of walk(dir)) expect(readFileSync(f, "utf-8")).not.toContain(CANARY);

      const list = Bun.spawnSync(["unzip", "-Z1", res.zipPath as string]).stdout.toString();
      expect(list).toContain("reuse/manifest.json");
      expect(list).not.toMatch(/html|csv|mine\.txt/);
    });

    test("an existing zip alone is refused", async () => {
      const dir = join(out, "zip-only");
      writeFileSync(`${dir}.zip`, "someone's file");
      await expect(run(dir, { zip: true })).rejects.toThrow(/already exists/);
      expect(readFileSync(`${dir}.zip`, "utf-8")).toBe("someone's file");
      expect(existsSync(dir)).toBe(false);
    });

    test("--force does not touch a folder this tool did not write", async () => {
      const dir = join(out, "foreign");
      mkdirSync(join(dir, "html"), { recursive: true });
      writeFileSync(join(dir, "html", "index.html"), "site");
      await expect(run(dir, { force: true })).rejects.toThrow(/not written by cc-analyzer/);
      expect(readFileSync(join(dir, "html", "index.html"), "utf-8")).toBe("site");
    });

    test("--out x.zip names the archive, not a folder", async () => {
      const res = await run(join(out, "named.zip"), { zip: true });
      expect(res.zipPath).toBe(join(out, "named.zip"));
      expect(existsSync(join(out, "named.zip.zip"))).toBe(false);
      expect(existsSync(join(out, "named", "manifest.json"))).toBe(true);
    });

    test("default names step past ones in use", () => {
      const name = join(out, "dated");
      expect(freeExportName(name)).toBe(name);
      mkdirSync(name);
      writeFileSync(`${name}-2.zip`, "");
      expect(freeExportName(name)).toBe(`${name}-3`);
    });

    test("files and folders are readable by their owner only", async () => {
      const dir = join(out, "modes");
      const res = await run(dir, { zip: true });
      for (const f of [...walk(dir), res.zipPath as string])
        expect({ f, mode: statSync(f).mode & 0o777 }).toEqual({ f, mode: 0o600 });
      for (const d of [dir, join(dir, "sessions")]) expect(statSync(d).mode & 0o777).toBe(0o700);
    });
  });

  test("session scope exports the same copy the session page shows", async () => {
    const copy = openDb(":memory:");
    try {
      await reindex(copy, { pricing });
      // An archived copy of sess-1, inserted before the live row.
      const cols = (copy.query("SELECT * FROM sessions LIMIT 1").get() ?? {}) as object;
      const names = Object.keys(cols).filter((c) => c !== "path" && c !== "claude_dir");
      const root = "/arch/machines/m/roots/r";
      copy.run(
        `CREATE TEMP TABLE live AS SELECT * FROM sessions WHERE session_id = 'sess-1';
         DELETE FROM sessions WHERE session_id = 'sess-1';`,
      );
      copy.run(
        `INSERT INTO sessions (path, claude_dir, ${names.join(",")})
         SELECT '${root}/projects/proj-a/sess-1.jsonl', '${root}', ${names.join(",")} FROM live`,
      );
      copy.run("INSERT INTO sessions SELECT * FROM live");
      const dir = join(out, "copies");
      await exportBundle(copy, pricing, {
        ...base,
        formats: new Set(["json"]),
        scope: { kind: "session", idOrPath: "sess-1" },
        outDir: dir,
      });
      const rows = JSON.parse(readFileSync(join(dir, "sessions.json"), "utf-8"));
      expect(rows[0].path).toBe(sessionRowById(copy, "sess-1")?.path);
      expect(rows[0].path).toStartWith(claude.dir);
    } finally {
      copy.close();
    }
  });

  test("rows sharing a session id each keep their own files", async () => {
    // A continuation file: another transcript that repeats sess-1's id.
    const twin = join(claude.dir, "projects", "proj-a", "sess-1-more.jsonl");
    const lines = readFileSync(join(claude.dir, "projects", "proj-a", "sess-1.jsonl"), "utf-8");
    writeFileSync(twin, lines.replaceAll('"msg_', '"twin-msg_').replaceAll("s1-msg_", "twin-msg_"));
    const both = openDb(":memory:");
    try {
      await reindex(both, { pricing });
      const dir = join(out, "twins");
      await exportBundle(both, pricing, {
        ...base,
        formats: new Set(["json", "md"]),
        scope: { kind: "portfolio" },
        outDir: dir,
      });
      expect(readdirSync(join(dir, "markdown")).sort()).toEqual([
        "sess-1-2.md",
        "sess-1.md",
        "sess-2.md",
        "sess-3.md",
      ]);
      expect(readdirSync(join(dir, "sessions"))).toHaveLength(4);
    } finally {
      both.close();
      rmSync(twin);
    }
  });

  test("session scope exports only that session, not portfolio stats", async () => {
    const dir = join(out, "session");
    const res = await exportBundle(db, pricing, {
      ...base,
      formats: new Set(["json"]),
      scope: { kind: "session", idOrPath: "sess-1" },
      outDir: dir,
    });
    expect(res.sessions).toBe(1);
    expect(existsSync(join(dir, "portfolio.json"))).toBe(false);
    expect(existsSync(join(dir, "sessions", "sess-1.json"))).toBe(true);
  });

  test("unknown session errors; path outside Claude roots is refused", async () => {
    await expect(
      exportBundle(db, pricing, {
        ...base,
        scope: { kind: "session", idOrPath: "nope" },
        outDir: join(out, "x1"),
      }),
    ).rejects.toThrow(/not found/);
    await expect(
      exportBundle(db, pricing, {
        ...base,
        scope: { kind: "session", idOrPath: "/etc/passwd" },
        outDir: join(out, "x2"),
      }),
    ).rejects.toThrow(/not under a configured Claude root/);
  });

  test("--out with traversal is refused", async () => {
    await expect(
      exportBundle(db, pricing, { ...base, scope: { kind: "portfolio" }, outDir: "a/../b" }),
    ).rejects.toThrow(/traversal/);
  });

  test("--split: private/ keeps text, shareable/ contains no prompt, branch or path text", async () => {
    const dir = join(out, "split");
    await exportBundle(db, pricing, {
      ...base,
      formats: new Set(base.formats),
      split: true,
      scope: { kind: "portfolio" },
      outDir: dir,
    });
    const priv = walk(join(dir, "private"))
      .map((f) => readFileSync(f, "utf-8"))
      .join("\n");
    expect(priv).toContain(CANARY);
    const shareableFiles = walk(join(dir, "shareable"));
    expect(shareableFiles.length).toBeGreaterThan(5);
    for (const f of shareableFiles) {
      const text = readFileSync(f, "utf-8");
      for (const leak of [CANARY, "CANARYBRANCH", "hello.ts", "hello function", claude.dir]) {
        expect({ f, leak, found: text.includes(leak) }).toEqual({ f, leak, found: false });
      }
    }
    const sharedSession = JSON.parse(
      readFileSync(join(dir, "shareable", "sessions", "sess-1.json"), "utf-8"),
    );
    expect(sharedSession.title).toBe("[redacted]");
    expect(sharedSession.transcript.every((t: { body: string }) => t.body === "[redacted]")).toBe(
      true,
    );
    expect(sharedSession.totals.cost.total).toBeGreaterThan(0);
  });
});
