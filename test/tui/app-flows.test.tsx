import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Spawner } from "../../src/core/claude-handoff.ts";
import { openDb } from "../../src/core/db.ts";
import { reindex } from "../../src/core/indexer.ts";
import { App } from "../../src/tui/App.tsx";
import { cells } from "../../src/tui/text.ts";
import { tempClaudeDir } from "../helpers/claude-dir.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";
import { insertSession } from "../helpers/sessions.ts";
import { renderTerminal } from "../helpers/terminal.ts";
import { waitFor, waitForFrame, waitForFrameGone, writeUntil } from "../helpers/tui.ts";

// These drive the whole App on a terminal of a real size. The screen-level suites
// render SessionDetailScreen on its own, which is how two App-only bugs (a blank
// screen after closing a session, session keys frozen at the first render) got
// past them.

const ESC = "\u001b";
const DOWN = "\u001b[B";
const RIGHT = "\u001b[C";
const TURNS = 20;

let claude: ReturnType<typeof tempClaudeDir>;
let db: Database;

/** A session of `turns` turns, each one prompt, one Read and a closing text. */
function sessionLines(
  id: string,
  title: string,
  cwd: string,
  turns: number,
  start = Date.UTC(2026, 6, 1, 10),
): string {
  const at = (min: number, sec: number) => new Date(start + (min * 60 + sec) * 1000).toISOString();
  const base = { cwd, sessionId: id, version: "2.1.0", isSidechain: false };
  const usage = {
    input_tokens: 1000,
    output_tokens: 200,
    cache_read_input_tokens: 4000,
    cache_creation_input_tokens: 500,
  };
  const lines: unknown[] = [{ type: "ai-title", sessionId: id, aiTitle: title }];
  for (let t = 0; t < turns; t++) {
    const uid = `${id}-${t}`;
    const assistant = (n: number, content: unknown[]) => ({
      ...base,
      type: "assistant",
      uuid: `${uid}-a${n}`,
      requestId: `${uid}-r${n}`,
      timestamp: at(t, n * 2),
      message: { id: `${uid}-m${n}`, role: "assistant", model: "claude-opus-4-7", content, usage },
    });
    lines.push(
      {
        ...base,
        type: "user",
        uuid: `${uid}-u`,
        timestamp: at(t, 0),
        message: { role: "user", content: `prompt number ${t + 1} of ${title}` },
      },
      assistant(1, [
        {
          type: "tool_use",
          id: `${uid}-t`,
          name: "Read",
          input: { file_path: `${cwd}/file-${t + 1}.ts` },
        },
      ]),
      {
        ...base,
        type: "user",
        uuid: `${uid}-ur`,
        timestamp: at(t, 3),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `${uid}-t`, content: "ok" }],
        },
      },
      assistant(2, [{ type: "text", text: `answer ${t + 1} ${"long words ".repeat(60)}` }]),
    );
  }
  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}

