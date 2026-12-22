import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../src/core/db.ts";
import { inspectIndexStatus } from "../../src/core/index-status.ts";
import { reindex } from "../../src/core/indexer.ts";
import type { PricingTable } from "../../src/core/pricing.ts";
import { portfolioSummary } from "../../src/core/stats.ts";
import { type TempClaudeDir, tempClaudeDir } from "../helpers/claude-dir.ts";
import { flatPricing } from "../helpers/pricing.ts";

/** A rate card charging `usd` per million output tokens and nothing else. */
const output = (usd: number) => ({
  ...flatPricing,
  inputCostPerToken: 0,
  outputCostPerToken: usd / 1_000_000,
});

describe("re-pricing indexed sessions", () => {
  let claude: TempClaudeDir;
  let db: Database;

  beforeEach(() => {
    claude = tempClaudeDir("cc-repricing");
    db = openDb(":memory:");
    mkdirSync(join(claude.dir, "projects", "proj"), { recursive: true });
    for (const [id, model] of [
      ["exact", "claude-opus-5"],
      ["guessed", "claude-opus-9"],
      ["unpriced", "claude-saga-1"],
    ]) {
      writeFileSync(
        join(claude.dir, "projects", "proj", `${id}.jsonl`),
        `${JSON.stringify({
          type: "assistant",
          uuid: id,
          sessionId: id,
          timestamp: "2026-07-23T10:00:00.000Z",
          message: {
            id: `msg_${id}`,
            model,
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 0, output_tokens: 1_000_000 },
          },
        })}\n`,
      );
    }
  });
  afterEach(() => {
    db.close();
    claude.cleanup();
  });

  const costs = () =>
    Object.fromEntries(
      (
        db.query("SELECT session_id AS id, cost_total AS cost FROM sessions").all() as {
          id: string;
          cost: number;
        }[]
      ).map((r) => [r.id, r.cost]),
    );
  const changed = async (pricing: PricingTable) =>
    (await inspectIndexStatus(db, Date.now(), undefined, pricing)).changed;

  test("prices published later reach estimated and unpriced rows, and only those", async () => {
    const old: PricingTable = { "claude-opus-5": output(25) };
    await reindex(db, { pricing: old });
    expect(costs()).toEqual({ exact: 25, guessed: 25, unpriced: 0 });
    expect(portfolioSummary(db)).toMatchObject({
      estimatedShare: 0.5,
      unpriced: [{ model: "claude-saga-1", tokens: 1_000_000 }],
    });
    // Nothing resolves better under the same table: no work, no loop.
    expect(await changed(old)).toBe(0);
    expect(await reindex(db, { pricing: old })).toMatchObject({ indexed: 0 });

    // Everything has a price now, and the exactly priced model's changed too.
    const now: PricingTable = {
      "claude-opus-5": output(5),
      "claude-opus-9": output(30),
      "claude-saga-1": output(7),
    };
    expect(await changed(now)).toBe(2);
    expect(await reindex(db, { pricing: now })).toMatchObject({ indexed: 2, skipped: 1 });
    expect(costs()).toEqual({ exact: 25, guessed: 30, unpriced: 7 });
    expect(portfolioSummary(db)).toMatchObject({ estimatedShare: 0, unpriced: [] });
    expect(await changed(now)).toBe(0);

    await reindex(db, { pricing: now, rebuild: true });
    expect(costs().exact).toBe(5);
  });

  test("a table that knows less never re-prices a row downward", async () => {
    await reindex(db, { pricing: { "claude-opus-5": output(25), "claude-opus-9": output(30) } });
    const less: PricingTable = { "claude-opus-5": output(25) };
    expect(await changed(less)).toBe(0);
    await reindex(db, { pricing: less });
    expect(costs().guessed).toBe(30);
  });
});
