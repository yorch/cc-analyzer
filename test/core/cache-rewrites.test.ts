import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeSession, analyzeSessionStream } from "../../src/core/analyze.ts";
import { openDb } from "../../src/core/db.ts";
import type { SessionEvent } from "../../src/core/events.ts";
import { reindex } from "../../src/core/indexer.ts";
import type { PricingTable } from "../../src/core/pricing.ts";
import { buildSessionDiagnostics } from "../../src/core/session-diagnostics.ts";
import { sessionsBySignal } from "../../src/core/session-signal-query.ts";
import { cacheSummary, cacheWasteByProject } from "../../src/core/stats.ts";
import { assistantEvent, clock, promptEvent } from "../helpers/events.ts";

// $1 input, $1.25 / $2 write, $0.10 read, $5 output per million.
const rates = {
  inputCostPerToken: 1e-6,
  outputCostPerToken: 5e-6,
  cacheWrite5mCostPerToken: 1.25e-6,
  cacheWrite1hCostPerToken: 2e-6,
  cacheReadCostPerToken: 0.1e-6,
};
const pricing: PricingTable = { "claude-opus-4-7": rates, "claude-haiku-4-5": rates };

const at = clock(2026, 7, 1);
let n = 0;

interface CallOptions {
  model?: string;
  chain?: string;
  oneHour?: boolean;
  id?: string;
}

/** One call that read `read` cached tokens and wrote `write` new ones. */
function call(minutes: number, read: number, write: number, o: CallOptions = {}): SessionEvent {
  n += 1;
  return assistantEvent({
    uuid: o.id ?? `c${n}`,
    timestamp: at(minutes, 10),
    model: o.model,
    ...(o.chain ? { isSidechain: true, parentUuid: o.chain } : {}),
    usage: {
      input_tokens: 10,
      output_tokens: 10,
      cache_read_input_tokens: read,
      cache_creation: {
        [o.oneHour ? "ephemeral_1h_input_tokens" : "ephemeral_5m_input_tokens"]: write,
      },
    },
  });
}

const system = (subtype: string, minutes: number): SessionEvent =>
  ({
    type: "system",
    subtype,
    uuid: `${subtype}-${minutes}`,
    timestamp: at(minutes),
  }) as SessionEvent;

const waste = (...events: SessionEvent[]) =>
  analyzeSession([promptEvent("u1", at(0), "go"), ...events], pricing).cacheWaste;

const K = 1000;