beforeAll(async () => {
  claude = tempClaudeDir("cc-analyzer-app-flows");
  const write = (project: string, file: string, text: string) => {
    const path = join(claude.dir, "projects", project, file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };
  const projects = ["storefront", "billing", "search"].map((name) => ({
    id: `-home-dev-company-platform-${name}`,
    cwd: `/home/dev/company/platform/${name}`,
  }));
  for (const p of projects)
    for (let i = 0; i < 12; i++) {
      const id = `${p.id.slice(-6)}-${i}`;
      write(p.id, `${id}.jsonl`, sessionLines(id, `job ${i}`, p.cwd, i === 0 ? TURNS : 1));
    }
  // The odd ones: broken lines, no content, a deleted parent, wide characters.
  // Old enough that the list, which shows the last event, prints a date and not "3h ago".
  const odd = { id: "-home-dev-odd", cwd: "/home/dev/odd", start: Date.UTC(2025, 10, 15, 12) };
  write(
    odd.id,
    "damaged.jsonl",
    `${sessionLines("damaged", "damaged one", odd.cwd, 1, odd.start)}not json\n{"a\n`,
  );
  write(odd.id, "blank.jsonl", "");
  write(
    odd.id,
    "wide.jsonl",
    sessionLines("wide", "日本語のとても長いタイトル".repeat(6), odd.cwd, 1, odd.start),
  );
  const orphan = sessionLines("orphan", "x", odd.cwd, 1, odd.start)
    .split("\n")
    .filter((l) => l.includes('"assistant"'))
    .map((l) => l.replace('"isSidechain":false', '"isSidechain":true,"agentId":"a1"'))
    .join("\n");
  write(odd.id, "orphan/subagents/agent-a1.jsonl", `${orphan}\n`);
  // A continuation file: its own transcript, under its parent's session id.
  const cont = { id: "-home-dev-cont", cwd: "/home/dev/cont", start: Date.UTC(2025, 9, 15, 12) };
  write(cont.id, "cont-a.jsonl", sessionLines("cont-a", "original part", cont.cwd, 2, cont.start));
  write(
    cont.id,
    "cont-b.jsonl",
    sessionLines("cont-b", "continued part", cont.cwd, 3, cont.start).replaceAll(
      '"sessionId":"cont-b"',
      '"sessionId":"cont-a"',
    ),
  );
  db = openDb(":memory:");
  await reindex(db, { pricing });
});

afterAll(() => {
  db.close();
  claude.cleanup();
});

type Term = ReturnType<typeof renderTerminal>;

const start = (columns = 80, rows = 24): Term =>
  renderTerminal(<App db={db} pricing={pricing} />, columns, rows);

/** Let a just-painted screen attach its key handlers; Ink drops earlier input. */
const settle = () => new Promise((r) => setTimeout(r, 10));

/** Jump to a view through the nav rail, from a list with an empty filter. */
async function goTo(t: Term, key: string, shows: string): Promise<void> {
  await writeUntil(t.stdin, ESC, t.lastFrame, "switch view", { retryEvery: 300 });
  t.stdin.write(key);
  await waitForFrame(t.lastFrame, shows);
}

/** Open a session by id through the search box, from anywhere. */
async function openById(t: Term, id: string): Promise<void> {
  await writeUntil(t.stdin, "/", t.lastFrame, "Open or find a session", { retryEvery: 300 });
  t.stdin.write(id);
  await waitForFrame(t.lastFrame, `❯ ${id}`);
  t.stdin.write("\r");
  await waitForFrame(t.lastFrame, "charts  transcript");
  await settle();
}

/** Nothing wider or taller than the terminal ever reaches it. */
function expectFits(t: Term, columns: number, rows: number): void {
  const lines = t.lastFrame().split("\n");
  expect(lines.length).toBeLessThanOrEqual(rows);
  for (const line of lines) expect(cells(Bun.stripANSI(line))).toBeLessThanOrEqual(columns);
}

const selectedRow = (t: Term): string =>
  t
    .lastFrame()
    .split("\n")
    .find((l) => l.includes("❯")) ?? "";

describe("App: opening and closing a session", () => {
  for (const [columns, rows] of [
    [60, 20],
    [80, 24],
    [120, 40],
  ] as const) {
    test(`esc returns to the list, and it can be reopened (${columns}x${rows})`, async () => {
      const t = start(columns, rows);
      await writeUntil(t.stdin, "\r", t.lastFrame, "projects ▸");
      for (let round = 0; round < 2; round++) {
        await writeUntil(t.stdin, "\r", t.lastFrame, "charts  transcript");
        await waitForFrame(t.lastFrame, "turns ·");
        expectFits(t, columns, rows);
        t.stdin.write(ESC);
        await waitForFrame(t.lastFrame, "type to filter");
        expect(t.lastFrame()).toContain("projects ▸");
        expect(selectedRow(t)).not.toBe("");
        expectFits(t, columns, rows);
      }
      t.unmount();
    });
  }

  test("the list keeps its cursor, sort and filter", async () => {
    const t = start();
    await goTo(t, "3", "sessions");
    await writeUntil(t.stdin, "job", t.lastFrame, "/ job");
    t.stdin.write("\t"); // recent -> cost
    await waitForFrame(t.lastFrame, "cost ↓");
    t.stdin.write(DOWN);
    t.stdin.write(DOWN);
    const row = () =>
      t
        .lastFrame()
        .split("\n")
        .findIndex((l) => l.includes("❯"));
    await waitFor(() => row() === 7); // under padding, title, margin, filter, margin and two rows
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "charts  transcript");
    t.stdin.write(ESC);
    await waitForFrame(t.lastFrame, "/ job");
    expect(t.lastFrame()).toContain("cost ↓");
    expect(row()).toBe(7);
    t.unmount();
  });

  test("the help and search overlays do not reset the view under them", async () => {
    const t = start();
    await goTo(t, "6", "subagents");
    t.stdin.write("4");
    await waitForFrame(t.lastFrame, "parse cover");
    t.stdin.write("?");
    await waitForFrame(t.lastFrame, "Keybindings");
    t.stdin.write("x");
    await waitForFrame(t.lastFrame, "parse cover");
    t.stdin.write("/");
    await waitForFrame(t.lastFrame, "Open or find a session");
    t.stdin.write(ESC);
    await waitForFrame(t.lastFrame, "parse cover");
    t.unmount();
  });

  test("backing out of a drilled project returns to its row", async () => {
    const t = start();
    await waitForFrame(t.lastFrame, "platform/");
    const first = selectedRow(t);
    await writeUntil(t.stdin, DOWN, t.lastFrame, () => selectedRow(t) !== first);
    const before = selectedRow(t);
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "projects ▸");
    t.stdin.write(ESC);
    await waitForFrameGone(t.lastFrame, "projects ▸");
    expect(selectedRow(t)).toBe(before);
    t.unmount();
  });

  test("insights: esc is labeled for where it goes, and keeps the drill level", async () => {
    const t = start(80, 30);
    await goTo(t, "4", "wasted (est.)");
    await waitForFrame(t.lastFrame, "esc menu");
    await settle();
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "esc back");
    await settle();
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "charts  transcript");
    t.stdin.write(ESC);
    await waitForFrame(t.lastFrame, "wasted (est.)");
    expect(t.lastFrame()).toContain("esc back"); // still inside the project
    t.stdin.write(ESC);
    await waitForFrame(t.lastFrame, "esc menu");
    t.unmount();
  });
});

describe("App: opening the session on the row", () => {
  test("insights opens a continuation, not the session whose id it repeats", async () => {
    const t = start(80, 30);
    await goTo(t, "4", "wasted (est.)");
    await waitForFrame(t.lastFrame, "esc menu");
    await writeUntil(t.stdin, "cont", t.lastFrame, "/ cont");
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "original part");
    await settle();
    await writeUntil(t.stdin, "continued", t.lastFrame, "/ continued");
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "charts  transcript");
    expect(t.lastFrame().split("\n")[1]).toContain("continued part");
    expect(t.lastFrame()).toContain("3 turns ·");
    t.unmount();
  });
});

describe("App: keys that arrive in one burst all count", () => {
  const TEN = DOWN.repeat(10);

  test("in the turns list, its steps, the transcript and a scrolled tab", async () => {
    const t = start();
    await openById(t, "efront-0");
    await waitForFrame(t.lastFrame, "❯ #1");
    t.stdin.write(TEN);
    await waitForFrame(t.lastFrame, "❯ #11");
    t.stdin.write("\u001b[A".repeat(3));
    await waitForFrame(t.lastFrame, "❯ #8");
    // Down, then read that turn: the transcript opens at the turn just reached.
    t.stdin.write(`${DOWN}${DOWN}`);
    t.stdin.write("t");
    await waitForFrame(t.lastFrame, "── turn #10");
    await settle();
    // Four items a turn, so turn 10 starts at item 37.
    expect(t.lastFrame()).toContain("item 37 / 80");
    t.stdin.write(TEN);
    await waitForFrame(t.lastFrame, "item 47 / 80");
    t.stdin.write("s");
    await waitForFrame(t.lastFrame, "1–");
    await settle();
    t.stdin.write(TEN);
    await waitForFrame(t.lastFrame, "11–");
    t.unmount();
  });

  test("in a filterable list, including the enter that follows", async () => {
    const t = start(80, 40);
    await goTo(t, "3", "sessions");
    await writeUntil(t.stdin, "/dev/company/platform/billing", t.lastFrame, "12/42");
    const rowOf = () =>
      t
        .lastFrame()
        .split("\n")
        .findIndex((l) => l.includes("❯"));
    const first = rowOf();
    t.stdin.write(TEN);
    await waitFor(() => rowOf() === first + 10);
    const title = (l: string) => /job \d+/.exec(l)?.[0];
    const lines = t.lastFrame().split("\n");
    const below = title(lines[first + 11] ?? "");
    expect(below).toBeDefined();
    t.stdin.write(`${DOWN}\r`);
    await waitForFrame(t.lastFrame, "charts  transcript");
    expect(title(t.lastFrame().split("\n")[1] ?? "")).toBe(below);
    t.unmount();
  });

  test("in the nav rail and the help", async () => {
    const t = start();
    await writeUntil(t.stdin, ESC, t.lastFrame, "switch view", { retryEvery: 300 });
    t.stdin.write(DOWN.repeat(4));
    await waitFor(() => /trends\s*$/.test(t.lastFrame().split("\n")[1] ?? ""));
    t.stdin.write("?");
    await waitForFrame(t.lastFrame, "scroll (1-");
    await settle();
    t.stdin.write(TEN);
    await waitForFrame(t.lastFrame, "scroll (11-");
    t.unmount();
  });
});

