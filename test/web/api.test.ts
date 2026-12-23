import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeSession } from "../../src/core/analyze.ts";
import type { LiveResponse } from "../../src/core/api-types.ts";
import type { Spawner } from "../../src/core/claude-handoff.ts";
import { openDb } from "../../src/core/db.ts";
import type { WeeklyDigest } from "../../src/core/digest.ts";
import { reindex } from "../../src/core/indexer.ts";
import { parseSessionTree } from "../../src/core/parser.ts";
import { getCostBasis, setCostBasis } from "../../src/core/prefs.ts";
import { projectIdParts } from "../../src/core/project-labels.ts";
import { sessionExporter } from "../../src/core/session-export.ts";
import type { SetupAudit } from "../../src/core/setup-audit.ts";
import { sessionCostRank } from "../../src/core/stats.ts";
import { createApi } from "../../src/web/api.ts";
import { hostChecker } from "../../src/web/loopback.ts";
import { createApp, isLoopbackHost, spaCsp } from "../../src/web/server.ts";
import { tempClaudeDir } from "../helpers/claude-dir.ts";
import { promptEvent } from "../helpers/events.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";
import { insertSession } from "../helpers/sessions.ts";

const fixture = fileURLToPath(new URL("../fixtures/sample-session.jsonl", import.meta.url));
let claude: ReturnType<typeof tempClaudeDir>;
let db: Database;
let api: ReturnType<typeof createApi>;

beforeAll(async () => {
  claude = tempClaudeDir("cc-analyzer-api");
  const content = await Bun.file(fixture).text();
  mkdirSync(join(claude.dir, "projects", "proj-a"), { recursive: true });
  writeFileSync(join(claude.dir, "projects", "proj-a", "sess-1.jsonl"), content);
  // A minimal installed setup so /api/audit has something to cross-reference.
  mkdirSync(join(claude.dir, "skills", "tidy"), { recursive: true });
  writeFileSync(join(claude.dir, "skills", "tidy", "SKILL.md"), "# tidy\n");
  writeFileSync(
    `${claude.dir}.json`,
    JSON.stringify({ mcpServers: { github: { command: "gh-mcp" } } }),
  );
  db = openDb(":memory:");
  await reindex(db, { pricing });
  api = createApi(db, pricing);
});

afterAll(() => {
  db.close();
  rmSync(`${claude.dir}.json`, { force: true });
  claude.cleanup();
});

/** Run `fn` against a fresh, empty `CC_ANALYZER_STATE_DIR` (so prefs.json
 *  starts unset) and restore the previous env var + clean up afterwards —
 *  the same pattern the pre-existing cost-basis test used inline. */
async function withStateDir<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevStateDir = process.env.CC_ANALYZER_STATE_DIR;
  const stateDir = `${claude.dir}-state-${Math.random().toString(36).slice(2)}`;
  mkdirSync(stateDir, { recursive: true });
  process.env.CC_ANALYZER_STATE_DIR = stateDir;
  try {
    return await fn();
  } finally {
    if (prevStateDir === undefined) delete process.env.CC_ANALYZER_STATE_DIR;
    else process.env.CC_ANALYZER_STATE_DIR = prevStateDir;
    rmSync(stateDir, { recursive: true, force: true });
  }
}