describe("cache rewrites · what counts", () => {
  test("a growing prefix that is read back is never one", () => {
    const w = waste(call(0, 0, 50 * K), call(1, 50 * K, 5 * K), call(2, 55 * K, 5 * K));
    expect(w).toMatchObject({ rewrites: 0, rewriteCost: 0, unreadCost: 0 });
  });

  test("a cold call after a cached one is priced as the write minus the read", () => {
    const w = waste(call(0, 0, 100 * K), call(1, 100 * K, 0), call(2, 0, 120 * K));
    // 20k of the 120k are new content.
    expect(w.rewriteTokens).toBe(100 * K);
    expect(w.rewriteCost).toBeCloseTo(0.1 * (1.25 - 0.1), 9);
    expect(w).toMatchObject({ rewrites: 1, idleRewrites: 0 });
  });

  test("later reads do not hide it, although the session ratio is excellent", () => {
    const reads = Array.from({ length: 20 }, (_, i) => call(3 + i, 100 * K, 0));
    const w = waste(call(0, 0, 100 * K), call(1, 0, 100 * K), ...reads);
    expect(w.rewrites).toBe(1);
    expect(w.rewriteCost).toBeGreaterThan(0.1);
  });

  test("a partly expired prefix counts only the part written again", () => {
    const w = waste(call(0, 0, 100 * K), call(1, 60 * K, 45 * K));
    expect(w.rewriteTokens).toBe(40 * K);
  });

  test("a gap is idle only past the TTL the prefix was written with", () => {
    expect(waste(call(0, 0, 50 * K), call(10, 0, 50 * K)).idleRewrites).toBe(1);
    const hour = { oneHour: true };
    expect(waste(call(0, 0, 50 * K, hour), call(10, 0, 50 * K, hour)).idleRewrites).toBe(0);
    expect(waste(call(0, 0, 50 * K, hour), call(61, 0, 50 * K, hour)).idleRewrites).toBe(1);
  });

  test("the write after a compaction or cleared tool results is not one", () => {
    for (const subtype of ["compact_boundary", "microcompact_boundary"]) {
      const w = waste(call(0, 0, 90 * K), system(subtype, 1), call(2, 0, 90 * K));
      expect(w.rewrites).toBe(0);
    }
  });

  test("a model switch is not one, returning to a lost prefix is", () => {
    const other = { model: "claude-haiku-4-5" };
    const away = [call(0, 0, 80 * K), call(1, 0, 80 * K, other)];
    expect(waste(...away).rewrites).toBe(0);
    expect(waste(...away, call(2, 80 * K, 1 * K)).rewrites).toBe(0);
    expect(waste(...away, call(2, 0, 81 * K)).rewrites).toBe(1);
  });

  test("a rewound conversation is not one", () => {
    // Dropped its last 40k tokens: most of the old prefix is still read back.
    expect(waste(call(0, 0, 100 * K), call(1, 55 * K, 5 * K)).rewrites).toBe(0);
    // Dropped nearly everything: what is written now is another prompt.
    expect(waste(call(0, 0, 100 * K), call(1, 0, 20 * K)).rewrites).toBe(0);
  });

  test("every chain has its own prefix", () => {
    const chain = { chain: "root-a" };
    const root = {
      type: "user",
      uuid: "root-a",
      timestamp: at(1),
      isSidechain: true,
      message: { role: "user", content: "explore" },
    } as unknown as SessionEvent;
    const first = [call(0, 0, 60 * K), root, call(1, 0, 30 * K, { ...chain, id: "side-1" })];
    expect(waste(...first, call(2, 60 * K, 1 * K)).rewrites).toBe(0);
    expect(waste(...first, call(2, 0, 30 * K, { chain: "side-1" })).rewrites).toBe(1);
  });

  test("an error stub without usage does not reset the prefix", () => {
    expect(waste(call(0, 0, 60 * K), call(1, 0, 0), call(2, 60 * K, 0)).rewrites).toBe(0);
    expect(waste(call(0, 0, 60 * K), call(1, 0, 0), call(2, 0, 60 * K)).rewrites).toBe(1);
  });
});