describe("App: session keys act on what is on screen", () => {
  test("esc leaves every tab for the turns list", async () => {
    // Stubbed: the claude tab names its run key only where Claude Code is installed.
    const seams = { resolve: () => "/bin/claude" };
    const t = renderTerminal(<App db={db} pricing={pricing} claudeSeams={seams} />, 80, 24);
    await openById(t, "efront-0");
    for (const [key, shows] of [
      ["c", "context window"],
      ["t", "── turn"],
      ["s", "session  "],
      ["e", "press w to write"],
      ["a", "press r to run"],
    ] as const) {
      t.stdin.write(key);
      await waitForFrame(t.lastFrame, shows);
      t.stdin.write(ESC);
      await waitForFrame(t.lastFrame, `turns · ${TURNS}`);
    }
    t.unmount();
  });

  test("t opens the selected turn, and the turn is still selected afterwards", async () => {
    const t = start();
    await openById(t, "efront-0");
    for (const n of [2, 3, 4]) {
      t.stdin.write(DOWN);
      await waitForFrame(t.lastFrame, `❯ #${n}`);
    }
    t.stdin.write("t");
    await waitForFrame(t.lastFrame, "── turn #4");
    expect(t.lastFrame()).not.toContain("── turn #3");
    t.stdin.write(ESC);
    await waitForFrame(t.lastFrame, "❯ #4");
    t.unmount();
  });

  test("t on the export tab toggles the transcript instead of leaving", async () => {
    const t = start();
    await openById(t, "efront-0");
    t.stdin.write("e");
    await waitForFrame(t.lastFrame, "transcript omitted");
    t.stdin.write("t");
    await waitForFrame(t.lastFrame, "transcript included");
    t.unmount();
  });

  test("rail keys do nothing under a session opened while the rail had focus", async () => {
    const t = start();
    await writeUntil(t.stdin, ESC, t.lastFrame, "switch view", { retryEvery: 300 });
    await openById(t, "efront-0");
    t.stdin.write("2"); // the charts tab, not the projects view
    await waitForFrame(t.lastFrame, "context window");
    t.stdin.write(ESC);
    await waitForFrame(t.lastFrame, `turns · ${TURNS}`);
    t.stdin.write(ESC);
    await waitForFrame(t.lastFrame, "switch view");
    expect(t.lastFrame().split("\n")[1]).toContain("portfolio");
    t.unmount();
  });
});

describe("App: 80x24 and smaller", () => {
  test("the turns tab shows one pane at a time", async () => {
    const t = start();
    await openById(t, "efront-0");
    await waitForFrame(t.lastFrame, "❯ #1");
    const list = t.lastFrame();
    for (let n = 1; n <= 10; n++) expect(list).toContain(`#${n} `);
    expect(list).not.toContain("of session");
    t.stdin.write(RIGHT);
    await waitForFrame(t.lastFrame, "turn #1 ·");
    expect(t.lastFrame()).toContain("Read");
    expect(t.lastFrame()).not.toContain("turns · 20");
    t.stdin.write("\t");
    await waitForFrame(t.lastFrame, "turns · 20");
    t.unmount();
  });

  test("project names use the full width and keep the part that differs", async () => {
    const t = start(60, 24);
    await waitForFrame(t.lastFrame, "platform/storefront");
    expect(t.lastFrame()).toContain("platform/billing");
    expect(t.lastFrame()).toContain("platform/search");
    t.unmount();
  });

  test("the summary scrolls to its last line, with no row printed over another", async () => {
    const t = start();
    await openById(t, "efront-0");
    t.stdin.write("s");
    await waitForFrame(t.lastFrame, "↑↓ scroll");
    await waitForFrame(t.lastFrame, "1–");
    await settle();
    const top = t.lastFrame().split("\n");
    const labels = ["session", "project", "cost", "  input", "  output", "  cache write"];
    const from = top.findIndex((l) => l.trim().startsWith("session  "));
    labels.forEach((label, i) => {
      expect(top[from + i]?.slice(1)).toMatch(new RegExp(`^${label}  +\\S`));
    });
    t.stdin.write("G");
    await waitForFrame(t.lastFrame, "not a bill.");
    expectFits(t, 80, 24);
    t.unmount();
  });

  test("the selected row stays visible when the terminal shrinks", async () => {
    const t = start(120, 40);
    await goTo(t, "3", "sessions");
    await waitForFrame(t.lastFrame, "job");
    const rowOf = () =>
      t
        .lastFrame()
        .split("\n")
        .findIndex((l) => l.includes("❯"));
    await settle();
    const first = rowOf();
    for (let i = 1; i <= 25; i++) {
      t.stdin.write(DOWN);
      await waitFor(() => rowOf() === first + i);
    }
    const chosen = selectedRow(t).slice(0, 40);
    t.resize(120, 16);
    await waitFor(() => t.lastFrame().split("\n").length <= 16);
    await settle();
    expect(selectedRow(t).slice(0, 40)).toBe(chosen);
    expectFits(t, 120, 16);
    t.resize(60, 20);
    await waitFor(() =>
      t
        .lastFrame()
        .split("\n")
        .every((l) => cells(Bun.stripANSI(l)) <= 60),
    );
    expect(selectedRow(t)).not.toBe("");
    t.unmount();
  });

  test("the transcript cursor stays visible past turn dividers and open bodies", async () => {
    const t = start(80, 20);
    await openById(t, "efront-0");
    t.stdin.write("t");
    await waitForFrame(t.lastFrame, "── turn #1");
    await settle();
    t.stdin.write("G");
    await waitForFrame(t.lastFrame, "item 80 / 80");
    expect(t.lastFrame()).toContain("answer 20");
    // The last answer wraps to more lines than the pane has; they are all reachable.
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "▾ Assistant");
    expect(t.lastFrame()).toContain("answer 20");
    for (let i = 0; i < 12; i++) {
      t.stdin.write(DOWN);
      await new Promise((r) => setTimeout(r, 5));
    }
    await waitForFrameGone(t.lastFrame, "▾ Assistant");
    expect(t.lastFrame()).toContain("item 80 / 80");
    expect(t.lastFrame()).toContain("long words");
    t.unmount();
  });

  test("wide characters and old dates keep every list row on one line", async () => {
    for (const columns of [60, 80, 110]) {
      const t = start(columns, 24);
      await goTo(t, "3", "sessions");
      await writeUntil(t.stdin, "odd", t.lastFrame, "/ odd");
      await waitForFrame(t.lastFrame, "日本語");
      expectFits(t, columns, 24);
      const lines = t.lastFrame().split("\n");
      const rows = lines.flatMap((l, i) => (/\$\d.* 2025-11-15 \S/.test(l) ? [i] : []));
      const top = rows[0] ?? 0;
      expect(rows).toEqual([top, top + 1, top + 2]);
      expect(lines.slice(top, top + 3).join("\n")).toContain("日本語");
      t.unmount();
    }
  });
});

