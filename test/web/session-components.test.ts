import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { analyzeSession } from "../../src/core/analyze.ts";
import { OUTCOME_CAVEAT } from "../../src/core/session-insights.ts";
import { CACHE_WASTE_NOTE, CORRECTION_CAVEAT } from "../../src/core/stats-types.ts";
import { assistantEvent } from "../helpers/events.ts";

// The components belong to the browser typecheck graph (web/tsconfig.json), so
// they are loaded through a specifier the root one cannot follow. `window` is
// stubbed because the router reads it at import time and on render.
const WEB = "../../web/src";
const globals = globalThis as unknown as { window?: unknown };
const before = globals.window;
const location = { hash: "" };
beforeAll(() => {
  globals.window = {
    location,
    history: { state: null, pushState() {}, replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    scrollTo() {},
    setTimeout: () => 0,
  };
});
afterAll(() => {
  if (before === undefined) delete globals.window;
  else globals.window = before;
});

const burst = (over: object) => ({
  turnIndex: 0,
  calls: 2,
  cost: 1,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
  ...over,
});

describe("SidechainBursts", () => {
  test("only calls the types best-effort when they were guessed", async () => {
    const { SidechainBursts } = await import(`${WEB}/SessionCharts.tsx`);
    const html = (bursts: object[]) =>
      renderToStaticMarkup(createElement(SidechainBursts, { bursts, onGoToTurn() {} }));
    expect(html([burst({ agentId: "a1", subagentType: "Explore" })])).toContain("own metadata");
    expect(html([burst({ agentId: "a1", subagentType: "Explore" })])).not.toContain("best-effort");
    expect(html([burst({ subagentType: "Explore" })])).toContain("best-effort");
  });
});

describe("Analyze with Claude Code", () => {
  const run = (over: object) => ({ status: "idle", output: "", start() {}, stop() {}, ...over });
  const panel = async (over: object) => {
    const { SessionClaude } = await import(`${WEB}/SessionClaude.tsx`);
    return renderToStaticMarkup(createElement(SessionClaude, { run: run(over) }));
  };
  test("a running analysis can be stopped, a finished one copied", async () => {
    const running = await panel({ status: "running", output: "partial" });
    expect(running).toContain(">Stop<");
    expect(running).not.toContain("Copy result");
    const done = await panel({ status: "done", output: "# Findings", cost: 0.12 });
    expect(done).toContain("Copy result");
    expect(done).toContain("# Findings");
    expect(done).toContain("Analyze again");
  });
  test("other tabs show a running analysis only while it runs", async () => {
    const { ClaudeRunNotice } = await import(`${WEB}/SessionClaude.tsx`);
    const notice = (status: string) =>
      renderToStaticMarkup(createElement(ClaudeRunNotice, { run: run({ status }), onOpen() {} }));
    expect(notice("running")).toContain(">Stop<");
    expect(notice("done")).toBe("");
  });
});

describe("EvidenceLinks", () => {
  test("links the first sessions, the whole list and the section", async () => {
    const { EvidenceLinks } = await import(`${WEB}/EvidenceLinks.tsx`);
    const html = (targets: object[] | undefined) =>
      renderToStaticMarkup(createElement(EvidenceLinks, { targets }));
    const out = html([
      { kind: "section", section: "what-if" },
      {
        kind: "sessions",
        signal: "retries",
        tool: "Bash",
        sessions: 64,
        top: [{ ref: "s1~0123abcd", path: "/a", sessionId: "s1", title: "Fix CI", value: 65 }],
      },
    ]);
    expect(out).toContain('href="#/session/s1~0123abcd"');
    expect(out).toContain("65 retries");
    expect(out).toContain('href="#/sessions?by=retries&amp;tool=Bash"');
    expect(out).toContain("all 64 sessions by retried tool calls (Bash)");
    expect(out).toContain('href="#/insights?at=what-if"');
    expect(html(undefined)).toBe("");
    // No session qualifies any more (reindexed since): the list link stays.
    expect(html([{ kind: "sessions", signal: "cost", sessions: 0, top: [] }])).toContain(
      "0 sessions by cost",
    );
  });
});

describe("charts of very little data", () => {
  const svg = async (component: string, props: object) => {
    const charts = await import(`${WEB}/trend-charts.tsx`);
    return renderToStaticMarkup(createElement(charts[component], props));
  };
  test("a lone point is drawn in the middle, clear of the y labels", async () => {
    expect(await svg("LineMarks", { values: [3], max: 3, H: 100 })).toContain('cx="450"');
  });
  test("a lone day of models is a column with a width", async () => {
    const html = await svg("ModelMix", {
      rows: [{ day: "2026-07-01", model: "claude-opus-4-7", cost: 2 }],
    });
    expect(html).toContain("M 410.0,");
    expect(html).toContain("490.0,");
  });
  test("an axis never prints the same label twice", async () => {
    const ticks = async (max: number, format: (v: number) => string) =>
      [...(await svg("YAxis", { max, y: () => 0, format })).matchAll(/<text[^>]*>([^<]*)</g)].map(
        (m) => m[1],
      );
    expect(await ticks(1e-9, (v) => `${v.toFixed(1)}%`)).toEqual(["0.0%"]);
    expect(await ticks(1, (v) => String(Math.round(v)))).toEqual(["0", "1"]);
    expect(await ticks(10, String)).toEqual(["0", "10", "5"]);
  });
});

test("picking one of several same-named projects stays on the page that asked", async () => {
  const { AmbiguousProjectNotice } = await import(`${WEB}/AsyncNotice.tsx`);
  const { signalHref } = await import(`${WEB}/evidence-link.ts`);
  const html = (hrefOf?: (id: string) => string) =>
    renderToStaticMarkup(
      createElement(AmbiguousProjectNotice, {
        attempted: "-w-app",
        candidates: ["aaaaaaaa~-w-app"],
        projects: null,
        hrefOf,
      }),
    );
  expect(html()).toContain('href="#/project/aaaaaaaa~-w-app"');
  expect(html((projectId) => signalHref("retries", { projectId, tool: "Bash" }))).toContain(
    'href="#/sessions?by=retries&amp;project=aaaaaaaa%7E-w-app&amp;tool=Bash"',
  );
});

test("a response cannot carry characters that reverse the text beside it", async () => {
  const { api } = await import(`${WEB}/api.ts`);
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ title: "a\u202egpj.exe" }))) as unknown as typeof fetch;
  try {
    expect((await api.session("x")).title).toBe("agpj.exe");
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("a refresh of an unchanged session keeps its analysis and takes the new index figures", async () => {
  const { api } = await import(`${WEB}/api.ts`);
  const turns = [{ index: 0 }];
  const held = {
    turns,
    version: "v1",
    copies: [{ path: "/gone" }],
    parseCoverage: { lines: 9 },
    insights: { whatIf: "kept", rank: null, costBasis: "api" },
  };
  const urls: string[] = [];
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    if (url.includes("/transcript")) return new Response(null, { status: 204 });
    const insights = {
      rank: { cost: 2 },
      costBasis: "subscription",
      indexed: { cost: 2, apiCalls: 1, lines: 8 },
    };
    return new Response(JSON.stringify({ unchanged: true, projectId: "p", insights }));
  }) as unknown as typeof fetch;
  try {
    const next = await api.session("x", undefined, held);
    expect(next.turns).toBe(turns);
    expect(next.copies).toBeUndefined();
    expect(next.insights).toEqual({
      whatIf: "kept",
      rank: { cost: 2 },
      costBasis: "subscription",
      indexed: { cost: 2, apiCalls: 1, current: false },
    });
    const transcript = { items: [], version: "v1" };
    expect(await api.transcript("x", undefined, transcript)).toBe(transcript);
    expect(urls.every((url) => url.endsWith("?have=v1"))).toBe(true);
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("a call's cache reads and writes are told apart", async () => {
  const { callTokens } = await import(`${WEB}/format.ts`);
  const tokens = { inputTokens: 1, outputTokens: 2, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 };
  expect(callTokens({ ...tokens, cacheReadTokens: 0 })).toBe("3");
  expect(callTokens({ ...tokens, cacheReadTokens: 40, cacheWrite5mTokens: 5 })).toBe(
    "3 · 40 cache read · 5 cache written",
  );
});

describe("the numbers the session list ranks by", () => {
  const summary = async (cacheWaste: object, firstPromptTokens?: number) => {
    const { Summary } = await import(`${WEB}/views/Session.tsx`);
    const a = analyzeSession(
      [assistantEvent({ uuid: "a1", timestamp: "2026-07-01T10:00:00Z" })],
      {},
    );
    a.totals.cost.cacheWrite = 5;
    a.cacheWaste = { ...a.cacheWaste, ...cacheWaste };
    a.firstPromptTokens = firstPromptTokens;
    return renderToStaticMarkup(createElement(Summary, { a, onGoToTurn() {} }));
  };

  test("cache waste is the list's figure, with its caveat", async () => {
    const html = await summary({ rewriteCost: 1, unreadCost: 0.25, rewrites: 3 }, 48_200);
    expect(html).toContain("$1.25 (25% of cache writes) · 3 rewrites");
    expect(html).toContain(CACHE_WASTE_NOTE);
    expect(html).toContain("First-call tokens");
  });

  test("neither shows when there is nothing to say", async () => {
    const html = await summary({ rewriteCost: 0, unreadCost: 0.001 });
    expect(html).not.toContain("Cache waste");
    expect(html).not.toContain(CACHE_WASTE_NOTE);
    expect(html).not.toContain("First-call tokens");
  });
});

describe("the summary's caveats", () => {
  const summary = async (over: object) => {
    const { Summary } = await import(`${WEB}/views/Session.tsx`);
    const a = analyzeSession(
      [assistantEvent({ uuid: "a1", timestamp: "2026-07-01T10:00:00Z" })],
      {},
    );
    a.totals.turns = 10;
    a.totals.cost.total = 5;
    a.totals.cost.cacheWrite = 5;
    a.cacheWaste = { ...a.cacheWaste, rewriteCost: 1, rewrites: 3 };
    return renderToStaticMarkup(
      createElement(Summary, { a: { ...a, ...over }, onGoToTurn() {} }),
    ).replaceAll("&quot;", '"');
  };
  const times = (html: string, text: string) => html.split(text).length - 1;
  /** One summary box: from its heading to the next one. */
  const box = (html: string, title: string) =>
    html.split("<h2>").find((part) => part.startsWith(title)) ?? "";

  test("each stands once, in the box whose rows it explains", async () => {
    const html = await summary({ correctionTurns: 1 });
    for (const [title, row, note] of [
      ["Cost &amp; Tokens", "Cache waste", CACHE_WASTE_NOTE],
      ["Execution", "Corrections", CORRECTION_CAVEAT],
      ["Cost per outcome", "per turn", OUTCOME_CAVEAT],
    ] as const) {
      expect(times(html, note)).toBe(1);
      expect(box(html, title)).toContain(note);
      expect(box(html, title).toLowerCase()).toContain(row.toLowerCase());
    }
  });

  test("the one a finding already carries is not repeated", async () => {
    const html = await summary({ correctionTurns: 6 });
    expect(html).toContain("Many prompts corrected the previous turn");
    expect(times(html, CORRECTION_CAVEAT)).toBe(1);
    expect(box(html, "Execution")).not.toContain(CORRECTION_CAVEAT);
  });
});

test("commands in shared sentences are styled as code, never shown in backticks", async () => {
  const { CodeText } = await import(`${WEB}/CodeText.tsx`);
  const { ErrorNotice } = await import(`${WEB}/AsyncNotice.tsx`);
  const text = "Run `cc-analyzer index` or `x`; a lone ` stays.";
  expect(renderToStaticMarkup(createElement(CodeText, { text }))).toBe(
    "Run <code>cc-analyzer index</code> or <code>x</code>; a lone ` stays.",
  );
  expect(renderToStaticMarkup(createElement(ErrorNotice, { error: text, retry() {} }))).toContain(
    "<code>cc-analyzer index</code>",
  );
});

test("only a definite answer says that an open session is gone", async () => {
  const { goneFrom, GoneNotice } = await import(`${WEB}/AsyncNotice.tsx`);
  const { ApiError } = await import(`${WEB}/api-error.ts`);
  expect(goneFrom(null)).toBeUndefined();
  expect(goneFrom(new Error("unreachable"))).toBeUndefined();
  expect(goneFrom(new ApiError(500, "/x", {}))).toBeUndefined();
  expect(goneFrom(new ApiError(404, "/x", { error: "?" }))).toBe("index");
  expect(goneFrom(new ApiError(404, "/x", { fileMissing: true }))).toBe("disk");
  const html = (cause: unknown) =>
    renderToStaticMarkup(createElement(GoneNotice, { what: "session", cause }));
  expect(html(new ApiError(404, "/x", {}))).toContain("This session is no longer in the index.");
  expect(html(new Error("unreachable"))).toBe("");
});

describe("chart data tables", () => {
  const point = (over: object) => ({
    index: 0,
    prompt: "fix the parser",
    cost: 1,
    costInput: 0.1,
    costOutput: 0.2,
    costCacheWrite: 0.3,
    costCacheRead: 0.4,
    costSidechain: 0.75,
    ioTokens: 10,
    cacheTokens: 20,
    apiCalls: 3,
    mainApiCalls: 1,
    cacheRewrites: 0,
    kindCounts: { read: 2 },
    toolErrors: 5,
    interrupted: true,
    correction: false,
    retries: 0,
    testFailures: 0,
    redundantReads: 0,
    ...over,
  });
  const headings = (columns: { heading: string }[]) => columns.map((c) => c.heading);

  test("a turn row holds the cost split, the subagent share and the flags", async () => {
    const { TURN_COLUMNS } = await import(`${WEB}/SessionCharts.tsx`);
    expect(headings(TURN_COLUMNS)).toEqual(
      expect.arrayContaining(["Cost: cache write", "Of which subagents", "Flags", "Cost shape"]),
    );
    const cells = TURN_COLUMNS.map((c: { cell: (t: object) => unknown }) => c.cell(point({})));
    expect(cells).toContain("$0.75");
    expect(cells).toContain("interrupted, 5 tool errors");
  });

  test("a marker is noted on the call after it, or on the last one", async () => {
    const { notesByCall } = await import(`${WEB}/SessionCharts.tsx`);
    const notes = notesByCall(
      [
        { pos: 1, text: "idle 1h" },
        { pos: 1, text: "compaction" },
        { pos: 3, text: "idle 2h" },
      ],
      3,
    );
    expect(notes.get(1)).toBe("idle 1h before this call; compaction before this call");
    expect(notes.get(2)).toBe("idle 2h after this call");
  });
});

describe("page errors", () => {
  test("an error in place of a page is its heading; one inside a page is not", async () => {
    const { ErrorNotice } = await import(`${WEB}/AsyncNotice.tsx`);
    const html = (page: boolean) =>
      renderToStaticMarkup(
        createElement(ErrorNotice, { error: "x", retry() {}, label: "Couldn’t load.", page }),
      );
    expect(html(true)).toContain("<h1>Couldn’t load.</h1>");
    expect(html(false)).not.toContain("<h1>");
  });
});

test("the section tabs are one tab stop, on the selected tab", async () => {
  const { ViewTabs } = await import(`${WEB}/ViewTabs.tsx`);
  const html = renderToStaticMarkup(
    createElement(ViewTabs, {
      id: "s",
      label: "Sections",
      items: ["a", "b"],
      value: "b",
      onChange() {},
    }),
  );
  expect(html.match(/tabindex="0"/gi)).toHaveLength(1);
});
