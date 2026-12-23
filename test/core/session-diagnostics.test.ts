import { describe, expect, test } from "bun:test";
import { analyzeSession } from "../../src/core/analyze.ts";
import type { SessionEvent } from "../../src/core/events.ts";
import { buildSessionDiagnostics } from "../../src/core/session-diagnostics.ts";
import {
  assistantEvent,
  clock,
  promptEvent,
  toolResultEvent,
  toolUseBlock,
} from "../helpers/events.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";

const at = clock(2026, 7, 1, 10);

const prompt = (id: string, minutes: number, text = id): SessionEvent =>
  promptEvent(id, at(minutes), text);

const assistant = (id: string, minutes: number, usage: Record<string, number>): SessionEvent =>
  assistantEvent({ uuid: id, timestamp: at(minutes, 10), stopReason: "end_turn", usage });

describe("buildSessionDiagnostics", () => {
  test("reports context pressure and a large single-call jump with turn evidence", () => {
    const analysis = analyzeSession(
      [
        prompt("u1", 0),
        assistant("a1", 0, { input_tokens: 10_000, output_tokens: 1 }),
        assistant("a2", 1, { input_tokens: 160_000, output_tokens: 1 }),
      ],
      pricing,
    );

    const diagnostics = buildSessionDiagnostics(analysis);
    expect(diagnostics.map((d) => d.code)).toEqual(["context-pressure", "context-jump"]);
    expect(diagnostics[0]?.evidence).toContain("80%");
    expect(diagnostics[1]?.evidence).toContain("Turn 1");
  });

  test("detects cache writes after a five-minute idle gap", () => {
    const analysis = analyzeSession(
      [
        prompt("u1", 0),
        assistant("a1", 0, {
          input_tokens: 100,
          output_tokens: 1,
          cache_creation_input_tokens: 2_000,
        }),
        prompt("u2", 6),
        assistant("a2", 6, {
          input_tokens: 100,
          output_tokens: 1,
          cache_creation_input_tokens: 2_000,
        }),
      ],
      pricing,
    );

    const diagnostic = buildSessionDiagnostics(analysis).find(
      (d) => d.code === "idle-cache-rewrite",
    );
    expect(diagnostic?.evidence).toContain("2,000 already cached tokens");
    expect(diagnostic?.turnIndex).toBe(1);
  });

  test("flags a first post-compaction call that nearly refills prior context", () => {
    const analysis = analyzeSession(
      [
        prompt("u1", 0),
        assistant("a1", 0, { input_tokens: 100_000, output_tokens: 1 }),
        {
          type: "system",
          subtype: "compact_boundary",
          uuid: "compact-1",
          timestamp: at(1),
          compactMetadata: { trigger: "auto", preTokens: 100_000 },
        } as unknown as SessionEvent,
        prompt("u2", 2),
        assistant("a2", 2, { input_tokens: 80_000, output_tokens: 1 }),
      ],
      pricing,
    );

    const diagnostic = buildSessionDiagnostics(analysis).find(
      (d) => d.code === "post-compaction-refill",
    );
    expect(diagnostic?.evidence).toContain("80%");
    expect(diagnostic?.turnIndex).toBe(1);
  });

  test("reports when one of at least three turns dominates session cost", () => {
    const analysis = analyzeSession(
      [
        prompt("u1", 0),
        assistant("a1", 0, { input_tokens: 10, output_tokens: 1 }),
        prompt("u2", 1),
        assistant("a2", 1, { input_tokens: 10, output_tokens: 1 }),
        prompt("u3", 2),
        assistant("a3", 2, { input_tokens: 10_000, output_tokens: 1 }),
      ],
      pricing,
    );

    const diagnostic = buildSessionDiagnostics(analysis).find(
      (d) => d.code === "turn-cost-concentration",
    );
    expect(diagnostic?.turnIndex).toBe(2);
    expect(diagnostic?.evidence).toContain("Turn 3");
  });

  test("returns no diagnostics for a small uneventful session", () => {
    const analysis = analyzeSession(
      [prompt("u1", 0), assistant("a1", 0, { input_tokens: 100, output_tokens: 10 })],
      pricing,
    );
    expect(buildSessionDiagnostics(analysis)).toEqual([]);
  });
});

