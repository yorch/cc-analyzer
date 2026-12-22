import { afterEach, describe, expect, test } from "bun:test";
import { CACHE_TTL_MS, cachedFetch, invalidate, invalidateAll, peek } from "../../web/src/cache.ts";

const realNow = Date.now;
afterEach(() => {
  Date.now = realNow;
  invalidateAll();
});

/** A request the test settles by hand. */
function deferred() {
  let resolve!: (v: string) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SPA payload cache", () => {
  test("concurrent callers share one request, served until the TTL passes", async () => {
    let calls = 0;
    const fetch = async () => `v${++calls}`;
    const both = await Promise.all([cachedFetch("k", fetch), cachedFetch("k", fetch)]);
    expect(both).toEqual(["v1", "v1"]);
    expect(peek<string>("k")).toBe("v1");
    Date.now = () => realNow() + CACHE_TTL_MS + 1;
    expect(peek<string>("k")).toBeUndefined();
    expect(await cachedFetch("k", fetch)).toBe("v2");
  });

  test("a failure is not cached", async () => {
    await expect(cachedFetch("k", () => Promise.reject(new Error("down")))).rejects.toThrow("down");
    expect(await cachedFetch("k", async () => "up")).toBe("up");
  });

  test("a request in flight at invalidation cannot write its stale result back", async () => {
    const old = deferred();
    const pending = cachedFetch("k", () => old.promise);
    invalidate("k");
    old.resolve("stale");
    expect(await pending).toBe("stale");
    expect(peek<string>("k")).toBeUndefined();
  });
});