describe("App: 62x15", () => {
  test("the heatmap and the calendar scroll to every weekday and the legend", async () => {
    const t = start(62, 15);
    await goTo(t, "5", "burn ·");
    for (const [key, shows] of [
      ["2", "heatmap ·"],
      ["3", "calendar ·"],
    ] as const) {
      await writeUntil(t.stdin, key, t.lastFrame, shows);
      await waitForFrame(t.lastFrame, "1–6 / 11");
      await settle();
      const top = t.lastFrame();
      for (const day of ["Mon", "Tue", "Wed", "Thu"])
        expect(top).toMatch(new RegExp(`^ ${day}\\b`, "m"));
      expectFits(t, 62, 15);
      t.stdin.write("G");
      await waitForFrame(t.lastFrame, "6–11 / 11");
      for (const seen of [" Fri", " Sat", " Sun", "busiest", "cc-analyzer v", "? help"])
        expect(t.lastFrame()).toContain(seen);
      expectFits(t, 62, 15);
    }
    t.unmount();
  });

  test("what w did shows on the first screen of the export tab", async () => {
    const before = process.cwd();
    const out = mkdtempSync(join(tmpdir(), "cc-analyzer-export-flow-"));
    process.chdir(out);
    try {
      const t = start(62, 15);
      await openById(t, "efront-0");
      t.stdin.write("e");
      await waitForFrame(t.lastFrame, "press w to write");
      await settle();
      t.stdin.write("w");
      await waitForFrame(t.lastFrame, "Wrote");
      expectFits(t, 62, 15);
      // Also from the bottom of the tab, where the reader checked what it keeps.
      t.stdin.write("G");
      await waitForFrame(t.lastFrame, "byte-identical");
      await settle();
      t.stdin.write("w");
      await waitForFrame(t.lastFrame, "already exists");
      expectFits(t, 62, 15);
      t.unmount();
    } finally {
      process.chdir(before);
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("the portfolio list keeps its rows, and says where the totals went", async () => {
    const t = start(62, 15);
    await waitForFrame(t.lastFrame, "totals need a taller terminal");
    const listed = t.lastFrame().match(/\$\d+\.\d\d /g) ?? [];
    expect(listed.length).toBeGreaterThanOrEqual(5);
    // No total without the notes that belong to it.
    expect(t.lastFrame()).not.toContain(" total ·");
    expectFits(t, 62, 15);
    t.resize(80, 24);
    await waitForFrame(t.lastFrame, " total ·");
    expect(t.lastFrame()).toContain("Indexed costs count each real API call once");
    t.unmount();
  });

  test("the export tab scrolls instead of printing rows over each other", async () => {
    const t = start(62, 15);
    await openById(t, "efront-0");
    t.stdin.write("e");
    await waitForFrame(t.lastFrame, "↑↓ scroll");
    // The action is on the first screen, in the pane and in the key bar.
    expect(t.lastFrame()).toContain("Export session · press w to write");
    expect(t.lastFrame()).toContain("w write · f format");
    await settle();
    t.stdin.write("G");
    await waitForFrame(t.lastFrame, "byte-identical");
    expectFits(t, 62, 15);
    t.unmount();
  });
});

describe("App: sessions with nothing usual to show", () => {
  test("a damaged session says lines were skipped", async () => {
    const t = start();
    await openById(t, "damaged");
    await waitForFrame(t.lastFrame, "2 unreadable lines skipped");
    expect(t.lastFrame()).toContain("1 turn ·");
    expectFits(t, 80, 24);
    t.unmount();
  });

  test("an empty session says so on the turns and transcript tabs", async () => {
    const t = start();
    await openById(t, "blank");
    await waitForFrame(t.lastFrame, "holds no prompts");
    t.stdin.write("t");
    await waitForFrame(t.lastFrame, "transcript is empty");
    t.stdin.write(ESC);
    await waitForFrame(t.lastFrame, "holds no prompts");
    t.stdin.write(ESC);
    await waitForFrame(t.lastFrame, "type to filter");
    t.unmount();
  });

  test("an orphan explains its cost, and its transcript claims no turn", async () => {
    const t = start();
    await goTo(t, "3", "sessions");
    await writeUntil(t.stdin, "orphan", t.lastFrame, "1/42");
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "no longer exists");
    await settle();
    expect(t.lastFrame()).toContain("2 calls");
    t.stdin.write("t");
    await waitForFrame(t.lastFrame, "not part of any turn");
    expect(t.lastFrame()).not.toContain("turn #1");
    t.unmount();
  });

  test("? is an ordinary character in the search box", async () => {
    const t = start();
    await writeUntil(t.stdin, "/", t.lastFrame, "Open or find a session", { retryEvery: 300 });
    t.stdin.write("a");
    await waitForFrame(t.lastFrame, "❯ a█");
    t.stdin.write("?");
    await waitForFrame(t.lastFrame, "❯ a?█");
    expect(t.lastFrame()).not.toContain("Keybindings");
    t.unmount();
  });

  test("an empty index names the scanned directory and q quits", async () => {
    const empty = openDb(":memory:");
    const t = renderTerminal(<App db={empty} pricing={pricing} />, 200, 24);
    await waitForFrame(t.lastFrame, "The index is empty");
    expect(t.lastFrame()).toContain(claude.dir);
    expect(t.lastFrame()).toContain("CLAUDE_CONFIG_DIR");
    await new Promise((r) => setTimeout(r, 0)); // let the key handler attach
    t.stdin.write("q");
    await t.waitUntilExit();
    empty.close();
  });
});

describe("App: the findings at small sizes", () => {
  let leaky: Database;
  let mcpConfig: string;
  const PROJECT = "/home/dev/company/platform/one-long-project-name-that-ends-in-storefront";

  beforeAll(() => {
    // A server nobody used: a finding that only a section of the web app shows.
    mcpConfig = join(claude.dir, ".claude.json");
    writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { idle: { command: "idle" } } }));
    leaky = openDb(":memory:");
    for (let i = 0; i < 30; i++)
      insertSession(leaky, {
        path: `/r/projects/p/s${i}.jsonl`,
        session_id: `s${i}`,
        project_id: "p",
        project_path: PROJECT,
        project_alias: "Shopfront",
        title: `session ${i}`,
        cost_total: 20,
        cost_cache_write: 15,
        cost_cache_read: 0.1,
        cache_waste: 14,
        cache_write_5m: 2_000_000,
        cache_read: 200_000,
        turns: 10,
        correction_turns: 3,
        retries: 3,
        retries_json: JSON.stringify({ Bash: 3 }),
        tools_json: JSON.stringify({ Bash: 30 }),
      });
  });
  afterAll(() => {
    leaky.close();
    rmSync(mcpConfig);
  });

  const open = (columns: number, rows: number): Term =>
    renderTerminal(<App db={leaky} pricing={pricing} />, columns, rows);
  /** The frame as one line of text, so a wrapped sentence can be looked for. */
  const flat = (t: Term) => Bun.stripANSI(t.lastFrame()).replace(/\s+/g, " ");
  const chrome = (t: Term, columns: number, rows: number) => {
    expectFits(t, columns, rows);
    expect(t.lastFrame()).toContain("◆ cc-analyzer");
    expect(t.lastFrame()).toContain("? help");
  };

  for (const [columns, rows] of [
    [80, 24],
    [62, 15],
  ] as const) {
    test(`every line of a finding can be read (${columns}x${rows})`, async () => {
      const t = open(columns, rows);
      await goTo(t, "4", "→ findings");
      await waitForFrame(t.lastFrame, "waste ↓");
      chrome(t, columns, rows);
      await writeUntil(t.stdin, RIGHT, t.lastFrame, (f) => !f.includes("→ findings"));
      await settle();
      chrome(t, columns, rows);
      await writeUntil(t.stdin, "cache writes was", t.lastFrame, "/ cache writes was");
      t.stdin.write("\r");
      await waitForFrame(t.lastFrame, "session");
      await waitForFrame(t.lastFrame, "behind this");
      await settle();
      let seen = flat(t);
      for (let i = 0; i < 40; i++) {
        chrome(t, columns, rows);
        t.stdin.write(DOWN);
        await settle();
        seen += ` ${flat(t)}`;
      }
      // Evidence, project and action, first to last word.
      for (const part of [
        "went to",
        "Project: Shopfront",
        "Next:",
        "rewrite its cache.",
        "Read:write",
      ])
        expect(seen).toContain(part);

      t.stdin.write("\r");
      await waitForFrame(t.lastFrame, "Sessions with the most cache waste");
      chrome(t, columns, rows);
      expect(t.lastFrame()).toMatch(/❯\s+\$14\.00 session/);
      await settle();
      t.stdin.write(ESC);
      await waitForFrame(t.lastFrame, "behind this");
      await settle();
      t.stdin.write(ESC);
      await waitForFrame(t.lastFrame, "/ cache writes was");
      t.unmount();
    });
  }

  test("a finding without a session list says where to look", async () => {
    const t = open(62, 15);
    await goTo(t, "4", "→ findings");
    await waitForFrame(t.lastFrame, "waste ↓");
    await writeUntil(t.stdin, RIGHT, t.lastFrame, (f) => !f.includes("→ findings"));
    await writeUntil(t.stdin, "setup audit", t.lastFrame, "/ setup audit");
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "↑↓ scroll");
    await settle();
    t.stdin.write("G");
    await waitFor(() => flat(t).includes('See "Setup audit" in cc-analyzer serve'));
    t.unmount();
  });

  test("↵ is offered only for a finding it opens", async () => {
    const t = open(130, 40);
    await goTo(t, "4", "→ findings");
    await waitForFrame(t.lastFrame, "waste ↓");
    await writeUntil(t.stdin, RIGHT, t.lastFrame, (f) => !f.includes("→ findings"));
    await waitForFrame(t.lastFrame, "↵ open");
    await writeUntil(t.stdin, "setup audit", t.lastFrame, "/ setup audit");
    await waitForFrameGone(t.lastFrame, "↵ open");
    t.unmount();
  });

  test("the findings are not offered where → does not open them", async () => {
    const t = open(80, 24);
    await goTo(t, "4", "opens them");
    await settle();
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "esc back");
    expect(t.lastFrame()).not.toContain("→");
    t.unmount();
  });

  test("a finding is found by the project name it shows", async () => {
    const t = open(80, 24);
    await goTo(t, "4", "→ findings");
    await waitForFrame(t.lastFrame, "waste ↓");
    await writeUntil(t.stdin, RIGHT, t.lastFrame, (f) => !f.includes("→ findings"));
    await writeUntil(t.stdin, "shopfront", t.lastFrame, "/ shopfront");
    expect(selectedRow(t)).toContain("cache writes was");
    t.unmount();
  });
});

