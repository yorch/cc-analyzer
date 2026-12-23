import { describe, expect, test } from "bun:test";
import type { LiveResponse } from "../../src/core/api-types.ts";
import type { IndexStatus } from "../../src/core/index-status-types.ts";
import { createLive } from "../../web/src/live.ts";

const FRESH: IndexStatus = {
  lastRefreshedAt: "2026-07-01T00:00:00.000Z",
  ageMs: 0,
  stale: false,
  added: 0,
  changed: 0,
  deleted: 0,
};

function setup() {
  const server: LiveResponse = {
    revision: "1:1",
    lastRefreshedAt: "2026-07-01T00:00:00.000Z",
    costBasis: "api",
  };
  const seen = { status: 0, dropped: 0 };
  const clock = { now: 0 };
  const live = createLive({
    live: async () => ({ ...server }),
    status: async () => {
      seen.status++;
      return { ...FRESH, lastRefreshedAt: server.lastRefreshedAt };
    },
    onChange: () => {
      seen.dropped++;
    },
    now: () => clock.now,
  });
  return { server, seen, clock, live };
}

describe("an open page and changes made elsewhere", () => {
  test("the first answer is the baseline, not a change", async () => {
    const { server, seen, live } = setup();
    server.costBasis = "subscription";
    await live.check(60_000);
    expect(live.get()).toMatchObject({ costBasis: "subscription", epoch: 0 });
    expect(live.get().status?.stale).toBe(false);
    expect(seen).toEqual({ status: 1, dropped: 0 });
  });

  test("a reindex drops cached payloads, moves the epoch and refreshes the staleness", async () => {
    const { server, seen, live } = setup();
    await live.check(60_000);
    server.revision = "2:9";
    server.lastRefreshedAt = "2026-07-02T00:00:00.000Z";
    await live.check(60_000);
    expect(live.get().epoch).toBe(1);
    expect(live.get().status?.lastRefreshedAt).toBe("2026-07-02T00:00:00.000Z");
    expect(seen).toEqual({ status: 2, dropped: 1 });
  });

  test("an index run that found nothing new refreshes only the staleness", async () => {
    const { server, seen, live } = setup();
    await live.check(60_000);
    server.lastRefreshedAt = "2026-07-02T00:00:00.000Z";
    await live.check(60_000);
    expect(live.get().epoch).toBe(0);
    expect(seen).toEqual({ status: 2, dropped: 0 });
  });

  test("the full comparison runs only when the last one is old enough", async () => {
    const { seen, clock, live } = setup();
    await live.check(60_000);
    clock.now = 59_999;
    await live.check(60_000);
    expect(seen.status).toBe(1);
    clock.now = 60_000;
    await live.check(60_000);
    expect(seen.status).toBe(2);
  });

  test("a basis changed on the command line refreshes what is on screen", async () => {
    const { server, live } = setup();
    await live.check(60_000);
    server.costBasis = "subscription";
    await live.check(60_000);
    expect(live.get()).toMatchObject({ costBasis: "subscription", epoch: 1 });
  });

  test("an answer from before a save does not undo it", async () => {
    let answer: (r: LiveResponse) => void = () => {};
    const live = createLive({
      live: () => new Promise((resolve) => (answer = resolve)),
      status: async () => FRESH,
      onChange() {},
    });
    const running = live.check(0);
    live.basisSaved("subscription");
    answer({ revision: "1:1", lastRefreshedAt: null, costBasis: "api" });
    await running;
    expect(live.get().costBasis).toBe("subscription");
  });

  test("an unreachable server changes nothing; its first answer is a change, once", async () => {
    let down = true;
    const live = createLive({
      live: async () => {
        if (down) throw new Error("down");
        return { revision: "1:1", lastRefreshedAt: null, costBasis: "subscription" };
      },
      status: async () => FRESH,
      onChange() {},
    });
    await live.check(0);
    expect(live.get()).toEqual({ costBasis: "api", status: null, epoch: 0 });
    down = false;
    await live.check(0);
    // The same index as before: only the epoch makes a page with an error ask again.
    expect(live.get()).toMatchObject({ costBasis: "subscription", epoch: 1 });
    await live.check(0);
    expect(live.get().epoch).toBe(1);
  });
});