describe("session report route", () => {
  const report = (query: string) => api.request(`/api/sessions/sess-1/report?${query}`);

  test("redact=true redacts like redact=1, and an unknown value is refused, never private", async () => {
    const one = await (await report("redact=1&transcript=1")).text();
    const word = await (await report("redact=true&transcript=true")).text();
    expect(word).toBe(one);
    expect(word).toContain("Redacted export");
    expect(word).not.toContain("hello function");
    for (const q of ["redact=yes", "transcript=maybe"]) {
      expect((await report(q)).status).toBe(400);
      expect((await api.request(`/api/export?${q}`)).status).toBe(400);
    }
  });

  test("a long transcript says it was cut, in the same bytes the CLI writes", async () => {
    const dir = join(claude.dir, "projects", "proj-long");
    const path = join(dir, "long.jsonl");
    mkdirSync(dir, { recursive: true });
    const lines = Array.from({ length: 700 }, (_, i) =>
      JSON.stringify({
        ...promptEvent(`p${i}`, "2026-01-01T00:00:00Z", `prompt ${i}`),
        sessionId: "long",
      }),
    );
    writeFileSync(path, lines.join("\n"));
    const own = openDb(":memory:");
    try {
      await reindex(own, { pricing });
      const app = createApi(own, pricing);
      for (const format of ["md", "html", "json"] as const) {
        const res = await app.request(
          `/api/sessions/long/report?format=${format}&transcript=1&redact=1`,
        );
        const body = await res.text();
        const parsed = await parseSessionTree({ parent: path, subagents: [] });
        const direct = sessionExporter({
          analysis: analyzeSession(parsed.events, pricing, { coverage: parsed.coverage }),
          parsed,
          pricing,
          rank: sessionCostRank(own, "long") ?? null,
          costBasis: getCostBasis(),
          redact: true,
          includeTranscript: true,
        })(format);
        expect(body).toBe(direct);
        if (format === "json") expect(JSON.parse(body).transcriptTotal).toBe(700);
        else expect(body).toContain("100 more items truncated");
      }
    } finally {
      own.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("web API", () => {
  test("GET /api/stats returns a portfolio view", async () => {
    const res = await api.request("/api/stats");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { summary: { sessions: number }; byModel: unknown[] };
    expect(body.summary.sessions).toBe(1);
    expect(body.byModel.length).toBeGreaterThan(0);
  });

  test("GET /api/stats carries the cost-basis preference, read fresh each request", async () => {
    const prevStateDir = process.env.CC_ANALYZER_STATE_DIR;
    const stateDir = `${claude.dir}-state`;
    mkdirSync(stateDir, { recursive: true });
    process.env.CC_ANALYZER_STATE_DIR = stateDir;
    try {
      const before = (await (await api.request("/api/stats")).json()) as { costBasis: string };
      expect(before.costBasis).toBe("api");

      setCostBasis("subscription");
      const after = (await (await api.request("/api/stats")).json()) as { costBasis: string };
      expect(after.costBasis).toBe("subscription");
    } finally {
      if (prevStateDir === undefined) delete process.env.CC_ANALYZER_STATE_DIR;
      else process.env.CC_ANALYZER_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("GET /api/prefs returns the current cost-basis preference (default api)", async () => {
    await withStateDir(async () => {
      const res = await api.request("/api/prefs");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ costBasis: "api", analysisModel: "sonnet" });
    });
  });

  test("PUT /api/prefs persists a valid cost basis and echoes it back", async () => {
    await withStateDir(async () => {
      const res = await api.request("/api/prefs", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ costBasis: "subscription" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ costBasis: "subscription", analysisModel: "sonnet" });
      expect(getCostBasis()).toBe("subscription"); // persisted, not just echoed
    });
  });

  test("PUT /api/prefs rejects an unknown cost basis with 400, preference unchanged", async () => {
    await withStateDir(async () => {
      const res = await api.request("/api/prefs", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ costBasis: "yolo" }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()) as { error: string }).toMatchObject({
        error: expect.stringContaining('"api" or "subscription"'),
      });
      expect(getCostBasis()).toBe("api"); // untouched
    });
  });

  test("PUT /api/prefs rejects malformed JSON with 400", async () => {
    await withStateDir(async () => {
      const res = await api.request("/api/prefs", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: "not json",
      });
      expect(res.status).toBe(400);
    });
  });

  test("POST /api/prefs is accepted as an alias for PUT", async () => {
    await withStateDir(async () => {
      const res = await api.request("/api/prefs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ costBasis: "subscription" }),
      });
      expect(res.status).toBe(200);
      expect(getCostBasis()).toBe("subscription");
    });
  });

  test("a cost-basis change via PUT /api/prefs is reflected on the next /api/stats fetch", async () => {
    await withStateDir(async () => {
      const before = (await (await api.request("/api/stats")).json()) as { costBasis: string };
      expect(before.costBasis).toBe("api");

      await api.request("/api/prefs", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ costBasis: "subscription" }),
      });

      const after = (await (await api.request("/api/stats")).json()) as { costBasis: string };
      expect(after.costBasis).toBe("subscription");
    });
  });

  test("GET /api/live moves with the index and with the cost basis", () =>
    withStateDir(async () => {
      const live = async () => (await api.request("/api/live")).json() as Promise<LiveResponse>;
      const before = await live();
      expect(await live()).toEqual(before);
      expect(before.costBasis).toBe("api");
      setCostBasis("subscription");
      expect(await live()).toEqual({ ...before, costBasis: "subscription" });
      db.exec("UPDATE sessions SET indexed_at = indexed_at + 1");
      expect((await live()).revision).not.toBe(before.revision);
    }));

  test("GET /api/index-status reports exact source freshness", async () => {
    const res = await api.request("/api/index-status");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      stale: false,
      added: 0,
      changed: 0,
      deleted: 0,
    });
  });

  test("GET /api/projects lists projects", async () => {
    const res = await api.request("/api/projects");
    const body = (await res.json()) as { projectId: string }[];
    expect(body).toHaveLength(1);
    expect(projectIdParts(body[0]?.projectId ?? "").dirName).toBe("proj-a");
  });

  test("GET /api/projects/:id/sessions lists sessions", async () => {
    const res = await api.request("/api/projects/proj-a/sessions");
    const body = (await res.json()) as unknown[];
    expect(body).toHaveLength(1);
  });

  test("GET /api/sessions/:id returns analysis", async () => {
    const res = await api.request("/api/sessions/sess-1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { totals: { turns: number } };
    expect(body.totals.turns).toBe(2);
  });

  test("GET /api/sessions/:id carries server-computed insights (what-if + rank)", async () => {
    const res = await api.request("/api/sessions/sess-1");
    const body = (await res.json()) as {
      insights: {
        whatIf: { summary: { actualCost: number } };
        rank: { portfolio: { sessions: number; pct: number } } | null;
        indexed?: { cost: number; apiCalls: number; current: boolean };
        costBasis?: string;
      };
    };
    expect(body.insights.whatIf.summary.actualCost).toBeGreaterThan(0);
    // What lists count for it, so the page can explain a different number.
    expect(body.insights.indexed).toMatchObject({ apiCalls: 3, current: true });
    expect(body.insights.costBasis).toBe("api");
    // The session is indexed, so the rank exists and covers the whole index.
    expect(body.insights.rank?.portfolio.sessions).toBeGreaterThan(0);
  });

  test("a page that holds the current session gets only what can have changed", async () => {
    const session = async (query = "") =>
      (await (await api.request(`/api/sessions/sess-1${query}`)).json()) as {
        version: string;
        unchanged?: boolean;
        turns?: unknown[];
        insights: { rank: unknown; indexed: { lines?: number }; costBasis: string };
      };
    const full = await session();
    expect(full.version).toBeString();
    const refresh = await session(`?have=${full.version}`);
    expect(refresh.unchanged).toBe(true);
    expect(refresh.turns).toBeUndefined();
    expect(refresh.insights.rank).toEqual(full.insights.rank);
    expect(refresh.insights.indexed.lines).toBeGreaterThan(0);
    expect((await session("?have=other")).turns).toHaveLength(2);

    const transcript = await api.request("/api/sessions/sess-1/transcript");
    const held = transcript.headers.get("x-session-version");
    const again = await api.request(`/api/sessions/sess-1/transcript?have=${held}`);
    expect(again.status).toBe(204);

    const path = db.query("SELECT path FROM sessions WHERE session_id = 'sess-1'").get() as {
      path: string;
    };
    utimesSync(path.path, new Date(), new Date(Date.now() + 5000));
    expect((await session(`?have=${full.version}`)).turns).toHaveLength(2);
  });

  test("new prices reach an open page: from a running server and from the next one", async () => {
    let published: typeof pricing | undefined;
    const app = createApi(db, pricing, {
      newPricing: async () => {
        const table = published;
        published = undefined;
        return table;
      },
    });
    const get = async (server: typeof app, path: string) =>
      (await server.request(path)).json() as Promise<{
        revision: string;
        version: string;
        unchanged?: boolean;
        totals: { cost: { total: number } };
      }>;
    const before = await get(app, "/api/sessions/sess-1");
    const { revision } = await get(app, "/api/live");
    const transcript = await app.request("/api/sessions/sess-1/transcript");
    // The same prices again, as after an ordinary refresh, cost nobody a re-read.
    published = structuredClone(pricing);
    expect((await get(app, "/api/live")).revision).toBe(revision);
    expect((await get(app, `/api/sessions/sess-1?have=${before.version}`)).unchanged).toBe(true);

    const doubled = Object.fromEntries(
      Object.entries(pricing).map(([id, rates]) => [
        id,
        {
          ...rates,
          inputCostPerToken: rates.inputCostPerToken * 2,
          outputCostPerToken: rates.outputCostPerToken * 2,
          cacheReadCostPerToken: rates.cacheReadCostPerToken * 2,
          cacheWrite5mCostPerToken: rates.cacheWrite5mCostPerToken * 2,
          cacheWrite1hCostPerToken: rates.cacheWrite1hCostPerToken * 2,
        },
      ]),
    );
    published = doubled;
    for (const server of [app, createApi(db, doubled)]) {
      expect((await get(server, "/api/live")).revision).not.toBe(revision);
      const after = await get(server, `/api/sessions/sess-1?have=${before.version}`);
      expect(after.totals.cost.total).toBeCloseTo(before.totals.cost.total * 2, 8);
      // The words cost nothing, so they are not sent again.
      const held = transcript.headers.get("x-session-version");
      const again = await server.request(`/api/sessions/sess-1/transcript?have=${held}`);
      expect(again.status).toBe(204);
    }
  });

  test("GET /api/sessions/:id carries the project id, not just its path", async () => {
    // The SPA resolves a session's project from this. Two Claude roots can hold
    // a project for the same working directory, so a `projectPath` match would
    // link to whichever row happened to sort first — the id is unambiguous.
    const res = await api.request("/api/sessions/sess-1");
    const body = (await res.json()) as { projectId?: string; projectPath?: string };
    expect(body.projectId).toBeString();
    expect(projectIdParts(body.projectId ?? "").dirName).toBe("proj-a");
  });

  test("a project route accepts a bare id, so old bookmarks keep working", async () => {
    // Stored ids are root-qualified; a URL saved before that (or typed by hand)
    // resolves when only one root holds the project.
    const res = await api.request("/api/projects/proj-a/sessions");
    expect(res.status).toBe(200);
    expect(((await res.json()) as unknown[]).length).toBeGreaterThan(0);
  });

  test("an unknown project id is a 404", async () => {
    const res = await api.request("/api/projects/nope/sessions");
    expect(res.status).toBe(404);
  });

  test("GET /api/sessions/:id/transcript returns transcript items", async () => {
    const res = await api.request("/api/sessions/sess-1/transcript");
    const body = (await res.json()) as { kind: string }[];
    expect(body[0]?.kind).toBe("prompt");
  });

  test("unknown session id returns 404", async () => {
    const res = await api.request("/api/sessions/nope");
    expect(res.status).toBe(404);
  });

  test("GET /api/sessions/search matches across projects and tags the project", async () => {
    const res = await api.request("/api/sessions/search?q=proj");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { projectPath: string }[];
    expect(body.length).toBeGreaterThan(0);
    expect(body[0]?.projectPath).toBe("/Users/dev/proj");
  });

  test("empty search query returns an empty list", async () => {
    const res = await api.request("/api/sessions/search?q=");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test("GET /api/insights returns the cache summary and ranked projects", async () => {
    const res = await api.request("/api/insights");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      summary: { writeCost: number };
      projects: { projectId: string; writeTokens: number; readTokens: number; ratio: number }[];
    };
    expect(body.summary.writeCost).toBeGreaterThan(0);
    expect(body.projects).toHaveLength(1); // proj-a has cache-write activity
    expect(projectIdParts(body.projects[0]?.projectId ?? "").dirName).toBe("proj-a");
    // fixture: 1000 written, 9000 read → ratio 9, well amortized
    expect(body.projects[0]?.ratio).toBeCloseTo(9, 5);
  });

  test("GET /api/insights carries the ranked portfolio diagnostics", async () => {
    const res = await api.request("/api/insights");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      diagnostics: { code: string; severity: string; evidence: string; action: string }[];
    };
    expect(Array.isArray(body.diagnostics)).toBe(true);
    // One tiny fixture session crosses no conservative threshold, and the
    // warnings-first ordering must hold for whatever does fire.
    const severities = body.diagnostics.map((d) => d.severity);
    const firstInfo = severities.indexOf("info");
    if (firstInfo !== -1) {
      expect(severities.slice(firstInfo).every((s) => s === "info")).toBe(true);
    }
  });

  test("findings are worded for the cost basis, and a flip is not served from the memo", async () => {
    await withStateDir(async () => {
      const own = openDb(":memory:");
      for (let i = 0; i < 30; i++) {
        insertSession(own, {
          path: `/r/projects/p/s${i}.jsonl`,
          cost_total: i < 3 ? 100 : 1,
          turns: 10,
          correction_turns: 3,
        });
      }
      const app = createApi(own, pricing);
      type Body = {
        costBasis: string;
        diagnostics: {
          code: string;
          title: string;
          evidenceTargets: { top?: { ref: string; value: number }[]; sessions?: number }[];
        }[];
      };
      const read = async () => {
        const body = (await (await app.request("/api/insights")).json()) as Body;
        const report = (await (await app.request("/api/report?week=2026-07-01")).json()) as {
          insights: { code: string; title: string }[];
        };
        const titleIn = (list: { code: string; title: string }[]) =>
          list.find((d) => d.code === "spend-concentration")?.title;
        return { body, titles: [titleIn(body.diagnostics), titleIn(report.insights)] };
      };
      const api = await read();
      expect(api.body.costBasis).toBe("api");
      expect(api.titles).toEqual(Array(2).fill("A few sessions carry most of the spend"));
      setCostBasis("subscription");
      const sub = await read();
      expect(sub.body.costBasis).toBe("subscription");
      expect(sub.titles).toEqual(Array(2).fill("A few sessions carry most of the usage"));
      const target = sub.body.diagnostics.find((d) => d.code === "correction-heavy")
        ?.evidenceTargets[0];
      expect(target?.sessions).toBe(30);
      expect(target?.top).toHaveLength(3);
      own.close();
    });
  });

  test("GET /api/session-signals ranks sessions, scopes and refuses", async () => {
    const get = (query: string) => api.request(`/api/session-signals?${query}`);
    const all = (await (await get("signal=cost")).json()) as {
      sessions: number;
      costBasis: string;
      rows: { ref: string; value: number }[];
    };
    expect(all.rows[0]).toMatchObject({ ref: "sess-1" });
    expect(all.rows[0]?.value).toBeGreaterThan(0);
    // A bare project name resolves as it does on every project route.
    const scoped = await get("signal=cost&project=proj-a");
    expect(((await scoped.json()) as { project: { projectPath: string } }).project).toBeTruthy();
    expect((await get("signal=cost&project=nope")).status).toBe(404);
    for (const bad of ["", "signal=", "signal=constructor", "signal=cost&from=yesterday"]) {
      const res = await get(bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBeTruthy();
    }
  });

  test("GET /api/insights/:id/sessions ranks a project's sessions by waste", async () => {
    const res = await api.request("/api/insights/proj-a/sessions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { writeTokens: number }[];
    expect(body).toHaveLength(1);
    expect(body[0]?.writeTokens).toBe(1000);
  });

  test("GET /api/trends returns the daily series and the activity heatmap", async () => {
    const res = await api.request("/api/trends");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      daily: { day: string; cost: number }[];
      heatmap: { weekday: number; hour: number; sessions: number }[];
    };
    expect(body.daily.length).toBeGreaterThan(0);
    expect(typeof body.daily[0]?.day).toBe("string");
    expect(body.heatmap.length).toBeGreaterThan(0);
    expect(body.heatmap[0]?.sessions).toBeGreaterThan(0);
  });

  test("GET /api/sessions/:id says when only the subagent transcripts are left", async () => {
    const orphan = tempClaudeDir("cc-analyzer-orphan");
    const orphanDb = openDb(":memory:");
    try {
      const dir = join(orphan.dir, "projects", "proj-o");
      const subagents = join(dir, "gone", "subagents");
      mkdirSync(subagents, { recursive: true });
      const content = await Bun.file(fixture).text();
      writeFileSync(join(subagents, "agent-a1.jsonl"), content);
      writeFileSync(join(dir, "whole.jsonl"), content);
      await reindex(orphanDb, { pricing });
      const paths = orphanDb.query("SELECT path FROM sessions ORDER BY path").all();
      expect(paths).toHaveLength(2);
      const app = createApi(orphanDb, pricing);
      const flag = async (id: string) =>
        ((await (await app.request(`/api/sessions/${id}`)).json()) as { parentMissing: boolean })
          .parentMissing;
      expect(await flag("gone")).toBe(true);
      expect(await flag("whole")).toBe(false);
    } finally {
      orphanDb.close();
      orphan.cleanup();
    }
  });

  test("GET /api/analytics returns tool/skill/subagent usage", async () => {
    const res = await api.request("/api/analytics");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      tools: { tool: string; uses: number; errors: number; errorRate: number }[];
      skills: { name: string; invocations: number; projects: number; daily: unknown[] }[];
      subagents: unknown[];
    };
    expect(body.tools.length).toBeGreaterThan(0);
    expect(typeof body.tools[0]?.tool).toBe("string");
    expect(body.tools[0]?.uses).toBeGreaterThan(0);
    expect(Array.isArray(body.skills)).toBe(true);
    for (const s of body.skills) {
      expect(typeof s.name).toBe("string");
      expect(typeof s.invocations).toBe("number");
      expect(typeof s.projects).toBe("number");
      expect(Array.isArray(s.daily)).toBe(true);
    }
    expect(Array.isArray(body.subagents)).toBe(true);
  });

  test("GET /api/projects/:id/trends returns project-scoped chart series", async () => {
    const res = await api.request("/api/projects/proj-a/trends");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      daily: { day: string; cost: number }[];
      modelMix: unknown[];
      scatter: unknown[];
      distribution: { sessions: number };
      turnDepth: { turns: number };
      tools: { tool: string }[];
    };
    expect(body.daily.length).toBeGreaterThan(0);
    expect(body.modelMix.length).toBeGreaterThan(0);
    expect(body.distribution.sessions).toBe(1);
    expect(body.turnDepth.turns).toBeGreaterThan(0);
    expect(body.tools.some((t) => t.tool === "Bash")).toBe(true);
    // Unknown ids 404 before touching the memo cache — its keyspace must stay
    // bounded by real projects, not by whatever ids clients probe.
    const other = await api.request("/api/projects/nope/trends");
    expect(other.status).toBe(404);
  });

  test("GET /api/analytics includes the compaction rollup", async () => {
    const res = await api.request("/api/analytics");
    const body = (await res.json()) as {
      compactions: { summary: { totalSessions: number; compactions: number } };
    };
    expect(body.compactions.summary.totalSessions).toBeGreaterThan(0);
    expect(body.compactions.summary.compactions).toBe(0); // fixture has none
  });

  test("GET /api/analytics carries the context-tax and what-if rollups", async () => {
    const res = await api.request("/api/analytics");
    const body = (await res.json()) as {
      contextTax: { summary: { sessions: number }; byProject: { projectId: string }[] };
      whatIf: { rows: { model: string; alternatives: { model: string }[] }[] };
    };
    // The fixture session makes main-chain calls, so it carries a baseline.
    expect(body.contextTax.summary.sessions).toBe(1);
    expect(projectIdParts(body.contextTax.byProject[0]?.projectId ?? "").dirName).toBe("proj-a");
    // Both fixture models are priceable, so each is the other's alternative.
    expect(body.whatIf.rows.length).toBeGreaterThan(0);
    expect(body.whatIf.rows[0]?.alternatives.length).toBeGreaterThan(0);
  });

  test("GET /api/analytics carries the parse-coverage rollup", async () => {
    const res = await api.request("/api/analytics");
    const body = (await res.json()) as {
      parseCoverage: {
        summary: { sessions: number; lines: number; unknownEvents: number; unparsedShare: number };
        byVersion: { version: string; lines: number }[];
      };
    };
    expect(body.parseCoverage.summary.sessions).toBe(1);
    expect(body.parseCoverage.summary.lines).toBe(10);
    // The fixture carries one future/unknown event type.
    expect(body.parseCoverage.summary.unknownEvents).toBe(1);
    expect(body.parseCoverage.summary.unparsedShare).toBeCloseTo(0.1, 10);
    expect(body.parseCoverage.byVersion[0]?.version).toBe("1.3.0");
  });

  test("GET /api/sessions/:id carries the session's parse coverage", async () => {
    const list = (await (await api.request("/api/projects/proj-a/sessions")).json()) as {
      sessionId: string;
    }[];
    const id = list[0]?.sessionId as string;
    const body = (await (await api.request(`/api/sessions/${id}`)).json()) as {
      parseCoverage?: {
        lines: number;
        parseErrors: number;
        unknownEvents: number;
        bookkeepingEvents: number;
      };
    };
    expect(body.parseCoverage).toEqual({
      lines: 10,
      parseErrors: 0,
      unknownEvents: 1,
      bookkeepingEvents: 0,
    });
  });

  test("GET /api/audit accuses nothing while the index is empty", async () => {
    const app = createApi(openDb(":memory:"), pricing);
    const audit = (await (await app.request("/api/audit")).json()) as SetupAudit;
    expect(audit.counts.skills + audit.counts.mcpServers).toBeGreaterThan(0);
    expect(audit.findings).toEqual([]);
    expect(audit.noSessions).toBe(true);
  });

  test("GET /api/audit cross-references the installed setup with usage", async () => {
    const res = await api.request("/api/audit");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      inventory: { present: boolean; skills: { name: string }[] };
      counts: { skills: number; mcpServers: number };
      plugins: unknown[];
      findings: { code: string; subject: string; severity: string }[];
    };
    expect(body.inventory.present).toBe(true);
    // No plugins installed in the fixture setup, but the field always ships.
    expect(body.plugins).toEqual([]);
    expect(body.counts).toMatchObject({ skills: 1, mcpServers: 1 });
    // The fixture session uses neither the installed skill nor the MCP server.
    expect(body.findings.map((f) => f.code)).toEqual(["unused-mcp-server", "unused-skill"]);
    expect(body.findings[0]?.subject).toBe("github");
  });

  test("GET /api/report defaults to the last complete week", async () => {
    // Fresh state dir: the cost-basis assertion below needs the default pref.
    const res = await withStateDir(() => api.request("/api/report"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      period: { start: string; end: string };
      prior: { start: string; end: string };
      today: string;
      headline: { sessions: { current: number; prior: number } };
      insights: unknown[];
      costBasis: string;
    };
    // Monday-anchored, seven days long, and strictly before today.
    expect(body.period.start < body.period.end).toBe(true);
    expect(body.period.end < body.today).toBe(true);
    expect(new Date(`${body.period.start}T00:00:00Z`).getUTCDay()).toBe(1);
    expect(body.prior.end).toBe(
      new Date(Date.parse(`${body.period.start}T00:00:00Z`) - 86_400_000)
        .toISOString()
        .slice(0, 10),
    );
    expect(Array.isArray(body.insights)).toBe(true);
    // The cost-basis display preference rides along like on /api/stats.
    expect(body.costBasis).toBe("api");
    // The render-aid `knownLabels` stays out of the payload.
    expect("knownLabels" in body).toBe(false);
  });

  test("GET /api/report?week= scopes to the week containing that day", async () => {
    // The fixture session is dated 2026-07-01 (Wed) → week 06-29 … 07-05.
    const res = await api.request("/api/report?week=2026-07-03");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      period: { start: string; end: string };
      headline: { sessions: { current: number } };
      projects: { projectId: string; cost: number }[];
    };
    expect(body.period).toEqual({ start: "2026-06-29", end: "2026-07-05" });
    expect(body.headline.sessions.current).toBe(1);
    expect(projectIdParts(body.projects[0]?.projectId ?? "").dirName).toBe("proj-a");

    // Same index, different week → a different payload (the memo key carries
    // the requested week, so one week's digest can't be served for another).
    const other = await api.request("/api/report?week=2026-06-22");
    const otherBody = (await other.json()) as { period: { start: string } };
    expect(otherBody.period.start).toBe("2026-06-22");
  });

  test("GET /api/report refuses a week that has not started, with a sentence", async () => {
    const res = await api.request("/api/report?week=2098-01-01");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/^The week .* not started yet/);
  });

  test("GET /api/session-signals takes a range of call days and checks it", async () => {
    const get = (q: string) => api.request(`/api/session-signals?signal=cost&${q}`);
    const report = (await (
      await api.request("/api/report?week=2026-07-03")
    ).json()) as WeeklyDigest;
    const list = (await (
      await get(`active-from=${report.period.start}&active-to=${report.period.end}`)
    ).json()) as { total: number; sessions: number; scope: unknown };
    expect(list.total).toBeCloseTo(report.headline.cost.current, 9);
    expect(list.sessions).toBe(report.headline.sessions.current);
    expect((await get("active-from=soon")).status).toBe(400);
  });

  test("GET /api/report rejects a malformed week", async () => {
    const res = await api.request("/api/report?week=nope");
    expect(res.status).toBe(400);
    expect((await res.json()) as { error: string }).toEqual({
      error: "week must be a YYYY-MM-DD day",
    });
  });

  test("aggregate responses are cached until the index fingerprint changes", async () => {
    const first = await (await api.request("/api/analytics")).text();
    const again = await (await api.request("/api/analytics")).text();
    expect(again).toBe(first); // served from cache: byte-identical

    // A reindex bumps indexed_at → fingerprint changes → payload rebuilt (and
    // still equal in content for the same underlying sessions).
    await reindex(db, { pricing, rebuild: true });
    const rebuilt = await api.request("/api/analytics");
    expect(rebuilt.status).toBe(200);
    const body = (await rebuilt.json()) as { tools: unknown[] };
    expect(body.tools.length).toBeGreaterThan(0);
  });
});

