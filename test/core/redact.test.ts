import { describe, expect, test } from "bun:test";
import { analyzeSession, type SessionAnalysis } from "../../src/core/analyze.ts";
import type { SessionEvent } from "../../src/core/events.ts";
import { parseSessionText } from "../../src/core/parser.ts";
import { bundledPricing } from "../../src/core/pricing-source.ts";
import {
  buildSessionJsonPayload,
  isPublicModel,
  modelNames,
  REDACT_VERBATIM_KEYS,
  REDACTED,
  redactAggregate,
  redactAnalysis,
  TRANSCRIPT_MAX_BODY_CHARS,
  TRANSCRIPT_MAX_ITEMS,
} from "../../src/core/redact.ts";
import { sessionExporter } from "../../src/core/session-export.ts";
import { inspectSessionHealth, type SessionHealthReport } from "../../src/core/session-health.ts";
import { sessionWhatIf } from "../../src/core/session-insights.ts";
import { buildSessionHtml, buildSessionMarkdown } from "../../src/core/session-markdown.ts";
import type { TranscriptItem } from "../../src/core/transcript.ts";
import { assistantEvent, promptEvent, toolUseBlock } from "../helpers/events.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";

const CANARY = "CANARY";
type TurnStepLike = SessionAnalysis["turns"][number]["apiCalls"][number]["steps"][number];

async function baseAnalysis(): Promise<SessionAnalysis> {
  const text = await Bun.file(new URL("../fixtures/sample-session.jsonl", import.meta.url)).text();
  const parsed = parseSessionText(text);
  const a = analyzeSession(parsed.events, pricing, { coverage: parsed.coverage });
  // Populate every free-text field the fixture leaves empty.
  a.title = "a title";
  a.projectPath = "/p/proj";
  a.gitBranches = ["feat/x"];
  a.filesTouched = ["/p/proj/a.ts", "/p/proj/b.ts"];
  a.rereadFiles = ["/p/proj/a.ts"];
  a.rereadCounts = { "/p/proj/a.ts": 4 };
  a.bashCommands = { git: 2 };
  a.bashErrors = { git: 1 };
  a.commandHeads = { "git status": 2 };
  a.commandHeadErrors = { "git status": 1 };
  a.skills = { "my-skill": 2 };
  a.skillErrors = { "my-skill": 1 };
  a.slashCommands = { "my-skill": 1, "my-typed-skill": 2 };
  a.skillTurnCosts = { "my-skill": { turns: 1, cost: 0.5 } };
  a.subagents = ["Explore"];
  a.sidechainBursts = [
    { subagentType: "Explore", agentId: "agent-1", apiCalls: 1, cost: 1, tokens: a.totals.tokens },
  ];
  a.compactions = [{ timestamp: "2026-07-01T10:00:00.000Z", uuid: "c1", trigger: "auto" }];
  return a;
}

/** Every string value gets the canary, so each rule must judge the value. */
function canarizeValues(v: unknown): unknown {
  if (typeof v === "string") return `${v}${CANARY}`;
  if (Array.isArray(v)) return v.map(canarizeValues);
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, canarizeValues(x)]));
  }
  return v;
}

/** The fields of T that are records: their keys are data, and can be text. */
type RecordField<T> = Exclude<
  { [K in keyof T]-?: string extends keyof NonNullable<T[K]> ? K : never }[keyof T],
  { [K in keyof T]-?: NonNullable<T[K]> extends readonly unknown[] | string ? K : never }[keyof T]
>;

/** Typed so that a new record in `SessionAnalysis` does not compile until it is
 *  listed here, and then fails below until redact.ts has a rule for its keys. */
const RECORD_FIELDS: Record<RecordField<SessionAnalysis>, true> = {
  models: true,
  tools: true,
  toolErrors: true,
  skills: true,
  skillErrors: true,
  skillTurnCosts: true,
  slashCommands: true,
  rereadCounts: true,
  stopReasons: true,
  permissionModes: true,
  bashCommands: true,
  bashErrors: true,
  commandHeads: true,
  commandHeadErrors: true,
  retriesByTool: true,
};
const TURN_RECORD_FIELDS: Record<RecordField<SessionAnalysis["turns"][number]>, true> = {
  toolCounts: true,
};

const verbatim = new Set<string>(REDACT_VERBATIM_KEYS);

interface Hit {
  path: string;
  key: string;
  kind: "value" | "key";
  parentKey: string;
}