describe("cache rewrites · a conversation that branches", () => {
  /** An event placed after `parent`, as Claude Code links every record it writes. */
  const after = (parent: string | null, event: SessionEvent): SessionEvent =>
    ({ ...event, parentUuid: parent }) as SessionEvent;
  const prompt = (id: string, parent: string | null) => after(parent, promptEvent(id, at(3), id));
  /** Two calls that left 60k, then 100k, in the cache. */
  const start = [
    prompt("p1", null),
    after("p1", call(0, 0, 60 * K, { id: "k1" })),
    prompt("p2", "k1"),
    after("p2", call(1, 60 * K, 40 * K, { id: "k2" })),
  ];
  const run = async (...events: SessionEvent[]) => {
    const w = analyzeSession([...start, ...events], pricing).cacheWaste;
    const stream = async function* () {
      yield* [...start, ...events];
    };
    const indexed = await analyzeSessionStream(stream(), pricing, { detail: false });
    expect(indexed.cacheWaste).toEqual(w);
    return w;
  };

  test("new content after a rewind is new, however large", async () => {
    for (const [write, id] of [
      [50 * K, "k3"],
      [300 * K, "k4"],
    ] as const) {
      const w = await run(prompt("p3", "k1"), after("p3", call(4, 60 * K, write, { id })));
      expect(w.rewrites).toBe(0);
    }
    // The same numbers with no rewind lost 40k that were cached.
    const w = await run(prompt("p3", "k2"), after("p3", call(4, 60 * K, 50 * K, { id: "k5" })));
    expect(w.rewriteTokens).toBe(40 * K);
  });

  test("a rewind to the first prompt can count on nothing", async () => {
    const w = await run(prompt("p3", null), after("p3", call(4, 0, 150 * K)));
    expect(w.rewrites).toBe(0);
  });

  test("a rewind that also lost the shared part is charged for that part only", async () => {
    const w = await run(prompt("p3", "k1"), after("p3", call(4, 0, 110 * K)));
    expect(w.rewriteTokens).toBe(60 * K);
  });

  test("a branch is followed: its next cold call is compared with the branch", async () => {
    const branch = [prompt("p3", "k1"), after("p3", call(4, 60 * K, 10 * K, { id: "k3" }))];
    const w = await run(...branch, prompt("p4", "k3"), after("p4", call(5, 0, 75 * K)));
    expect(w.rewriteTokens).toBe(70 * K);
  });

  test("the lines of one response and its parallel results are not branches", async () => {
    const line = (id: string, parent: string) =>
      after(
        parent,
        assistantEvent({ uuid: id, messageId: "msg_k3", timestamp: at(4), usage: undefined }),
      );
    const lines = [
      prompt("p3", "k2"),
      after("p3", call(4, 100 * K, 20 * K, { id: "k3" })),
      line("k3b", "k3"),
      line("k3c", "p3"), // a sibling line linked to the prompt instead
    ];
    for (const [i, parent] of ["k3", "k3b", "k3c"].entries()) {
      const next = after(parent, promptEvent(`r${i}`, at(4), "result"));
      const w = await run(...lines, next, after(`r${i}`, call(5, 0, 125 * K, { id: `z${i}` })));
      expect(w.rewriteTokens).toBe(120 * K);
    }
  });

  test("a link that leads nowhere is no evidence of a branch", async () => {
    const lost = after("never-written", call(4, 0, 105 * K, { id: "k3" }));
    expect((await run(lost)).rewriteTokens).toBe(100 * K);
  });

  test("links are remembered for a bounded number of events", async () => {
    const filler = Array.from({ length: 20_001 }, (_, i) =>
      after(i === 0 ? "k2" : `f${i - 1}`, system(`note-${i}`, 3)),
    ).map((e, i) => ({ ...e, uuid: `f${i}` }) as SessionEvent);
    const cold = (parent: string) => [
      prompt("p3", parent),
      after("p3", call(4, 60 * K, 50 * K, { id: `far-${parent}` })),
    ];
    // Recent links still work; an event older than that counts as unknown.
    expect((await run(...filler, ...cold("f20000"))).rewriteTokens).toBe(40 * K);
    expect((await run(...filler, ...cold("k1"))).rewriteTokens).toBe(40 * K);
    expect((await run(...filler.slice(0, 19_000), ...cold("k1"))).rewrites).toBe(0);
  });
});

