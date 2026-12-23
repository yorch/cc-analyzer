import { expect, test } from "bun:test";
import { pageTitle, tabTitle } from "../../web/src/page-title.ts";

test("a page is named after what it shows, most specific part first", () => {
  expect(pageTitle("Fix login", tabTitle("charts"), "Session")).toBe(
    "Fix login · Charts · Session · cc-analyzer",
  );
  // Nothing loaded yet, or nothing to name it after.
  expect(pageTitle(null, undefined, "", "Session")).toBe("Session · cc-analyzer");
  expect(pageTitle()).toBe("cc-analyzer");
});

test("text from a transcript is one plain line of bounded length", () => {
  expect(pageTitle("a\x1b]0;owned\x07b\r\nc\u202ed\u0000\u2066e")).toBe("ab cde · cc-analyzer");
  const long = pageTitle("😀".repeat(500));
  expect([...long].length).toBeLessThan(80);
  expect(long).toMatch(/^(😀)+… · cc-analyzer$/u);
});