describe("web API · stale index", () => {
  test("a session whose file was deleted after indexing 404s with a hint", async () => {
    const stalePath = join(claude.dir, "projects", "proj-a", "sess-stale.jsonl");
    writeFileSync(stalePath, await Bun.file(fixture).text());
    await reindex(db, { pricing });
    rmSync(stalePath, { force: true });
    // Not reindexed: the index still points at the deleted file.
    const res = await api.request("/api/sessions/sess-stale");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("re-run");
    // Clean the stale row so it doesn't leak into other tests.
    await reindex(db, { pricing });
  });
});

describe("createApp · Host-header guard", () => {
  test("loopback app 403s a non-local Host (DNS-rebinding defense)", async () => {
    const app = createApp(db, pricing, { loopbackOnly: true });
    const res = await app.request("/api/stats", { headers: { host: "evil.example" } });
    expect(res.status).toBe(403);
  });

  test("loopback app allows localhost and bracketed IPv6 loopback", async () => {
    const app = createApp(db, pricing, { loopbackOnly: true });
    const a = await app.request("/api/stats", { headers: { host: "localhost:4317" } });
    const b = await app.request("/api/stats", { headers: { host: "[::1]:4317" } });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
  });

  test("a non-loopback app still 403s a foreign DNS name, as JSON with a way out", async () => {
    const app = createApp(db, pricing, { loopbackOnly: false, bindHost: "0.0.0.0" });
    const res = await app.request("/api/stats", { headers: { host: "evil.example" } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain("--allow-host=evil.example");
    const page = await app.request("/", { headers: { host: "evil.example" } });
    expect(page.status).toBe(403);
    // A name that no URL can hold is never repeated.
    const hostile = await app.request("/", { headers: { host: "<script>x" } });
    expect(await hostile.text()).not.toContain("<script>");
    expect(
      (await app.request("/api/stats", { headers: { host: "192.168.1.9:4317" } })).status,
    ).toBe(200);
  });

  test("a request through an allowed proxy name reads but cannot write", async () => {
    const app = createApp(db, pricing, { loopbackOnly: true, allowHosts: ["box.example"] });
    const host = { host: "box.example" };
    expect((await app.request("/api/stats", { headers: host })).status).toBe(200);
    expect((await app.request("/api/export", { headers: host })).status).toBe(403);
    const put = await app.request("/api/prefs", {
      method: "PUT",
      headers: { ...host, "content-type": "application/json" },
      body: "{}",
    });
    expect(put.status).toBe(403);
  });

  test("the page cannot be framed", async () => {
    const app = createApp(db, pricing, { loopbackOnly: true });
    const res = await app.request("/", { headers: { host: "localhost" } });
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  test("unknown /api path returns JSON 404, not the SPA", async () => {
    const app = createApp(db, pricing, { loopbackOnly: true });
    const res = await app.request("/api/nope", { headers: { host: "localhost" } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });
});

describe("isLoopbackHost", () => {
  test("accepts loopback spellings with or without a port", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost:4317")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]:9999")).toBe(true);
  });
  test("hostChecker: names an outside site cannot own, plus the allowed ones", () => {
    const exposed = hostChecker({
      loopbackOnly: false,
      bindHost: "nas.lan",
      machineName: "Studio.corp.example",
      allowHosts: ["cc.example:8443"],
    });
    for (const ok of [
      "localhost:4317",
      "10.0.0.5:4317",
      "[fe80::1]:4317",
      "nas.lan",
      "studio.corp.example",
      "studio:4317",
      "studio.local.",
      "CC.example",
    ])
      expect([ok, exposed(ok)]).toEqual([ok, true]);
    for (const bad of [
      undefined,
      "",
      "evil.example",
      "10.0.0.5.evil.example",
      "x@localhost",
      "a/b",
    ])
      expect([bad, exposed(bad)]).toEqual([bad, false]);

    const local = hostChecker({ loopbackOnly: true, machineName: "studio", allowHosts: ["p.x"] });
    expect(["localhost", "p.x", "studio", "10.0.0.5"].map(local)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
  test("rejects non-loopback and garbage", () => {
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);
    expect(isLoopbackHost("")).toBe(false);
  });
});

/** A Spawner emitting canned stream-json, so the analyze route can be exercised
 *  without a real `claude` install. An optional `gapMs` delays between the
 *  emitted lines, standing in for Claude Code's silent think gaps so the
 *  route's heartbeat can be observed. */
function fakeSpawn(lines: string[], gapMs = 0): Spawner {
  return () => ({
    stdout: new ReadableStream<Uint8Array>({
      async start(controller) {
        const enc = new TextEncoder();
        for (const line of lines) {
          if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
          controller.enqueue(enc.encode(line));
        }
        controller.close();
      },
    }),
    stderr: null,
    exited: Promise.resolve(0),
  });
}

describe("POST /api/sessions/:id/analyze", () => {
  test("404s an unknown session id", async () => {
    const local = createApi(db, pricing, { resolveClaudeBinary: () => "/x/claude" });
    const res = await local.request("/api/sessions/nope/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "sonnet" }),
    });
    expect(res.status).toBe(404);
  });

  test("400s an invalid model before spawning anything", async () => {
    const local = createApi(db, pricing, { resolveClaudeBinary: () => "/x/claude" });
    const res = await local.request("/api/sessions/sess-1/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "sonnet; rm -rf /" }),
    });
    expect(res.status).toBe(400);
  });

  test("503s when Claude Code is not installed", async () => {
    const local = createApi(db, pricing, { resolveClaudeBinary: () => undefined });
    const res = await local.request("/api/sessions/sess-1/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "sonnet" }),
    });
    expect(res.status).toBe(503);
  });

  test("streams NDJSON analysis events from the fake claude", async () => {
    const lines = [
      `${JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "Hi" } } })}\n`,
      `${JSON.stringify({ type: "result", result: "Hi", total_cost_usd: 0.05 })}\n`,
    ];
    const local = createApi(db, pricing, {
      resolveClaudeBinary: () => "/x/claude",
      spawn: fakeSpawn(lines),
    });
    const res = await local.request("/api/sessions/sess-1/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "sonnet" }),
    });
    expect(res.status).toBe(200);
    const events = parseNdjson(await res.text());
    expect(events.some((e) => e.type === "text" && e.delta === "Hi")).toBe(true);
    const result = events.find((e) => e.type === "result");
    expect(result?.costUsd).toBe(0.05);
  });

  test("emits newline heartbeats through silent gaps without breaking the NDJSON", async () => {
    const lines = [
      `${JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "Hi" } } })}\n`,
      `${JSON.stringify({ type: "result", result: "Hi", total_cost_usd: 0.05 })}\n`,
    ];
    // Heartbeat far faster than the inter-line gap, so at least one bare newline
    // lands between the two events — exactly what keeps the socket from idling
    // out during a long think. The client-style parser must skip those blanks.
    const local = createApi(db, pricing, {
      resolveClaudeBinary: () => "/x/claude",
      spawn: fakeSpawn(lines, 60),
      heartbeatMs: 10,
    });
    const res = await local.request("/api/sessions/sess-1/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "sonnet" }),
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    // A heartbeat actually fired (there is a blank line in the raw stream)…
    expect(raw.split("\n").some((line) => line.trim() === "")).toBe(true);
    // …yet skipping blanks (as the SPA does) still yields clean events.
    const events = parseNdjson(raw);
    expect(events.some((e) => e.type === "text" && e.delta === "Hi")).toBe(true);
    expect(events.find((e) => e.type === "result")?.costUsd).toBe(0.05);
  });
});

/** Parse an NDJSON body the way the SPA's reader does: skip blank lines (the
 *  route's keep-alive heartbeats) and JSON.parse the rest. */
function parseNdjson(body: string): Record<string, unknown>[] {
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("/api/prefs analysisModel", () => {
  test("GET defaults analysisModel to sonnet", async () => {
    await withStateDir(async () => {
      const res = await api.request("/api/prefs");
      const body = (await res.json()) as { analysisModel: string };
      expect(body.analysisModel).toBe("sonnet");
    });
  });

  test("PUT persists a valid analysisModel and echoes it back", async () => {
    await withStateDir(async () => {
      const res = await api.request("/api/prefs", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ analysisModel: "opus" }),
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { analysisModel: string }).analysisModel).toBe("opus");
      const after = (await (await api.request("/api/prefs")).json()) as { analysisModel: string };
      expect(after.analysisModel).toBe("opus");
    });
  });

  test("PUT rejects an invalid analysisModel with 400", async () => {
    await withStateDir(async () => {
      const res = await api.request("/api/prefs", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ analysisModel: "bad model!" }),
      });
      expect(res.status).toBe(400);
    });
  });
});