function findCanaries(v: unknown, key = "", parentKey = "", path = "$", hits: Hit[] = []): Hit[] {
  if (typeof v === "string") {
    if (v.includes(CANARY)) hits.push({ path, key, kind: "value", parentKey });
  } else if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) findCanaries(x, key, parentKey, `${path}[${i}]`, hits);
  } else if (typeof v === "object" && v !== null) {
    for (const [k, x] of Object.entries(v)) {
      if (k.includes(CANARY))
        hits.push({ path: `${path}.${k}`, key: k, kind: "key", parentKey: key });
      findCanaries(x, k, key, `${path}.${k}`, hits);
    }
  }
  return hits;
}

describe("redactAnalysis", () => {
  test("canary: no string survives but the session id and our own vocabulary", async () => {
    const canaried = canarizeValues(await baseAnalysis()) as SessionAnalysis;
    const redacted = redactAnalysis(canaried);
    const hits = findCanaries(redacted);
    expect(hits.filter((h) => !verbatim.has(h.key))).toEqual([]);
    // sanity: the canary does reach the output
    expect(hits.length).toBeGreaterThan(0);
    // and the heavy hitters are gone
    const json = JSON.stringify(redacted);
    for (const leak of ["feat/x", "a.ts", "my-skill", "a title", "hello.ts", "hello function"]) {
      expect(json).not.toContain(leak);
    }
  });

  test("canary: no record key survives, and no entry is lost", async () => {
    const a = await baseAnalysis();
    const plant = (target: object, fields: object) => {
      const rec = target as Record<string, Record<string, unknown>>;
      for (const f of Object.keys(fields)) {
        const entries = Object.entries(rec[f] ?? {});
        const planted = entries.map(([k, v]) => [k + CANARY, v]);
        rec[f] = Object.fromEntries([...entries, ...planted]);
      }
    };
    plant(a, RECORD_FIELDS);
    for (const t of a.turns) plant(t, TURN_RECORD_FIELDS);
    const out = redactAnalysis(a);
    expect(findCanaries(out)).toEqual([]);
    expect(out.bashCommands).toEqual({});
    expect(out.commandHeads).toEqual({});
    expect(Object.keys(out.skills)).toEqual(["skill-1", "skill-2"]);
    for (const f of ["models", "tools", "toolErrors", "skillTurnCosts"] as const)
      expect(Object.values(out[f])).toEqual(Object.values(a[f]));
  });

  test("keeps numeric metrics, tool names, model ids, timestamps; blanks text", async () => {
    const a = await baseAnalysis();
    const r = redactAnalysis(a);
    expect(r.totals).toEqual(a.totals);
    expect(r.tools).toEqual(a.tools);
    expect(Object.keys(r.models)).toEqual(Object.keys(a.models));
    expect(r.startTime).toBe(a.startTime);
    expect(r.title).toBe(REDACTED);
    expect(r.projectPath).toBe(REDACTED);
    expect(r.gitBranches).toEqual([REDACTED]);
    expect(r.filesTouched).toHaveLength(2);
    expect(r.filesTouched.every((f) => f === REDACTED)).toBe(true);
    expect(r.skills).toEqual({ "skill-1": 2 });
    expect(r.turns.length).toBe(a.turns.length);
    for (const t of r.turns) {
      expect(t.prompt).toBe(REDACTED);
      for (const c of t.apiCalls) {
        for (const s of c.steps) {
          expect(s.summary).toBe(REDACTED);
          expect(s.detail).toBeUndefined();
          if (s.resultHint !== undefined) expect(s.resultHint).toBe(REDACTED);
        }
      }
    }
    const steps = r.turns.flatMap((t) => t.apiCalls.flatMap((c) => c.steps));
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.some((s) => s.tool === "Write")).toBe(true);
  });

  test("does not mutate its input", async () => {
    const a = await baseAnalysis();
    const before = JSON.stringify(a);
    redactAnalysis(a);
    expect(JSON.stringify(a)).toBe(before);
  });
});

describe("redactAggregate", () => {
  test("keeps numbers and dates, blanks other strings", () => {
    const out = redactAggregate({
      summary: { firstDay: "2026-07-01", cost: 3 },
      byProject: [{ project: "/home/me/secret", cost: 1 }],
      byModel: [{ model: "claude-opus-4-7", cost: 2 }],
    });
    expect(out.summary).toEqual({ firstDay: "2026-07-01", cost: 3 });
    expect(out.byProject[0]?.project).toBe(REDACTED);
    expect(out.byModel[0]?.model).toBe("claude-opus-4-7");
  });
});