describe("cache rewrites · why the cache was gone", () => {
  const haiku = { model: "claude-haiku-4-5" };
  const busy = [2, 4, 6, 8, 10].map((m, i) =>
    call(m, i === 0 ? 0 : 50 * K, i === 0 ? 50 * K : 0, haiku),
  );
  const codes = (...events: SessionEvent[]) =>
    buildSessionDiagnostics(analyzeSession([promptEvent("u1", at(0), "go"), ...events], pricing))
      .filter((d) => d.code.endsWith("cache-rewrite"))
      .map((d) => d.code);

  test("back to a model after steady work on another: the switch, not an idle gap", () => {
    const events = [call(0, 0, 80 * K), ...busy, call(12, 0, 85 * K)];
    expect(waste(...events)).toMatchObject({
      rewrites: 1,
      idleRewrites: 0,
      switchRewrites: 1,
      switchRewriteTokens: 80 * K,
    });
    expect(codes(...events)).toEqual(["model-switch-cache-rewrite"]);
    // Several of them are still no unexplained run.
    const thrice = [call(24, 0, 85 * K), call(36, 0, 85 * K)].flatMap((back, i) => [
      ...busy.map((_, j) => call(14 + 12 * i + 2 * j, 50 * K, 0, haiku)),
      back,
    ]);
    expect(codes(...events, ...thrice)).toEqual(["model-switch-cache-rewrite"]);
  });

  test("a real pause is idle, whichever model ran before or after it", () => {
    expect(codes(call(0, 0, 80 * K), call(1, 0, 50 * K, haiku), call(11, 0, 85 * K))).toEqual([
      "idle-cache-rewrite",
    ]);
    expect(codes(call(0, 0, 80 * K), call(10, 0, 50 * K, haiku), call(11, 0, 85 * K))).toEqual([
      "idle-cache-rewrite",
    ]);
  });

  test("a pause before the prefix was written explains nothing", () => {
    const events = [call(0, 0, 9 * K, haiku), call(10, 0, 80 * K), call(11, 0, 85 * K)];
    expect(waste(...events)).toMatchObject({ rewrites: 1, idleRewrites: 0, switchRewrites: 0 });
  });

  test("another chain's work does not keep this one awake", () => {
    const side = [2, 4, 6, 8].map((m) => call(m, 0, 20 * K, { chain: "s" }));
    expect(codes(call(0, 0, 80 * K), ...side, call(10, 0, 85 * K))).toContain("idle-cache-rewrite");
  });

  test("work with caching off is work", () => {
    const uncached = [3, 6, 9].map((m) =>
      assistantEvent({ uuid: `raw${m}`, timestamp: at(m), usage: { input_tokens: 900 } }),
    );
    const w = waste(call(0, 0, 80 * K), ...uncached, call(12, 0, 85 * K));
    // Neither a pause nor another model: no cause is claimed.
    expect(w).toMatchObject({ rewrites: 1, idleRewrites: 0, switchRewrites: 0 });
  });
});