describe("write-route guards", () => {
  const put = (
    a: ReturnType<typeof createApi>,
    headers: Record<string, string>,
    path = "/api/prefs",
  ) =>
    a.request(path, {
      method: path === "/api/prefs" ? "PUT" : "POST",
      headers,
      body: JSON.stringify({ costBasis: "api" }),
    });

  test("non-loopback (allowWrites false) 403s prefs write, analyze, and export", async () => {
    const local = createApi(db, pricing, {
      allowWrites: false,
      resolveClaudeBinary: () => "/x/claude",
    });
    const json = { "content-type": "application/json" };
    expect((await put(local, json)).status).toBe(403);
    expect((await put(local, json, "/api/sessions/sess-1/analyze")).status).toBe(403);
    expect((await local.request("/api/export")).status).toBe(403);
    expect((await local.request("/api/prefs")).status).toBe(200); // reads stay open
  });

  test("createApp wires allowWrites from loopbackOnly", async () => {
    const app = createApp(db, pricing, { loopbackOnly: false });
    const res = await app.request("/api/export", { headers: { host: "127.0.0.1" } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain("ssh -L");
  });

  test("the way in names the port the server really listens on", async () => {
    const app = createApp(db, pricing, { loopbackOnly: true, readOnly: false });
    // `Bun.serve` passes its server as the second argument; a proxy's own port is
    // in the address the browser used.
    const get = (path: string, server?: { port: number }) =>
      app.request(path, { headers: { host: "localhost:8443", via: "1.1 box" } }, server);
    const refused = async (server?: { port: number }) =>
      ((await (await get("/api/export", server)).json()) as { error: string }).error;
    expect(await refused({ port: 5000 })).toContain("ssh -L 5000:localhost:5000 <computer>");
    expect(await refused({ port: 5000 })).toContain("http://localhost:5000.");
    expect(await refused()).toContain("ssh -L <port>:localhost:<port>");
    expect(await (await get("/api/prefs", { port: 5000 })).json()).toMatchObject({
      readOnly: "network",
      port: 5000,
    });
  });

  test("rejects a non-JSON content type", async () => {
    await withStateDir(async () => {
      const res = await put(api, { "content-type": "text/plain" });
      expect(res.status).toBe(415);
      expect(getCostBasis()).toBe("api");
    });
  });

  test("rejects a cross-origin Origin, accepts same-origin and absent Origin", async () => {
    await withStateDir(async () => {
      const base = { "content-type": "application/json", host: "localhost:4317" };
      expect((await put(api, { ...base, origin: "http://evil.example" })).status).toBe(403);
      expect((await put(api, { ...base, origin: "http://localhost:4317" })).status).toBe(200);
      expect((await put(api, base)).status).toBe(200);
    });
  });
});

describe("read-only access", () => {
  const json = { "content-type": "application/json" };
  /** What a request with these headers may do, over every guarded route. */
  const access = async (
    headers: Record<string, string>,
    opts: { readOnly?: boolean; loopbackOnly?: boolean } = {},
  ) => {
    const app = createApp(db, pricing, {
      loopbackOnly: opts.loopbackOnly ?? true,
      readOnly: opts.readOnly,
    });
    const h = { host: "localhost:4317", ...headers };
    const send = (path: string, method: string) =>
      app.request(path, { method, headers: { ...h, ...json }, body: "{}" });
    const put = await send("/api/prefs", "PUT");
    // An unknown session: 404 past the guard, so no run can start.
    const analyze = await send("/api/sessions/nope/analyze", "POST");
    const zip = await app.request("/api/export?format=csv", { method: "HEAD", headers: h });
    const prefs = await app.request("/api/prefs", { headers: h });
    const { readOnly } = (await prefs.json()) as { readOnly?: string };
    return [put.status, analyze.status, zip.status, readOnly];
  };
  const FULL = [200, 404, 200, undefined];
  const closed = (reason: string) => [403, 403, 403, reason];

  test("local browsers, scripts and SSH port forwarding keep full access", async () => {
    await withStateDir(async () => {
      for (const headers of [
        {},
        { origin: "http://localhost:4317", referer: "http://localhost:4317/" },
        { host: "localhost:8000", origin: "http://localhost:8000" },
        { host: "127.0.0.1:4317", referer: "http://127.0.0.1:4317/#/session/x" },
        { host: "[::1]:4317", origin: "http://[::1]:4317" },
        // A dev server on another local port, proxying with a rewritten Host.
        { referer: "http://localhost:5173/" },
      ] as Record<string, string>[])
        expect([headers, await access(headers)]).toEqual([headers, FULL]);
    });
  });

  test("a proxy that rewrites Host is found by its headers or the page's address", async () => {
    for (const headers of [
      { forwarded: "for=192.0.2.7" },
      { "x-forwarded-for": "127.0.0.1" },
      { "X-Forwarded-Proto": "https" },
      { "x-forwarded-host": "localhost" },
      { "x-real-ip": "192.0.2.7" },
      { via: "1.1 box" },
      { referer: "http://cc.home.lan:4418/" },
      { origin: "https://cc.home.lan" },
      { origin: "null" },
    ] as Record<string, string>[])
      expect([headers, await access(headers)]).toEqual([headers, closed("network")]);
  });

  test("--read-only closes the same routes for everyone, and a network bind says why", async () => {
    expect(await access({}, { readOnly: true })).toEqual(closed("flag"));
    expect(await access({}, { loopbackOnly: false })).toEqual(closed("bind"));
    expect(await access({}, { readOnly: true, loopbackOnly: false })).toEqual(closed("flag"));
  });

  test("reads stay open, single-session reports included", async () => {
    const app = createApp(db, pricing, { loopbackOnly: true, readOnly: true });
    const h = { headers: { host: "localhost" } };
    expect((await app.request("/api/stats", h)).status).toBe(200);
    expect((await app.request("/api/sessions/sess-1/report?format=html", h)).status).toBe(200);
    for (const [route, key] of [
      ["/api/session-signals?signal=cost", "rows"],
      ["/api/sessions/resolve?ref=sess-1", "sessions"],
    ] as const) {
      const res = await app.request(route, h);
      expect(res.status).toBe(200);
      expect(((await res.json()) as Record<string, unknown[]>)[key]).not.toEqual([]);
    }
  });
});

describe("GET /api/report?redact=1", () => {
  test("answers with the shareable form beside the full one, never one for the other", async () => {
    await withStateDir(async () => {
      const get = async (q: string) =>
        (await (await api.request(`/api/report?week=2026-07-03${q}`)).json()) as WeeklyDigest;
      const [full, safe, light] = [
        await get(""),
        await get("&redact=1"),
        await get("&redact=1&insights=0"),
      ];
      expect(full.redacted).toBe(false);
      expect(full.projects[0]?.projectPath).toStartWith("/");
      expect(safe.redacted).toBe(true);
      expect(safe.projects[0]).toMatchObject({ projectAlias: "Project 1", projectPath: null });
      expect(safe.headline).toEqual(full.headline);
      expect(light).toEqual(safe);
      expect((await get("")).redacted).toBe(false);
      expect((await api.request("/api/report?redact=yes")).status).toBe(400);
    });
  });
});

describe("cross-site requests", () => {
  test("another site cannot trigger API work; same-origin, typed and curl requests pass", async () => {
    const status = async (site?: string) =>
      (await api.request("/api/prefs", { headers: site ? { "sec-fetch-site": site } : {} })).status;
    expect(await status("cross-site")).toBe(403);
    expect(await status("same-site")).toBe(403);
    expect(await status("same-origin")).toBe(200);
    expect(await status("none")).toBe(200);
    expect(await status()).toBe(200);
    const res = await api.request("/api/export", { headers: { "sec-fetch-site": "cross-site" } });
    expect(res.status).toBe(403);
  });
});

describe("spaCsp", () => {
  const sha = (s: string) =>
    `'sha256-${new Bun.CryptoHasher("sha256").update(s).digest("base64")}'`;

  test("allows exactly the inline scripts by hash and forbids framing", () => {
    const csp = spaCsp(
      '<head><script>a()</script><script type="module" crossorigin>b("<script>x<\\/script>")\r\n</script></head>',
    );
    expect(csp).toContain(`script-src ${sha("a()")} ${sha('b("<script>x<\\/script>")\n')};`);
    expect(csp).toContain("connect-src 'self';");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  test("telemetry adds only its own origin", () => {
    expect(spaCsp("", "https://stats.example/api/event")).toContain(
      "connect-src 'self' https://stats.example;",
    );
  });
});

describe("error bodies", () => {
  test("an unexpected failure is JSON with a message", async () => {
    const broken = openDb(":memory:");
    const local = createApi(broken, pricing);
    broken.close();
    const res = await local.request("/api/projects");
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error.length).toBeGreaterThan(0);
  });

  test("an unknown session says what to do", async () => {
    const res = await api.request("/api/sessions/nope");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain("cc-analyzer index");
  });
});

describe("prefs write is all or nothing", () => {
  test("a bad model does not save the valid cost basis sent with it", async () => {
    await withStateDir(async () => {
      const res = await api.request("/api/prefs", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ costBasis: "subscription", analysisModel: "--bad" }),
      });
      expect(res.status).toBe(400);
      expect(getCostBasis()).toBe("api");
    });
  });
});