test("a version survives only when the whole string is one", async () => {
  const a = analyzeSession(
    ["2.1.0", "2.1.0-beta.1", "2.1.0 CANARY", "2.1.0...CANARY"].map((version, i) => ({
      ...promptEvent(`v${i}`, "2026-01-01T00:00:00Z", "x"),
      version,
    })),
    pricing,
  );
  const versions = redactAnalysis(a).versions;
  expect(versions).toContain("2.1.0");
  expect(versions).toContain("2.1.0-beta.1");
  expect(JSON.stringify(versions)).not.toContain("CANARY");
});

describe("buildSessionJsonPayload", () => {
  const items: TranscriptItem[] = Array.from({ length: TRANSCRIPT_MAX_ITEMS + 5 }, (_, i) => ({
    index: i,
    turnIndex: 0,
    role: "user",
    kind: "prompt",
    label: "You",
    body: "x".repeat(TRANSCRIPT_MAX_BODY_CHARS + 50) + CANARY,
  }));

  test("always carries parseErrors; transcript capped and optional", async () => {
    const a = await baseAnalysis();
    const plain = buildSessionJsonPayload(a, { parseErrors: 3 });
    expect(plain.parseErrors).toBe(3);
    expect(plain.transcript).toBeUndefined();
    expect(buildSessionJsonPayload(a, {}).parseErrors).toBe(0);
    const withT = buildSessionJsonPayload(a, {
      includeTranscript: true,
      transcript: items,
    }) as { transcript: TranscriptItem[] };
    expect(withT.transcript).toHaveLength(TRANSCRIPT_MAX_ITEMS);
    expect(withT.transcript[0]?.body).toHaveLength(TRANSCRIPT_MAX_BODY_CHARS);
  });

  test("redact: payload carries no analysis or transcript text", async () => {
    const a = canarizeValues(await baseAnalysis()) as SessionAnalysis;
    const p = buildSessionJsonPayload(a, {
      redact: true,
      includeTranscript: true,
      transcript: items,
      parseErrors: 1,
    }) as { transcript: TranscriptItem[] };
    expect(findCanaries(p).filter((h) => !verbatim.has(h.key))).toEqual([]);
    expect(p.transcript.every((t) => t.body === REDACTED)).toBe(true);
  });

  test("redact does not touch the original analysis", async () => {
    const a = await baseAnalysis();
    buildSessionJsonPayload(a, { redact: true });
    expect(a.title).toBe("a title");
  });
});

describe("a redacted health report", () => {
  /** Findings of every kind that can quote a transcript, a file name or a parse error. */
  function sick() {
    const at = "2026-07-01T10:00:00.000Z";
    const events = [
      { ...promptEvent(`p-${CANARY}`, at, CANARY), sessionId: `one-${CANARY}` },
      { ...promptEvent(`p-${CANARY}`, at, CANARY), sessionId: `two-${CANARY}` },
      { ...promptEvent("q", at, CANARY), parentUuid: CANARY, leafUuid: CANARY },
      assistantEvent({
        uuid: "a",
        timestamp: at,
        content: [toolUseBlock(`t-${CANARY}`, CANARY, { x: CANARY })],
      }),
      { type: CANARY, message: { content: CANARY } },
    ];
    const file = (name: string) => `/home/${CANARY}/s/subagents/${name}.jsonl`;
    const errors = [
      { line: 3, raw: CANARY, error: `invalid JSON: ${CANARY}`, path: file(`agent-b${CANARY}`) },
      { line: 4, raw: CANARY, error: `invalid JSON: ${CANARY}`, path: file(`agent-a${CANARY}`) },
      { line: 5, raw: "", error: `schema mismatch ${CANARY}`, path: file(`agent-b${CANARY}`) },
      { line: 6, raw: "", error: `schema mismatch ${CANARY}`, path: `/home/${CANARY}.jsonl` },
    ];
    return { events: events as SessionEvent[], errors };
  }

  test("canary: no format carries a name from the files or the transcript", async () => {
    const parsed = sick();
    const input = {
      analysis: await baseAnalysis(),
      parsed,
      pricing,
      rank: null,
      costBasis: "api" as const,
      includeTranscript: true,
    };
    const full = sessionExporter({ ...input, redact: false });
    expect(full("json")).toContain(`subagents/agent-a${CANARY}.jsonl`);
    expect(full("md")).toContain(`one-${CANARY}`);
    const redacted = sessionExporter({ ...input, redact: true });
    for (const format of ["json", "md", "html"] as const)
      expect(redacted(format)).not.toContain(CANARY);
    // The count stays; a sentence that only lists hidden ids goes.
    expect(full("md")).toContain("They include");
    expect(redacted("md")).toContain("2 distinct session IDs");
    expect(redacted("md")).not.toContain("They include");
    const { health } = JSON.parse(redacted("json")) as { health: SessionHealthReport };
    expect(health.status).toBe("damaged");
    expect(health.findings[0]).toMatchObject({
      title: "Session contains unparseable records",
      evidence: "2 lines could not be represented as session events and were skipped.",
      lines: [
        { line: 3, file: "subagent-1" },
        { line: 4, file: "subagent-2" },
      ],
    });
    expect(health.findings[1]?.lines).toEqual([{ line: 5, file: "subagent-1" }, { line: 6 }]);
  });

  test("a field nobody wrote a rule for is redacted", async () => {
    const { events, errors } = sick();
    const report = inspectSessionHealth(events, errors);
    for (const f of report.findings) Object.assign(f, { later: CANARY, nested: [{ x: CANARY }] });
    Object.assign(report, { later: CANARY });
    const payload = buildSessionJsonPayload(await baseAnalysis(), { redact: true, health: report });
    expect(findCanaries(payload)).toEqual([]);
    expect(payload.health).toMatchObject({ later: REDACTED });
  });
});

