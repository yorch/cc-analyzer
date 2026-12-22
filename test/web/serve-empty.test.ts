import { expect, test } from "bun:test";
import { noSessionsMessage } from "../../src/web/server.ts";

test("an empty portfolio names the directories searched and the way out", () => {
  const text = noSessionsMessage([{ path: "/a/.claude" }, { path: "/b/.claude" }]);
  expect(text).toContain("/a/.claude");
  expect(text).toContain("/b/.claude");
  expect(text).toContain("cc-analyzer claude-dir set <path>");
});