describe("cache rewrites · accounting", () => {
  test("writes nothing read back are waste once, and never the rewritten ones too", () => {
    const once = waste(call(0, 0, 100 * K));
    expect(once.unreadCost).toBeCloseTo(0.125, 9);
    const twice = waste(call(0, 0, 100 * K), call(1, 0, 100 * K));
    expect(twice.rewriteCost).toBeCloseTo(0.115, 9);
    expect(twice.unreadCost).toBeCloseTo(0.125, 9);
    expect(twice.rewriteCost + twice.unreadCost).toBeLessThanOrEqual(0.25);
  });

  test("the hours carry the same waste, and the streaming path agrees", async () => {
    const events = [
      promptEvent("u1", at(0), "go"),
      call(0, 0, 100 * K),
      call(70, 0, 100 * K),
      call(71, 20 * K, 90 * K, { model: "claude-haiku-4-5" }),
    ];
    const a = analyzeSession(events, pricing);
    const total = a.cacheWaste.rewriteCost + a.cacheWaste.unreadCost;
    expect(a.usageByHour.reduce((s, u) => s + u.cacheWaste, 0)).toBeCloseTo(total, 9);
    const stream = async function* () {
      yield* events;
    };
    const s = await analyzeSessionStream(stream(), pricing, { detail: false });
    expect(s.cacheWaste).toEqual(a.cacheWaste);
    expect(s.usageByHour).toEqual(a.usageByHour);
  });

  test("the ranked list, the project, the portfolio and the session page name one figure", async () => {
    const root = mkdtempSync(join(tmpdir(), "cc-waste-"));
    const dir = join(root, "projects", "-w-app");
    mkdirSync(dir, { recursive: true });
    const sessions = {
      // An idle gap, a changed prompt, writes nothing read, and nothing wrong.
      idle: [call(0, 0, 100 * K), call(30, 0, 100 * K), call(31, 100 * K, 10 * K)],
      cold: [0, 1, 2, 3].map((m) => call(m, 0, 60 * K)),
      unread: [call(0, 0, 80 * K)],
      fine: [call(0, 0, 50 * K), call(1, 50 * K, 0)],
    };
    const page = new Map<string, number>();
    for (const [name, calls] of Object.entries(sessions)) {
      const events = [promptEvent(`u-${name}`, at(0), "go"), ...calls];
      writeFileSync(join(dir, `${name}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n"));
      const { rewriteCost, unreadCost } = analyzeSession(events, pricing).cacheWaste;
      if (rewriteCost + unreadCost > 0) page.set(`${name}.jsonl`, rewriteCost + unreadCost);
    }
    expect([...page.keys()]).toEqual(["idle.jsonl", "cold.jsonl", "unread.jsonl"]);
    const db = openDb(":memory:");
    try {
      await reindex(db, { pricing, roots: [{ path: root, slug: "w", source: "default" }] });
      const list = sessionsBySignal(db, "cache-waste");
      expect(list.rows).toHaveLength(page.size);
      for (const row of list.rows)
        expect(row.value).toBeCloseTo(page.get(row.path.slice(dir.length + 1)) ?? -1, 9);
      expect(list.total).toBeCloseTo(cacheSummary(db).waste, 9);
      expect(list.total).toBeCloseTo(cacheWasteByProject(db)[0]?.waste ?? -1, 9);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a call another file counts is followed but not charged", () => {
    const events = [
      call(0, 0, 100 * K, { id: "a" }),
      call(1, 0, 100 * K, { id: "b" }),
      call(2, 0, 100 * K, { id: "c" }),
    ];
    const mine = analyzeSession(events, pricing, { claimUsage: (key) => key === "msg_c" });
    // `c` is still a rewrite: it lost what the refused calls had cached.
    expect(mine.cacheWaste.rewrites).toBe(1);
    expect(mine.usageByHour.reduce((s, u) => s + u.apiCalls, 0)).toBe(1);
  });
});

describe("sustained-cache-rewrite", () => {
  const find = (events: SessionEvent[]) => {
    const all = buildSessionDiagnostics(analyzeSession(events, pricing));
    return all.find((d) => d.code === "sustained-cache-rewrite");
  };

  test("names the turn, the calls and the dollars", () => {
    const d = find([
      promptEvent("u1", at(0), "one"),
      call(0, 0, 100 * K),
      promptEvent("u2", at(1), "two"),
      call(1, 100 * K, 0),
      ...[2, 3, 4, 5].map((m) => call(m, 0, 100 * K)),
    ]);
    expect(d?.turnIndex).toBe(1);
    expect(d?.evidence).toBe(
      "4 calls in a row, starting in turn 2, re-wrote 400,000 already cached tokens, about $0.46 " +
        "more than reading them back. Their cache writes came to $0.50.",
    );
  });

  test("two cheap rewrites are not a pattern, and a healthy session has none", () => {
    const u = promptEvent("u1", at(0), "one");
    expect(find([u, call(0, 0, 9 * K), call(1, 0, 9 * K), call(2, 0, 9 * K)])).toBeUndefined();
    expect(find([u, ...[0, 1, 2, 3].map((i) => call(i, i * 9 * K, 9 * K))])).toBeUndefined();
  });

  test("scattered rewrites are named once they add up", () => {
    const d = find([
      promptEvent("u1", at(0), "one"),
      call(0, 0, 500 * K),
      call(1, 0, 500 * K),
      call(2, 500 * K, 0),
      call(3, 0, 500 * K),
    ]);
    expect(d?.evidence).toContain("The whole session had 2 such calls (about $1.15 extra).");
  });
});