/** A `claude` that says one thing and then runs until told to end. */
function fakeClaude() {
  const runs: { killed: boolean; finish: (failure?: string, cost?: number) => void }[] = [];
  const spawn: Spawner = () => {
    let out!: ReadableStreamDefaultController<Uint8Array>;
    let exit!: (code: number) => void;
    let err = "";
    const exited = new Promise<number>((r) => {
      exit = r;
    });
    const send = (o: unknown) => out.enqueue(new TextEncoder().encode(`${JSON.stringify(o)}\n`));
    const run = {
      killed: false,
      finish: (failure?: string, cost?: number) => {
        if (failure && cost !== undefined)
          send({ type: "result", is_error: true, result: failure, total_cost_usd: cost });
        else if (failure) err = failure;
        else send({ type: "result", result: "all of it", total_cost_usd: 0.5 });
        out.close();
        exit(failure ? 1 : 0);
      },
    };
    runs.push(run);
    const stdout = new ReadableStream<Uint8Array>({
      start: (c) => {
        out = c;
        send({
          type: "stream_event",
          event: { delta: { type: "text_delta", text: "first words" } },
        });
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      pull: async (c) => {
        await exited;
        c.enqueue(new TextEncoder().encode(err));
        c.close();
      },
    });
    return {
      stdout,
      stderr,
      exited,
      kill: () => {
        if (run.killed) return;
        run.killed = true;
        out.close();
        exit(143);
      },
    };
  };
  return { runs, seams: { resolve: () => "/fake/claude", spawn } };
}

describe("App: a Claude run", () => {
  async function running(columns = 80, rows = 24) {
    const claude = fakeClaude();
    const t = renderTerminal(
      <App db={db} pricing={pricing} claudeSeams={claude.seams} />,
      columns,
      rows,
    );
    await openById(t, "efront-0");
    t.stdin.write("a");
    await waitForFrame(t.lastFrame, "press r to run");
    await writeUntil(t.stdin, "r", t.lastFrame, "first words", { retryEvery: 500 });
    await settle();
    return { t, claude };
  }

  test("a failed run is not called done", async () => {
    const { t, claude } = await running();
    claude.runs[0]?.finish("Invalid API key");
    await waitForFrame(t.lastFrame, "failed (r to retry)");
    expect(t.lastFrame()).toContain("Invalid API key");
    expect(t.lastFrame()).not.toContain("done (r to re-run)");
    t.unmount();
  });

  test("a failed run says what it cost", async () => {
    const { t, claude } = await running();
    claude.runs[0]?.finish("Reached the limit", 0.05);
    await waitForFrame(t.lastFrame, "run cost $0.05");
    expect(t.lastFrame()).toContain("failed (r to retry)");
    expect(t.lastFrame()).toContain("Reached the limit");
    t.unmount();
  });

  test("a long error scrolls instead of printing over itself (62x15)", async () => {
    const { t, claude } = await running(62, 15);
    const lines = Array.from({ length: 12 }, (_, i) => `problem line ${i + 1}.`);
    claude.runs[0]?.finish(lines.join("\n"));
    await waitForFrame(t.lastFrame, "failed (r to retry)");
    await waitForFrame(t.lastFrame, "problem line 1.");
    const seen = new Set<string>();
    for (let i = 0; i < 14; i++) {
      expectFits(t, 62, 15);
      for (const line of t.lastFrame().split("\n"))
        if (line.includes("problem")) seen.add(Bun.stripANSI(line).trim());
      await settle();
      t.stdin.write(DOWN);
      await settle();
    }
    expect([...seen]).toEqual(lines);
    // The answer so far is still there, under the error.
    expect(t.lastFrame()).toContain("first words");
    t.unmount();
  });

  test("the search box says that opening another session ends the run", async () => {
    const { t, claude } = await running(62, 15);
    const warning = "opening another session ends it";
    await writeUntil(t.stdin, "/", t.lastFrame, "Open or find a session", { retryEvery: 300 });
    expect(t.lastFrame()).toContain(warning);
    t.stdin.write("part");
    await waitForFrame(t.lastFrame, "❯ part");
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "matching");
    expect(t.lastFrame()).toContain(warning);
    expectFits(t, 62, 15);
    expect(claude.runs[0]?.killed).toBe(false);
    await settle();
    t.stdin.write("\r");
    await waitFor(() => claude.runs[0]?.killed === true);
    await waitForFrame(t.lastFrame, "charts");
    await writeUntil(t.stdin, "/", t.lastFrame, "Open or find a session", { retryEvery: 300 });
    expect(t.lastFrame()).not.toContain(warning);
    t.unmount();
  });

  test("it goes on behind the other tabs, and the key bar says so", async () => {
    const { t, claude } = await running(62, 15);
    t.stdin.write("c");
    await waitForFrame(t.lastFrame, "claude running (5)");
    expectFits(t, 62, 15);
    await settle();
    t.stdin.write("a");
    // The answer is on screen, not only the words about what a run is.
    await waitForFrame(t.lastFrame, "analyzing…");
    await waitForFrame(t.lastFrame, "first words");
    expectFits(t, 62, 15);
    await settle();
    t.stdin.write("e");
    await waitForFrame(t.lastFrame, "Export session");
    await settle();
    t.stdin.write("u");
    await waitForFrame(t.lastFrame, "claude running, esc ends it");
    expect(claude.runs[0]?.killed).toBe(false);
    claude.runs[0]?.finish();
    await waitForFrameGone(t.lastFrame, "claude running");
    await settle();
    t.stdin.write("a");
    await waitForFrame(t.lastFrame, "run cost $0.50");
    expect(claude.runs.length).toBe(1);
    t.unmount();
  });

  test("esc on its tab cancels it", async () => {
    const { t, claude } = await running();
    t.stdin.write(ESC);
    await waitForFrame(t.lastFrame, "cancelled (r to re-run)");
    expect(claude.runs[0]?.killed).toBe(true);
    t.unmount();
  });

  test("leaving the session ends it, and so does quitting", async () => {
    const closed = await running();
    closed.t.stdin.write("u");
    await waitForFrame(closed.t.lastFrame, "esc ends it");
    await settle();
    closed.t.stdin.write(ESC);
    await waitFor(() => closed.claude.runs[0]?.killed === true);
    closed.t.unmount();

    const quit = await running();
    quit.t.stdin.write("c");
    await settle();
    quit.t.unmount();
    await waitFor(() => quit.claude.runs[0]?.killed === true);
  });
});

