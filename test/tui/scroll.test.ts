import { describe, expect, test } from "bun:test";
import {
  clampItemWindow,
  clampWindow,
  itemStarts,
  scrollOffset,
  stepItem,
} from "../../src/tui/scroll.ts";

describe("scrollOffset", () => {
  const size = 5;

  test("cursor inside the window leaves the offset unchanged", () => {
    expect(scrollOffset(3, 0, size)).toBe(0);
    expect(scrollOffset(4, 0, size)).toBe(0); // last visible row (offset+size-1)
  });

  test("cursor past the bottom edge scrolls down by one", () => {
    expect(scrollOffset(5, 0, size)).toBe(1); // next − size + 1
    expect(scrollOffset(9, 3, size)).toBe(5);
  });

  test("cursor above the top edge scrolls up to the cursor", () => {
    expect(scrollOffset(2, 5, size)).toBe(2);
    expect(scrollOffset(0, 3, size)).toBe(0);
  });

  test("jumping to the last row shows a full trailing window", () => {
    // total = 20, jump cursor to 19 from the top → window ends at 19
    expect(scrollOffset(19, 0, size)).toBe(15); // 19 − 5 + 1
  });

  test("jumping to the top row resets the offset to 0", () => {
    expect(scrollOffset(0, 15, size)).toBe(0);
  });
});

describe("clampWindow", () => {
  test("a window that shrank follows the cursor", () => {
    expect(clampWindow(40, 20, 7, 90)).toEqual({ cursor: 40, offset: 34 });
    expect(clampWindow(40, 20, 30, 90)).toEqual({ cursor: 40, offset: 20 });
  });

  test("a list that shrank keeps the cursor and window inside it", () => {
    expect(clampWindow(40, 30, 10, 12)).toEqual({ cursor: 11, offset: 2 });
    expect(clampWindow(3, 2, 10, 0)).toEqual({ cursor: 0, offset: 0 });
  });
});

describe("item windows (items of varying height)", () => {
  const starts = itemStarts([1, 1, 10, 1, 1]); // rows 0, 1, 2-11, 12, 13
  const size = 4;

  test("starts are prefix sums with the total last", () => {
    expect(starts).toEqual([0, 1, 2, 12, 13, 14]);
  });

  test("stepping reads through a tall item before leaving it", () => {
    let w = { cursor: 1, offset: 0 };
    const offsets: number[] = [];
    while (w.cursor < 3) {
      w = stepItem(w, starts, size, 1);
      if (w.cursor === 2) offsets.push(w.offset);
    }
    expect(offsets).toEqual([2, 3, 4, 5, 6, 7, 8]); // top first, ending on its last row
    expect(w).toEqual({ cursor: 3, offset: 9 });
    w = stepItem(w, starts, size, -1);
    expect(w).toEqual({ cursor: 2, offset: 8 });
  });

  test("the cursor's item is always visible, whatever the offset was", () => {
    for (let cursor = 0; cursor < 5; cursor++)
      for (const offset of [0, 5, 50]) {
        const w = clampItemWindow({ cursor, offset }, starts, size);
        const top = starts[cursor] ?? 0;
        const end = starts[cursor + 1] ?? 0;
        expect(top < w.offset + size && end > w.offset).toBe(true);
        expect(w.offset).toBeLessThanOrEqual(14 - size);
      }
  });

  test("an empty list is harmless", () => {
    expect(stepItem({ cursor: 0, offset: 0 }, itemStarts([]), size, 1)).toEqual({
      cursor: 0,
      offset: 0,
    });
  });
});