describe("session references", () => {
  type Row = { sessionId: string; path: string; ref: string; turns: number };
  let refClaude: ReturnType<typeof tempClaudeDir>;
  let refDb: Database;
  let refApi: ReturnType<typeof createApi>;
  let rows: Row[];

  const PARENT = "aaaaaaaa-0000-4000-8000-000000000001";
  const CONT = "bbbbbbbb-0000-4000-8000-000000000002";

  beforeAll(async () => {
    refClaude = tempClaudeDir("cc-analyzer-refs");
    const content = (await Bun.file(fixture).text()).replace(
      /"sessionId":"[^"]*"/g,
      `"sessionId":"${PARENT}"`,
    );
    const put = (project: string, name: string, extra = "") => {
      mkdirSync(join(refClaude.dir, "projects", project), { recursive: true });
      writeFileSync(join(refClaude.dir, "projects", project, `${name}.jsonl`), content + extra);
    };
    const prompt = (uuid: string) =>
      `${JSON.stringify({ type: "user", uuid, sessionId: PARENT, timestamp: "2026-07-01T11:00:00Z", message: { role: "user", content: "one more thing" } })}\n`;
    put("proj-a", PARENT);
    // A continuation: another file that repeats the parent's session id.
    put("proj-a", CONT, prompt("c1"));
    // The same file name again, in another project.
    put("proj-b", PARENT, prompt("d1") + prompt("d2"));
    refDb = openDb(":memory:");
    await reindex(refDb, { pricing });
    refApi = createApi(refDb, pricing);
    const res = await refApi.request("/api/sessions/search?q=dev/proj");
    rows = (await res.json()) as Row[];
  });
  afterAll(() => {
    refDb.close();
    refClaude.cleanup();
  });

  test("rows that share a session id each open their own session", async () => {
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.sessionId))).toEqual(new Set([PARENT]));
    expect(new Set(rows.map((r) => r.ref)).size).toBe(3);
    // A unique file name is its own reference; only real duplicates get a tag.
    expect(rows.map((r) => r.ref)).toContain(CONT);
    for (const row of rows) {
      const res = await refApi.request(`/api/sessions/${encodeURIComponent(row.ref)}`);
      const body = (await res.json()) as { ref: string; totals: { turns: number } };
      expect([row.ref, body.ref, body.totals.turns]).toEqual([row.ref, row.ref, row.turns]);
    }
  });

  test("a plain session id keeps working, and says which other copies it could mean", async () => {
    const res = await refApi.request(`/api/sessions/${PARENT}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ref: string; copies?: Row[] };
    // The two files of that name; the continuation is a session of its own.
    expect(body.copies).toHaveLength(1);
    expect(body.copies?.[0]?.ref).not.toBe(body.ref);
    expect(body.copies?.[0]?.ref.startsWith(`${PARENT}~`)).toBe(true);
    // A ref from a list names one file, so there is nothing to choose.
    for (const row of rows) {
      const one = await refApi.request(`/api/sessions/${encodeURIComponent(row.ref)}`);
      expect(((await one.json()) as { copies?: Row[] }).copies).toBeUndefined();
    }
  });

  test("resolve: an exact path is that file, a bare id offers every copy", async () => {
    const resolve = async (ref: string) => {
      const res = await refApi.request(`/api/sessions/resolve?ref=${encodeURIComponent(ref)}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { sessions: Row[] }).sessions.map((s) => s.path);
    };
    const copies = rows.filter((r) => r.ref.startsWith(PARENT)).map((r) => r.path);
    expect(copies).toHaveLength(2);
    for (const path of copies) {
      expect(await resolve(path)).toEqual([path]);
      expect(await resolve(` "${path}" `)).toEqual([path]);
      expect(await resolve(path.replace(/\.jsonl$/, "/subagents/agent-1.jsonl"))).toEqual([path]);
    }
    expect((await resolve(PARENT)).sort()).toEqual([...copies].sort());
    // A path from elsewhere falls back to its file name.
    expect((await resolve(`/elsewhere/${PARENT}.jsonl`)).sort()).toEqual([...copies].sort());
    expect(await resolve(CONT)).toEqual([rows.find((r) => r.ref === CONT)?.path ?? ""]);
    for (const row of rows) expect(await resolve(row.ref)).toEqual([row.path]);
    for (const none of ["", "%", "nope", fixture]) expect(await resolve(none)).toEqual([]);
  });

  test("every session list carries ref", async () => {
    const get = async (path: string) => (await refApi.request(path)).json();
    const projectId = ((await get("/api/projects")) as { projectId: string }[])[0]?.projectId ?? "";
    const id = encodeURIComponent(projectId);
    const lists = [
      ((await get("/api/stats")) as { top: Row[] }).top,
      ((await get("/api/trends")) as { scatter: Row[] }).scatter,
      ((await get(`/api/projects/${id}/trends`)) as { scatter: Row[] }).scatter,
      (await get(`/api/projects/${id}/sessions`)) as Row[],
      (await get(`/api/insights/${id}/sessions`)) as Row[],
    ];
    for (const list of lists) {
      expect(list.length).toBeGreaterThan(0);
      for (const row of list)
        expect(rows.find((r) => r.path === row.path)?.ref ?? "").toBe(row.ref);
    }
  });

  test("a pasted path opens the indexed session, exact or respelled", async () => {
    const target = rows.find((r) => r.ref === CONT) as Row;
    for (const p of [target.path, `~/.claude/projects/proj-a/${CONT}.jsonl`]) {
      const res = await refApi.request(`/api/sessions/${encodeURIComponent(p)}`);
      expect(((await res.json()) as { ref: string }).ref).toBe(CONT);
      const found = await refApi.request(`/api/sessions/search?q=${encodeURIComponent(p)}`);
      expect(((await found.json()) as Row[])[0]?.ref).toBe(CONT);
    }
    // Only indexed rows ever resolve: no arbitrary file is read.
    const other = await refApi.request(`/api/sessions/${encodeURIComponent(fixture)}`);
    expect(other.status).toBe(404);
  });

  test.skipIf(!Bun.which("zip") || !Bun.which("unzip"))(
    "exporting by ref writes that file, not another with its session id",
    async () => {
      const res = await refApi.request(`/api/export?session=${CONT}&format=json&transcript=1`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toContain("-session-bbbbbbbb-full-");
      const zip = join(refClaude.dir, "out.zip");
      await Bun.write(zip, await res.arrayBuffer());
      const text = await new Response(Bun.spawn(["unzip", "-p", zip]).stdout).text();
      expect(text).toContain("one more thing");
    },
  );

  test("search reports the uncapped total", async () => {
    const res = await refApi.request("/api/sessions/search?q=dev/proj&limit=2");
    expect(await res.json()).toHaveLength(2);
    expect(res.headers.get("x-total-count")).toBe("3");
    // The exact hit is counted once, not once as exact and once as fuzzy.
    const exact = await refApi.request(`/api/sessions/search?q=${PARENT}&limit=2`);
    expect(await exact.json()).toHaveLength(2);
    expect(exact.headers.get("x-total-count")).toBe("3");
    const none = await refApi.request("/api/sessions/search?q=");
    expect(none.headers.get("x-total-count")).toBe("0");
  });
});