describe("App: without colour", () => {
  for (const [name, value] of [
    ["NO_COLOR", "1"],
    ["FORCE_COLOR", "0"],
  ] as const) {
    test(`${name}=${value}: the selected tab and view are still marked`, async () => {
      const before = process.env[name];
      process.env[name] = value;
      try {
        const t = start(120, 30);
        await waitForFrame(t.lastFrame, "› ▤ portfolio");
        await openById(t, "efront-0");
        expect(t.lastFrame()).toContain("[turns]");
        t.stdin.write("c");
        await waitForFrame(t.lastFrame, "[charts]");
        t.unmount();
      } finally {
        if (before === undefined) delete process.env[name];
        else process.env[name] = before;
      }
    });
  }

  test("NO_COLOR drops every colour and keeps the selection inverse", () => {
    const script = `
      import { renderToString } from "ink";
      import { createElement } from "react";
      import { Text } from "./src/tui/components/Text.tsx";
      process.stdout.write(renderToString(
        createElement(Text, { color: "#ff0000", backgroundColor: "#00ff00" }, "row")));
    `;
    const run = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "3" },
    });
    expect(run.stdout.toString()).toBe("\u001b[7mrow\u001b[27m");
  });
});

describe("App: finding a session by what it is called", () => {
  async function search(t: Term, text: string) {
    await writeUntil(t.stdin, "/", t.lastFrame, "Open or find a session", { retryEvery: 300 });
    t.stdin.write(text);
    await waitForFrame(t.lastFrame, `❯ ${text}`);
    t.stdin.write("\r");
  }

  for (const [columns, rows] of [
    [62, 15],
    [130, 40],
  ] as const) {
    test(`a title lists the matches to pick from (${columns}x${rows})`, async () => {
      const t = start(columns, rows);
      await search(t, "part");
      await waitForFrame(t.lastFrame, '2 sessions matching "part"');
      expect(t.lastFrame()).toContain("continued part");
      expectFits(t, columns, rows);
      await settle();
      t.stdin.write(DOWN);
      await waitForFrame(t.lastFrame, (f) => /❯.*original part/.test(f));
      t.stdin.write(ESC);
      await waitForFrame(t.lastFrame, "❯ part");
      await settle();
      t.stdin.write("\r");
      await waitForFrame(t.lastFrame, "2 sessions matching");
      await settle();
      t.stdin.write("\r");
      await waitForFrame(t.lastFrame, "charts");
      expect(t.lastFrame()).toContain("continued part");
      t.unmount();
    });
  }

  test("a project path typed with its slash finds its sessions", async () => {
    const t = start();
    // The first `/` opens the box, which is why the rest arrives without it.
    await search(t, "home/dev/cont");
    await waitForFrame(t.lastFrame, '2 sessions matching "home/dev/cont"');
    t.unmount();
  });

  test("an alias is searched, and no match says so", async () => {
    db.run("UPDATE sessions SET project_alias = 'Shop Web' WHERE path LIKE '%cont-a.jsonl'");
    try {
      const t = start();
      await search(t, "shop web");
      await waitForFrame(t.lastFrame, '1 session matching "shop web"');
      t.stdin.write(ESC);
      await waitForFrame(t.lastFrame, "❯ shop web");
      await settle();
      t.stdin.write(" nowhere");
      await waitForFrame(t.lastFrame, "❯ shop web nowhere");
      t.stdin.write("\r");
      await waitForFrame(t.lastFrame, "No session matches: shop web nowhere");
      t.unmount();
    } finally {
      db.run("UPDATE sessions SET project_alias = NULL");
    }
  });
});

