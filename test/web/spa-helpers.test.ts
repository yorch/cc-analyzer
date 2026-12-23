import { describe, expect, test } from "bun:test";
import { ApiError, errorText, reachable, UNREACHABLE } from "../../web/src/api-error.ts";
import { distinctTails } from "../../web/src/format.ts";
import { sessionProjectRow } from "../../web/src/project-label.ts";
import { sessionRefFromInput, sessionRefOf } from "../../web/src/session-ref.ts";
import { firstSortDir } from "../../web/src/useSort.ts";

describe("ApiError", () => {
  test("reads as the server's own sentence", () => {
    const err = new ApiError(500, "/api/export", { error: "zip not available on server" });
    expect(errorText(err)).toBe("zip not available on server");
  });
  test("falls back to status and URL without a usable body", () => {
    for (const body of [undefined, null, "x", {}, { error: "" }, { error: 3 }])
      expect(new ApiError(404, "/api/x", body).message).toBe("404 /api/x");
  });
});

describe("a server that is gone", () => {
  test("is said in words, whether the browser or a proxy noticed", async () => {
    const dropped = await reachable(Promise.reject(new TypeError("Failed to fetch"))).catch(String);
    expect(dropped).toContain(UNREACHABLE);
    expect(new ApiError(502, "/api/trends", undefined).message).toBe(`${UNREACHABLE} (502)`);
    // The server's own 503 (no `claude` here) keeps its sentence.
    expect(new ApiError(503, "/x", { error: "not found" }).message).toBe("not found");
  });
  test("a request the page gave up on is not one", async () => {
    const aborted = new DOMException("aborted", "AbortError");
    expect(await reachable(Promise.reject(aborted)).catch((e) => e)).toBe(aborted);
  });
});

describe("session references", () => {
  test("prefers the unique ref over a session id several files can share", () => {
    expect(sessionRefOf({ ref: "b", sessionId: "a" })).toBe("b");
    expect(sessionRefOf({ sessionId: "a" })).toBe("a");
    expect(sessionRefOf({ sessionId: null })).toBeNull();
  });
  test("accepts an id or a transcript path", () => {
    expect(sessionRefFromInput("  abc-1 ")).toBe("abc-1");
    expect(sessionRefFromInput("/home/a/.claude/projects/-p/abc-1.jsonl")).toBe("abc-1");
    expect(sessionRefFromInput('"C:\\Users\\a\\projects\\p\\abc-1.jsonl"')).toBe("abc-1");
    expect(sessionRefFromInput("abc-1.jsonl")).toBe("abc-1");
    expect(sessionRefFromInput("/p/-p/abc-1/subagents/agent-7.jsonl")).toBe("abc-1");
    expect(sessionRefFromInput("   ")).toBe("");
  });
  test("a search hit's root comes from its transcript path", () => {
    expect(
      sessionProjectRow({
        path: "/w/.claude/projects/-code-app/s.jsonl",
        projectPath: "/code/app",
      }),
    ).toEqual({ projectPath: "/code/app", projectId: "-code-app", claudeDir: "/w/.claude" });
  });
});

test("first sort direction: names ascend, numbers and dates descend", () => {
  expect(firstSortDir(["", "beta", "alpha"])).toBe("asc");
  expect(firstSortDir([3, 1])).toBe("desc");
  expect(firstSortDir(["", "2026-01-02T03:04:05Z"])).toBe("desc");
  expect(firstSortDir([])).toBe("desc");
});

test("distinctTails lengthens only the paths that would read the same", () => {
  expect(
    distinctTails(["/c/web/src/api.ts", "/c/server/src/api.ts", "/c/lib/util/fmt.ts"]),
  ).toEqual(["…/web/src/api.ts", "…/server/src/api.ts", "…/util/fmt.ts"]);
  expect(distinctTails(["/a.ts", "/x/y/z.ts", "/y/z.ts"])).toEqual([
    "/a.ts",
    "/x/y/z.ts",
    "/y/z.ts",
  ]);
});