describe("response hardening and id decoding", () => {
  test("a literal percent in a session id 404s instead of 500", async () => {
    for (const p of ["/api/sessions/%25", "/api/sessions/%25/transcript"]) {
      const res = await api.request(p);
      expect(res.status).toBe(404);
    }
  });

  test("API responses carry nosniff; report HTML carries a CSP", async () => {
    const res = await api.request("/api/prefs");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await api.request("/api/sessions/sess-1/report?format=html");
    expect(html.status).toBe(200);
    expect(html.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(html.headers.get("content-disposition")).toContain('"cc-analyzer-sess-1.html"');
    const redacted = await api.request("/api/sessions/sess-1/report?format=md&redact=1");
    expect(redacted.headers.get("content-disposition")).toContain(
      '"cc-analyzer-sess-1-redacted.md"',
    );
  });
});

test("HEAD /api/export answers with the download's headers and starts no export", async () => {
  const previous = process.env.TMPDIR;
  const temp = mkdtempSync(join(tmpdir(), "cc-analyzer-head-"));
  process.env.TMPDIR = temp;
  try {
    for (let i = 0; i < 2; i++) {
      const head = await api.request("/api/export?format=csv&redact=1", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toBe("application/zip");
      expect(head.headers.get("content-disposition")).toContain("-export-portfolio-redacted-");
    }
    expect((await api.request("/api/export?format=pdf", { method: "HEAD" })).status).toBe(400);
    expect(readdirSync(temp)).toEqual([]);

    // The slot is free: without the `zip` command this is a 500, never a 429.
    const get = await api.request("/api/export?format=csv");
    expect(get.status).toBe(Bun.which("zip") ? 200 : 500);
    await get.arrayBuffer();
    expect(readdirSync(temp)).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});