/* ——— Thrash diagnostics ————————————————————————————————————————————— */

let seq = 0;
const toolUse = (id: string, name: string, input: unknown): SessionEvent =>
  assistantEvent({
    uuid: `tu-${++seq}`,
    timestamp: at(0, Math.min(59, seq)),
    messageId: `msg-tu-${seq}`,
    content: [toolUseBlock(id, name, input)],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
const toolResult = (id: string, isError: boolean): SessionEvent =>
  toolResultEvent({
    uuid: `tr-${++seq}`,
    timestamp: at(0, Math.min(59, seq)),
    toolUseId: id,
    isError,
  });

/** N failing test runs in a row (edit-test loop without the edits). */
function failingRuns(n: number): SessionEvent[] {
  const events: SessionEvent[] = [prompt("u1", 0)];
  for (let i = 0; i < n; i++) {
    events.push(toolUse(`t-${i}`, "Bash", { command: "bun test" }), toolResult(`t-${i}`, true));
  }
  return events;
}

/** Read each file the given number of times. */
function reads(files: Record<string, number>): SessionEvent[] {
  const events: SessionEvent[] = [prompt("u1", 0)];
  for (const [file, n] of Object.entries(files)) {
    for (let i = 0; i < n; i++) events.push(toolUse(`r-${file}-${i}`, "Read", { file_path: file }));
  }
  return events;
}

describe("buildSessionDiagnostics · edit-test-thrash", () => {
  const find = (n: number) =>
    buildSessionDiagnostics(analyzeSession(failingRuns(n), pricing)).find(
      (d) => d.code === "edit-test-thrash",
    );

  test("fires as info at a streak of 3 and escalates to warning at 4", () => {
    const info = find(3);
    expect(info?.severity).toBe("info");
    // No edit in between, so it is the same tests run again, not an edit-test loop.
    expect(info?.title).toBe("Failing tests were run again without an edit");
    expect(info?.evidence).toBe(
      "3 consecutive failing test runs without a pass, and no Edit or Write between them.",
    );
    expect(find(4)?.severity).toBe("warning");
  });

  test("is called a loop only when a file was edited between the runs", () => {
    const [first, ...rest] = failingRuns(3);
    const [run, failed, ...others] = rest;
    const edit = toolUse("e-1", "Edit", { file_path: "/p/a.ts" });
    const events = [first, run, failed, edit, ...others] as SessionEvent[];
    const f = buildSessionDiagnostics(analyzeSession(events, pricing)).find(
      (d) => d.code === "edit-test-thrash",
    );
    expect(f?.title).toBe("Edit-test loop repeated without progress");
    expect(f?.evidence).toContain("with 1 file edit between them");
  });

  test("stays quiet at a streak of 2", () => {
    expect(find(2)).toBeUndefined();
  });
});

describe("buildSessionDiagnostics · repeated-file-reads", () => {
  const diag = (files: Record<string, number>) =>
    buildSessionDiagnostics(analyzeSession(reads(files), pricing)).find(
      (d) => d.code === "repeated-file-reads",
    );

  test("fires as info at 4 redundant reads and names the top file", () => {
    // 6 reads of one file = 4 redundant on one chain.
    const f = diag({ "/p/hot.md": 6, "/p/other.md": 1 });
    expect(f?.severity).toBe("info");
    expect(f?.evidence).toContain("4 redundant reads");
    expect(f?.evidence).toContain("/p/hot.md (6 reads)");
  });

  test("fires as info when any single file is read 4 times", () => {
    // Only 2 redundant reads — but one file read 4 times is worth naming.
    const f = diag({ "/p/hot.md": 4 });
    expect(f?.severity).toBe("info");
    expect(f?.evidence).toContain("2 redundant reads");
  });

  test("escalates to warning at 8 redundant reads", () => {
    expect(diag({ "/p/hot.md": 10 })?.severity).toBe("warning");
  });

  test("stays quiet when files are read at most 3 times and redundancy is low", () => {
    expect(diag({ "/p/a.md": 3, "/p/b.md": 3, "/p/c.md": 3 })).toBeUndefined();
    expect(diag({ "/p/a.md": 2, "/p/b.md": 2 })).toBeUndefined();
  });
});

test("dollar findings read the same on a flat plan: none speaks of money paid", () => {
  const write = (id: string, minutes: number) =>
    assistant(id, minutes, { output_tokens: 1, cache_creation_input_tokens: 900_000 });
  const found = buildSessionDiagnostics(
    analyzeSession(
      [
        prompt("u1", 0),
        write("a1", 0),
        prompt("u2", 1),
        ...[1, 2, 3, 4, 5, 20].map((m) => write(`b${m}`, m)),
        prompt("u3", 21),
      ],
      pricing,
    ),
  );
  expect(found.map((d) => d.code)).toEqual(
    expect.arrayContaining([
      "idle-cache-rewrite",
      "sustained-cache-rewrite",
      "turn-cost-concentration",
    ]),
  );
  for (const d of found)
    expect(`${d.title} ${d.evidence} ${d.action}`).not.toMatch(
      /\b(sav(e|es|ed|ings?)|pa(y|ys|id|ying)|spen[dt]|spending|bill(ed|s)?|cheaper|real money)\b/i,
    );
});

describe("correction-loop", () => {
  /** A session with `total` real prompts, the last `corrections` of which open
   * with a correction marker. Prompts are minutes apart to keep turns cheap. */
  function sessionWith(corrections: number, total: number) {
    const events: SessionEvent[] = [];
    for (let i = 0; i < total; i++) {
      const text = i >= total - corrections ? "no, use the other approach" : `step ${i}`;
      events.push(prompt(`u${i}`, i, text));
      events.push(assistant(`a${i}`, i, { input_tokens: 10, output_tokens: 1 }));
    }
    return analyzeSession(events, pricing);
  }
  const find = (corrections: number, total: number) =>
    buildSessionDiagnostics(sessionWith(corrections, total)).find(
      (d) => d.code === "correction-loop",
    );

  test("fires as info at 3 corrections making a quarter of the turns", () => {
    const f = find(3, 12);
    expect(f?.severity).toBe("info");
    expect(f?.evidence).toContain("3 of 12 turns (25%)");
    expect(f?.evidence).toContain("English-only");
    expect(f?.action).toContain("first prompt");
  });

  test("escalates to warning at 40% of turns", () => {
    expect(find(3, 7)?.severity).toBe("warning");
  });

  test("mentions interruptions in the evidence when present", () => {
    const events: SessionEvent[] = [
      prompt("u1", 0, "build it"),
      assistant("a1", 0, { input_tokens: 10, output_tokens: 1 }),
      {
        type: "user",
        uuid: "u2",
        timestamp: at(1),
        message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
      } as unknown as SessionEvent,
      prompt("u3", 2, "no, smaller"),
      prompt("u4", 3, "still broken"),
      prompt("u5", 4, "try again with the flag"),
    ];
    const f = buildSessionDiagnostics(analyzeSession(events, pricing)).find(
      (d) => d.code === "correction-loop",
    );
    expect(f?.evidence).toContain("3 of 5 turns");
    expect(f?.evidence).toContain("1 turn interrupted mid-flight");
  });

  test("stays quiet below 3 corrections or below a quarter of the turns", () => {
    expect(find(2, 4)).toBeUndefined(); // 50% share, but only two corrections
    expect(find(3, 13)).toBeUndefined(); // three corrections, 23% share
  });
});

describe("buildSessionDiagnostics · idle-cache-rewrite precision", () => {
  const find = (events: SessionEvent[]) =>
    buildSessionDiagnostics(analyzeSession(events, pricing)).find(
      (d) => d.code === "idle-cache-rewrite",
    );

  test("a healthy prefix read-back after a gap is not a rewrite", () => {
    const diagnostic = find([
      prompt("u1", 0),
      assistant("a1", 0, { input_tokens: 100, output_tokens: 1 }),
      prompt("u2", 6),
      assistant("a2", 6, {
        input_tokens: 100,
        output_tokens: 1,
        cache_read_input_tokens: 50_000,
        cache_creation_input_tokens: 2_000,
      }),
    ]);
    expect(diagnostic).toBeUndefined();
  });

  const oneHour = (id: string, minutes: number, write: number, read = 0) =>
    assistantEvent({
      uuid: id,
      timestamp: at(minutes, 10),
      stopReason: "end_turn",
      usage: {
        input_tokens: 100,
        output_tokens: 1,
        cache_read_input_tokens: read,
        cache_creation: { ephemeral_1h_input_tokens: write },
      },
    });

  test("a gap under the 1h TTL does not count when the prefix was a 1h write", () => {
    expect(
      find([prompt("u1", 0), oneHour("a1", 0, 5_000), prompt("u2", 30), oneHour("a2", 30, 2_000)]),
    ).toBeUndefined();
  });

  test("TTL keys off the last call that wrote cache, not a read-only call in between", () => {
    expect(
      find([
        prompt("u1", 0),
        oneHour("a1", 0, 5_000),
        prompt("u2", 30),
        oneHour("a2", 30, 0, 5_000), // read-only: writes nothing, cache still 1h
        prompt("u3", 45),
        oneHour("a3", 45, 2_000),
      ]),
    ).toBeUndefined();
  });

  test("a gap past the 1h TTL counts", () => {
    const d = find([
      prompt("u1", 0),
      oneHour("a1", 0, 5_000),
      prompt("u2", 90),
      oneHour("a2", 90, 5_000),
    ]);
    expect(d?.evidence).toContain("5,000 already cached tokens");
  });
});

describe("buildSessionDiagnostics · repeated-file-reads chain scope", () => {
  test("reads spread across separate chains are evidence, never the trigger", () => {
    // Four reads of one file, each on its own sidechain: no chain read it 3 times.
    const events: SessionEvent[] = [prompt("u1", 0)];
    for (let i = 0; i < 4; i++) {
      events.push(
        assistantEvent({
          uuid: `s${i}`,
          timestamp: at(0, i + 1),
          isSidechain: true,
          content: [toolUseBlock(`r${i}`, "Read", { file_path: "/p/hot.md" })],
        }),
      );
    }
    const a = analyzeSession(events, pricing);
    expect(a.redundantReads).toBe(0);
    expect(
      buildSessionDiagnostics(a).find((d) => d.code === "repeated-file-reads"),
    ).toBeUndefined();
  });
});

test("a file with a path longer than a step summary is still named with its reads", () => {
  const path = `/p/${"deep/".repeat(40)}file.ts`;
  const events: SessionEvent[] = [prompt("u1", 0)];
  for (let i = 0; i < 4; i++) {
    events.push(
      assistantEvent({
        uuid: `a${i}`,
        timestamp: at(1, i),
        content: [toolUseBlock(`t${i}`, "Read", { file_path: path })],
      }),
    );
  }
  const found = buildSessionDiagnostics(analyzeSession(events, pricing)).find(
    (d) => d.code === "repeated-file-reads",
  );
  expect(found?.evidence).toContain(`${path} (4 reads)`);
});

test("an untimed pre-compaction call is not read as the post-compaction refill", () => {
  const usage = (input: number) => ({ input_tokens: input, output_tokens: 1 });
  const analysis = analyzeSession(
    [
      prompt("u1", 0),
      assistant("a", 1, usage(90_000)),
      assistantEvent({
        uuid: "x",
        timestamp: undefined as unknown as string,
        usage: usage(95_000),
      }),
      {
        type: "system",
        subtype: "compact_boundary",
        timestamp: at(3),
        compactMetadata: { trigger: "auto", preTokens: 100_000 },
      } as unknown as SessionEvent,
      assistant("b", 4, usage(20_000)),
    ],
    pricing,
  );
  expect(buildSessionDiagnostics(analysis).map((d) => d.code)).not.toContain(
    "post-compaction-refill",
  );
});