describe("App: narrowing more matches than are listed", () => {
  let many: Database;
  beforeAll(() => {
    many = openDb(":memory:");
    for (let i = 1; i <= 450; i++)
      insertSession(many, {
        path: `/nowhere/p/s${i}.jsonl`,
        session_id: `s${i}`,
        title: `bulkmatch number ${i} in many`,
        project_path: "/home/dev/bulk",
        project_alias: i === 3 ? "Odd Corner" : null,
        mtime_ms: Date.UTC(2026, 0, 1) + i * 1000,
      });
  });
  afterAll(() => many.close());

  for (const [narrow, count, title] of [
    ["number 7 ", "81/450", "number 447 in"],
    ["in 3 corner", "1/450", "number 3 in many"],
    ["nowhere", "0/450", "(no matches)"],
  ] as const)
    test(`"${narrow}" is looked for in all of them`, async () => {
      const t = renderTerminal(<App db={many} pricing={pricing} />, 100, 24);
      await writeUntil(t.stdin, "/", t.lastFrame, "Open or find a session", { retryEvery: 300 });
      t.stdin.write("many bulkmatch");
      await waitForFrame(t.lastFrame, "❯ many bulkmatch");
      t.stdin.write("\r");
      await waitForFrame(t.lastFrame, "450 sessions matching");
      expect(t.lastFrame()).toContain("first 100 listed");
      await settle();
      t.stdin.write(narrow);
      await waitForFrame(t.lastFrame, count);
      expect(t.lastFrame()).toContain(title);
      expect(t.lastFrame()).not.toContain("listed");
      t.unmount();
    });
});

