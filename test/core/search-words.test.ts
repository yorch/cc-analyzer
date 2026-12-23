import { describe, expect, test } from "bun:test";
import { matchesQuery } from "../../src/core/search-words.ts";

describe("matchesQuery", () => {
  test("needs every word, in any order, and ignores case", () => {
    expect(matchesQuery("MANY number", "bulkmatch number 7 in many")).toBe(true);
    expect(matchesQuery("many other", "bulkmatch number 7 in many")).toBe(false);
    expect(matchesQuery("  ", "anything")).toBe(true);
  });

  test("ignores the invisible joiners on both sides", () => {
    const joined = "می\u200cخواهم این";
    const plain = "میخواهم این";
    expect(matchesQuery(plain, joined)).toBe(true);
    expect(matchesQuery(joined, plain)).toBe(true);
    expect(matchesQuery("👨👩", "family 👨\u200d👩\u200d👧")).toBe(true);
  });
});
