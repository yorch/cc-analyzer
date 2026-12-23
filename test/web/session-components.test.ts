import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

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