describe("user-authored config names", () => {
  const MCP = "acme-payroll-db";
  const MCP_HALF = "acme-lookup-salary";
  const TOOL = "AcmeDeployTool";
  const ARN = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/acme-prof";
  const GATEWAY = "acme-gateway/claude-opus-4-7";
  const AGENT = "acme-secret-agent";
  const BOGUS = "bogus-trigger-acme-xyz";

  async function leaky(): Promise<SessionAnalysis> {
    const a = await baseAnalysis();
    const tool = `mcp__${MCP}__${MCP_HALF}`;
    const twin = `${tool}-2`;
    a.tools = { ...a.tools, [tool]: 3, [twin]: 4, [TOOL]: 5 };
    a.toolErrors = { ...a.toolErrors, [tool]: 1 };
    a.retriesByTool = { ...a.retriesByTool, [tool]: 1 };
    const t0 = a.turns[0];
    if (t0) {
      t0.toolCounts = { ...t0.toolCounts, [tool]: 2 };
      t0.apiCalls[0]?.steps.push({
        kind: "tool",
        tool,
        label: tool,
      } as unknown as TurnStepLike);
      t0.apiCalls[0]?.steps.push({
        kind: "tool",
        tool: TOOL,
        label: TOOL,
      } as unknown as TurnStepLike);
      t0.models = [ARN];
      if (t0.apiCalls[0]) t0.apiCalls[0].model = ARN;
    }
    const [usage] = Object.values(a.models);
    if (!usage) throw new Error("fixture has no model");
    a.models = { ...a.models, [ARN]: { ...usage, apiCalls: 7 }, [GATEWAY]: usage };
    for (const u of a.usageByHour) u.model = GATEWAY;
    a.pricingGaps = [{ model: ARN, quality: "unpriced", cost: 0, tokens: 9 }];
    a.subagents = ["Explore", AGENT];
    a.sidechainBursts = [
      { subagentType: AGENT, agentId: "a1", apiCalls: 1, cost: 1, tokens: a.totals.tokens },
      { subagentType: "Explore", agentId: "a2", apiCalls: 1, cost: 1, tokens: a.totals.tokens },
    ];
    a.compactions = [{ timestamp: "2026-07-01T10:00:00.000Z", uuid: "c1", trigger: BOGUS }];
    a.stopReasons = { end_turn: 1, [BOGUS]: 1 };
    a.permissionModes = { default: 1, [BOGUS]: 1 };
    a.versions = ["2.1.0", BOGUS];
    return a;
  }

  test("none survive in JSON, markdown or HTML; stable aliases; allowlisted enums kept", async () => {
    const a = await leaky();
    const r = redactAnalysis(a);
    // Numbered over all tools, so no two share a name.
    expect(r.tools["tool-1"]).toBe(5);
    expect(r.tools["mcp__mcp-server-1__tool-2"]).toBe(3);
    expect(r.tools["mcp__mcp-server-1__tool-3"]).toBe(4);
    expect(r.toolErrors["mcp__mcp-server-1__tool-2"]).toBe(1);
    expect(r.turns[0]?.toolCounts["mcp__mcp-server-1__tool-2"]).toBe(2);
    expect(Object.keys(r.models)).toEqual([
      ...Object.keys(a.models).slice(0, -2),
      "model-2",
      "model-1",
    ]);
    expect(r.models["model-2"]?.apiCalls).toBe(7);
    expect(r.turns[0]?.models).toEqual(["model-2"]);
    expect(r.usageByHour[0]?.model).toBe("model-1");
    expect(r.pricingGaps[0]?.model).toBe("model-2");
    expect(r.subagents).toEqual(["Explore", "agent-1"]);
    expect(r.sidechainBursts.map((b) => b.subagentType)).toEqual(["agent-1", "Explore"]);
    expect(r.compactions[0]?.trigger).toBe(REDACTED);
    expect(Object.keys(r.stopReasons).sort()).toEqual([REDACTED, "end_turn"].sort());
    expect(Object.keys(r.permissionModes).sort()).toEqual([REDACTED, "default"].sort());
    expect(r.versions).toEqual(["2.1.0", REDACTED]);
    const whatIf = sessionWhatIf(a, {
      ...pricing,
      [ARN]: pricing["claude-opus-4-7"] as never,
    });
    expect(whatIf.rows.map((w) => w.model)).toContain(ARN);
    const transcript = [TOOL, `mcp__${MCP}__${MCP_HALF}`].map(
      (label, index): TranscriptItem => ({
        index,
        turnIndex: 0,
        role: "assistant",
        kind: "tool_use",
        label,
        body: "acme",
      }),
    );
    const opts = { redact: true, whatIf, includeTranscript: true, transcript };
    for (const out of [
      JSON.stringify(buildSessionJsonPayload(a, opts)),
      buildSessionMarkdown(a, opts),
      buildSessionHtml(a, opts),
    ]) {
      expect(out).not.toMatch(/acme|123456789012/i);
      expect(out).not.toContain(BOGUS);
      for (const name of ["mcp__mcp-server-1__tool-2", "tool-1", "model-1", "model-2"])
        expect(out).toContain(name);
      expect(out).toContain("claude-opus-4-7");
    }
  });

  test("a name from the price list, or a field's name, is no reason to lose a number", async () => {
    const a = await baseAnalysis();
    const [usage] = Object.values(a.models);
    a.models = { "gpt-9": usage as never, commandHeads: usage as never };
    a.skills = { commandHeads: 3 };
    a.skillTurnCosts = { commandHeads: { turns: 2, cost: 1 } };
    const r = redactAnalysis(a, modelNames({ "gpt-9": pricing["claude-opus-4-7"] as never }));
    expect(r.models).toEqual({ "gpt-9": usage as never, "model-1": usage as never });
    expect(r.skillTurnCosts).toEqual({ "skill-1": { turns: 2, cost: 1 } });
  });

  test("built-in agent types and auto trigger survive", async () => {
    const a = await baseAnalysis();
    const r = redactAnalysis(a);
    expect(r.subagents).toEqual(["Explore"]);
    expect(r.compactions[0]?.trigger).toBe("auto");
  });
});

