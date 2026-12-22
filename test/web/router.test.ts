import { describe, expect, test } from "bun:test";
import { nextHash, paramAddsHistory, resolveHashParam } from "../../web/src/hash-param.ts";

const VIEWS = ["tools", "agents", "compactions"] as const;

describe("resolveHashParam", () => {
  test("reads a permitted value", () => {
    expect(resolveHashParam("#/tools?view=agents", "view", "tools", VIEWS)).toBe("agents");
  });
  test("falls back when absent, disallowed, or without a query", () => {
    expect(resolveHashParam("#/tools", "view", "tools", VIEWS)).toBe("tools");
    expect(resolveHashParam("#/tools?view=nope", "view", "tools", VIEWS)).toBe("tools");
    expect(resolveHashParam("#/tools?q=x", "view", "tools", VIEWS)).toBe("tools");
  });
  test("is independent of the allowed array's identity", () => {
    const a = resolveHashParam("#/t?view=agents", "view", "tools", [...VIEWS]);
    const b = resolveHashParam("#/t?view=agents", "view", "tools", [...VIEWS]);
    expect(a).toBe(b);
  });
  test("without an allow-list any value passes; picks the right key", () => {
    expect(resolveHashParam<string>("#/p?q=hi&view=x", "q", "")).toBe("hi");
  });
});

describe("nextHash", () => {
  test("writes a hash route when the URL has no hash yet (the URL `serve` prints)", () => {
    expect(nextHash("", "search", "auth", "")).toBe("#/?search=auth");
  });
  test("treats a non-path fragment as the dashboard", () => {
    expect(nextHash("#main-content", "search", "a", "")).toBe("#/?search=a");
  });
  test("keeps the route and the other params", () => {
    expect(nextHash("#/tools?q=x", "view", "agents", "tools")).toBe("#/tools?q=x&view=agents");
  });
  test("drops a param set back to its fallback", () => {
    expect(nextHash("#/tools?view=agents", "view", "tools", "tools")).toBe("#/tools");
  });
  test("round-trips through resolveHashParam", () => {
    const hash = nextHash("", "search", "a&b=c d", "");
    expect(resolveHashParam<string>(hash, "search", "")).toBe("a&b=c d");
  });
});

test("only section params add a history entry", () => {
  expect(["tab", "view"].every(paramAddsHistory)).toBe(true);
  expect(["q", "search", "burn", "turnOrder"].some(paramAddsHistory)).toBe(false);
});
