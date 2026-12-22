import { describe, expect, test } from "bun:test";
import {
  cells,
  fitHints,
  padCells,
  truncate,
  truncateLabel,
  truncateStart,
  wrapText,
} from "../../src/tui/text.ts";

describe("truncate", () => {
  test("measures terminal cells, not characters", () => {
    const title = "日本語のとても長いタイトルです";
    const cut = truncate(title, 11);
    expect(cut).toBe("日本語のと…");
    expect(cells(cut)).toBeLessThanOrEqual(11);
    expect(truncate("plain title", 11)).toBe("plain title");
    expect(truncate("plain title", 6)).toBe("plain…");
  });

  test("never splits a surrogate pair or a joined emoji", () => {
    for (let w = 1; w < 12; w++) {
      const cut = truncate("a👨‍👩‍👧b🎉c🎉d", w);
      expect(cut.isWellFormed()).toBe(true);
      expect(cells(cut)).toBeLessThanOrEqual(w);
      expect(cut.replace("👨‍👩‍👧", "")).not.toContain("\u200d");
    }
  });

  test("a path keeps its leaf, any other label its start", () => {
    expect(truncateLabel("/home/dev/platform/billing [work]", 20)).toBe(
      "…form/billing [work]".slice(-20),
    );
    expect(truncateLabel("C:\\dev\\platform\\billing", 9)).toBe("…\\billing");
    expect(truncateLabel("Company platform", 8)).toBe("Company…");
    expect(truncateStart("/a/日本語", 6)).toBe("…本語");
  });

  test("padCells pads by width", () => {
    expect(padCells("日本", 6)).toBe("日本  ");
    expect(padCells("toolong", 3)).toBe("toolong");
  });
});

describe("wrapText", () => {
  test("breaks at spaces and hard-breaks words wider than the line", () => {
    expect(wrapText("one two three", 7)).toEqual(["one two", "three"]);
    expect(wrapText("abcdefgh ij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrapText("日本語日本", 4)).toEqual(["日本", "語日", "本"]);
  });

  test("keeps empty lines and indentation, and expands tabs", () => {
    expect(wrapText('{\n\t"a": 1\n\n}', 20)).toEqual(["{", '  "a": 1', "", "}"]);
    expect(wrapText("", 10)).toEqual([""]);
  });

  test("loses no text and never exceeds the width", () => {
    const text = "Context growth attributes each prompt-side increase 日本語 to the steps ".repeat(
      5,
    );
    for (const width of [1, 2, 7, 20, 58]) {
      const lines = wrapText(text, width);
      expect(lines.join("").replace(/\s/g, "")).toBe(text.replace(/\s/g, ""));
      // One wide character cannot fit one cell; everything else must fit.
      for (const line of lines) expect(cells(line)).toBeLessThanOrEqual(Math.max(2, width));
    }
  });
});

describe("wrapText on one long word", () => {
  test("keeps wide and joined characters whole", () => {
    const text = "a👨‍👩‍👧b日本e\u0301語🎉".repeat(40);
    for (const width of [2, 3, 7, 20]) {
      const lines = wrapText(text, width);
      expect(lines.join("")).toBe(text);
      for (const line of lines) {
        expect(cells(line)).toBeLessThanOrEqual(width);
        expect(line).not.toMatch(/^[\u200d\u0301]|\u200d$/);
      }
    }
  });

  test("takes time in proportion to its length", () => {
    const word = "QUJD".repeat(128 * 1024); // was minutes at 512 KB, is a fraction of a second
    const from = performance.now();
    expect(wrapText(word, 78)).toHaveLength(Math.ceil(word.length / 78));
    expect(performance.now() - from).toBeLessThan(3000);
  });
});

describe("fitHints", () => {
  const hints = "type filter · tab sort · ↵ open · esc back · / search";

  test("drops ctrl-c first, then the least important hints, never help or esc", () => {
    expect(fitHints(hints, 200)).toEqual({ hints, quit: true });
    expect(fitHints(hints, cells(hints) + 9)).toEqual({ hints, quit: false });
    expect(fitHints(hints, 48).hints).toBe("type filter · tab sort · esc back");
    expect(fitHints(hints, 24).hints).toBe("esc back");
  });
});