test("typed skill names are anonymized and re-read paths dropped", async () => {
  const out = redactAnalysis(await baseAnalysis());
  expect(out.slashCommands).toEqual({ "skill-1": 1, "skill-2": 2 });
  expect(out.rereadCounts).toEqual({});
});

test("published model ids are public; anything around or beside them is not", () => {
  const known = [
    ...Object.keys(bundledPricing),
    "<synthetic>",
    "claude-opus-4-7[1m]",
    "claude-opus-4-7@20260416",
    "claude-3-5-sonnet-v2@20241022",
    "claude-3-5-haiku-latest",
    "anthropic/claude-opus-4-7",
    "us.anthropic.claude-opus-4-7-20260416-v1:0",
    "global.anthropic.claude-haiku-4-5-20251001-v1:0",
    "claude-2.1",
    "claude-instant-1.2",
  ];
  expect(known.filter((id) => !isPublicModel(id))).toEqual([]);
  const chosen = [
    "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-7-v1:0",
    "acme/claude-opus-4-7",
    "acme.anthropic.claude-opus-4-7",
    "claude-opus-4-7-acme",
    "claude-opus-4-7[acme]",
    "claude-acme-4",
    "claude-opus-4-7\nacme",
    "my-deployment",
    "123456789012",
    "constructor",
  ];
  expect(chosen.filter((id) => isPublicModel(id, bundledPricing))).toEqual([]);
});
