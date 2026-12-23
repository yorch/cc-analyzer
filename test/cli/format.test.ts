import { describe, expect, test } from "bun:test";
import {
  formatCount,
  formatTokens,
  formatUSD,
  pctFloor,
  pctParsed,
  table,
  truncate,
} from "../../src/cli/format.ts";
import { pctUnparsed } from "../../src/core/format-shared.ts";

describe("formatTokens", () => {
  test("shows io only when there is no cache", () => {
    expect(formatTokens(213_000_000, 0)).toBe("213.0M");
  });
  test("appends a cache annotation when present", () => {
    expect(formatTokens(213_000_000, 52_000_000_000)).toBe("213.0M +52.00B cache");
  });
  test("handles small counts", () => {
    expect(formatTokens(123, 10_000)).toBe("123 +10.0k cache");
  });
});

describe("formatUSD edge cases", () => {
  test("negative amounts keep the sign in front of the dollar", () => {
    expect(formatUSD(-1.5)).toBe("-$1.50");
    expect(formatUSD(-0.001)).toBe("-$0.0010");
  });
  test("non-finite values render as a dash", () => {
    expect(formatUSD(Number.NaN)).toBe("-");
    expect(formatUSD(Number.POSITIVE_INFINITY)).toBe("-");
  });
});

describe("formatCount rounding boundaries", () => {
  test("promotes to the next unit instead of printing 1000.0k", () => {
    expect(formatCount(999_960)).toBe("1.0M");
    expect(formatCount(999_960_000)).toBe("1.00B");
  });
  test("non-finite values render as a dash", () => {
    expect(formatCount(Number.NaN)).toBe("-");
  });
});

describe("table alignment", () => {
  test("right-aligns selected numeric columns", () => {
    expect(
      table(
        ["name", "cost"],
        [
          ["alpha", "$2.00"],
          ["b", "$12.00"],
        ],
        { align: ["left", "right"] },
      ),
    ).toBe("name     cost\n-----  ------\nalpha   $2.00\nb      $12.00");
  });
});

describe("wide and hostile text", () => {
  test("columns line up by terminal width, not string length", () => {
    const lines = table(
      ["name", "n"],
      [
        ["日本語", "1"],
        ["ab🎉", "2"],
        ["plain", "3"],
      ],
    ).split("\n");
    const columns = lines.map((l) => Bun.stringWidth(l.replace(/\S+$/, "")));
    expect(new Set(columns).size).toBe(1);
  });
  test("truncate counts columns and never splits a character", () => {
    expect(truncate("ab🎉cd", 4)).toBe("ab…");
    expect(truncate("ab🎉cd", 5)).toBe("ab🎉…");
    expect(truncate("日本語", 6)).toBe("日本語");
  });
  test("a cell or title cannot carry escapes or forge a row", () => {
    expect(table(["t"], [["a\u001b[2J\r\nb"]])).toBe("t\n---\na b");
    expect(truncate("a\u001b]0;x\u0007\rb", 10)).toBe("a b");
  });
});

test("parsed and unparsed shares round as one pair", () => {
  expect([pctParsed(3 / 17_800), pctUnparsed(3 / 17_800)]).toEqual(["99.98%", "0.02%"]);
  expect([pctParsed(0), pctUnparsed(0)]).toEqual(["100%", "0.00%"]);
});

test("pctFloor never claims 100% for less than all of it", () => {
  expect(pctFloor(1 - 3 / 17_800, 2)).toBe("99.98%");
  expect(pctFloor(0.999999, 2)).toBe("99.99%");
  expect(pctFloor(1, 2)).toBe("100%");
  expect(pctFloor(0.57, 2)).toBe("57.00%");
});