describe("App: the key bar names only keys that work", () => {
  const bar = (t: Term) => Bun.stripANSI(t.lastFrame()).trimEnd().split("\n").at(-1) ?? "";

  test("trends and tools, per panel", async () => {
    const t = start(130, 40);
    await goTo(t, "5", "burn ·");
    await waitFor(() => bar(t).includes("g granularity"));
    for (const [key, shows, has, hasNot] of [
      ["2", "heatmap ·", "m metric", "g granularity"],
      ["4", "models ·", "esc menu", "m metric"],
    ] as const) {
      t.stdin.write(key);
      await waitForFrame(t.lastFrame, shows);
      await waitFor(() => bar(t).includes(has) && !bar(t).includes(hasNot));
      expect(bar(t)).not.toContain("scroll");
      await settle();
    }
    await goTo(t, "6", "TOOL");
    t.stdin.write("3");
    await waitForFrame(t.lastFrame, "Nothing recorded");
    await waitFor(() => !/sort|move/.test(bar(t)));
    await settle();
    t.stdin.write("4");
    await waitForFrame(t.lastFrame, "parse cover");
    await waitFor(() => !/sort|move|scroll/.test(bar(t)));
    t.resize(62, 15);
    await waitFor(() => bar(t).includes("↑↓ scroll"));
    t.unmount();
  });

  test("a list whose filter takes / and ?", async () => {
    const t = start(110, 24);
    await waitFor(() => bar(t).includes("/ search") && bar(t).includes("? help"));
    await writeUntil(t.stdin, "billing", t.lastFrame, "1/5");
    await waitFor(() => bar(t).includes("↵ open · esc clear filter"));
    expect(bar(t)).not.toMatch(/search|help|move|sort/);
    t.stdin.write("zzz");
    await waitForFrame(t.lastFrame, "(no matches)");
    await waitFor(() => !bar(t).includes("open"));
    t.stdin.write(ESC);
    await waitFor(() => bar(t).includes("? help"));
    t.unmount();
  });

  test("a session tab, a turn and a step", async () => {
    const t = start(130, 40);
    await openById(t, "search-1"); // one turn: a Read, then a text
    await waitFor(() => bar(t).includes("→/tab steps"));
    expect(bar(t)).not.toMatch(/turn ·.*sort|jump/);
    t.stdin.write(RIGHT);
    await waitFor(() => bar(t).includes("↵ expand") && bar(t).includes("esc back to turns"));
    await settle();
    t.stdin.write("s");
    await waitForFrame(t.lastFrame, "session  ");
    await waitFor(() => bar(t).includes("esc turns"));
    t.unmount();

    const blank = start(130, 40);
    await openById(blank, "blank");
    blank.stdin.write("t");
    await waitForFrame(blank.lastFrame, "transcript is empty");
    expect(bar(blank)).not.toMatch(/move|expand|jump/);
    blank.unmount();
  });

  test("the Claude tab where Claude Code is not installed", async () => {
    const seams = { resolve: () => undefined };
    const t = renderTerminal(<App db={db} pricing={pricing} claudeSeams={seams} />, 62, 15);
    await openById(t, "search-1");
    t.stdin.write("a");
    await waitForFrame(t.lastFrame, "not installed");
    await waitForFrame(t.lastFrame, "was not found");
    expect(bar(t)).not.toContain("r run");
    expect(t.lastFrame()).not.toContain("press r");
    expectFits(t, 62, 15);
    t.unmount();
  });
});

describe("App: the index is refreshed while it is open", () => {
  test("insights, trends and tools read it again where they are", async () => {
    const own = openDb(":memory:");
    const row = (i: number, cost: number, tools: Record<string, number>) => ({
      path: `/nowhere/p${i}/s${i}.jsonl`,
      project_id: `p${i}`,
      project_path: `/home/dev/live-${i}`,
      session_id: `s${i}`,
      title: `live ${i}`,
      cost_total: cost,
      cost_cache_write: cost,
      cache_waste: cost,
      cache_write_5m: 1000,
      tools_json: JSON.stringify(tools),
      start_time: `2026-01-0${i}T10:00:00.000Z`,
      end_time: `2026-01-0${i}T11:00:00.000Z`,
    });
    insertSession(own, row(1, 10, { Read: 5, Bash: 4 }));
    insertSession(own, row(2, 5, { Bash: 2 }));
    const t = renderTerminal(<App db={own} pricing={pricing} />, 110, 30);
    const frames: string[] = [];
    const watch = setInterval(() => frames.push(t.lastFrame()), 2);
    const reread = { timeout: 5000 };

    await goTo(t, "4", "$15.00 wasted");
    await settle();
    t.stdin.write(DOWN);
    await waitForFrame(t.lastFrame, () => selectedRow(t).includes("live-2"));
    frames.length = 0;
    insertSession(own, row(3, 7, {}));
    await waitForFrame(t.lastFrame, "$22.00 wasted", reread);
    await waitFor(() => selectedRow(t).includes("live-2"));
    expect(t.lastFrame()).toContain("live-3");
    expect(frames.some((f) => f.includes("Loading"))).toBe(false);

    await goTo(t, "5", "burn ·");
    await settle();
    t.stdin.write("m");
    await waitForFrame(t.lastFrame, "burn · tokens");
    await settle();
    t.stdin.write("3");
    await waitForFrame(t.lastFrame, "busiest day $10.00");
    insertSession(own, row(4, 100, {}));
    await waitForFrame(t.lastFrame, "busiest day $100.00", reread);
    t.stdin.write("1");
    await waitForFrame(t.lastFrame, "burn · tokens");

    await goTo(t, "6", "› Bash");
    await settle();
    t.stdin.write(DOWN);
    await waitForFrame(t.lastFrame, "› Read");
    // Read is now the most used, and stays the one picked.
    insertSession(own, row(5, 1, { Read: 50, Grep: 20 }));
    await waitForFrame(t.lastFrame, "Grep", reread);
    await waitForFrame(t.lastFrame, "› Read");
    expect(t.lastFrame()).toContain("55");
    clearInterval(watch);
    t.unmount();
    own.close();
  }, 15_000);

  test("header, list and project agree on the new session", async () => {
    const own = openDb(":memory:");
    const row = (i: number) => ({
      path: `/nowhere/p/s${i}.jsonl`,
      project_id: "p",
      project_path: "/home/dev/live",
      session_id: `s${i}`,
      title: `live ${i}`,
      cost_total: 1,
      mtime_ms: Date.UTC(2026, 0, i),
    });
    insertSession(own, row(1));
    insertSession(own, row(2));
    const t = renderTerminal(<App db={own} pricing={pricing} />, 100, 24);
    await waitForFrame(t.lastFrame, "2 sessions / 1 projects");
    insertSession(own, row(3));
    await waitForFrame(t.lastFrame, "3 sessions / 1 projects", { timeout: 5000 });
    await settle();
    t.stdin.write("\r");
    await waitForFrame(t.lastFrame, "live 3");
    await settle();
    // The selection stays on its session when a newer one is read above it.
    t.stdin.write(DOWN);
    await waitForFrame(t.lastFrame, (f) => /❯.*live 2/.test(f));
    insertSession(own, row(4));
    await waitForFrame(t.lastFrame, (f) => f.includes("live 4") && /❯.*live 2/.test(f), {
      timeout: 5000,
    });
    t.unmount();
    own.close();
  });
});
