import { describe, expect, test } from "bun:test";
import {
  clampWindow,
  restoredWindow,
  showEarlier,
  showLater,
  TRANSCRIPT_PAGE,
  windowAt,
} from "../../web/src/transcript-window.ts";

describe("transcript window", () => {
  test("a jump mounts one page that begins with the target", () => {
    // Everything before the target used to be mounted too: 11,000 items here.
    expect(clampWindow(windowAt(11_000), 22_800)).toEqual({
      from: 11_000,
      to: 11_000 + TRANSCRIPT_PAGE,
    });
    expect(clampWindow(windowAt(22_790), 22_800)).toEqual({ from: 22_790, to: 22_800 });
  });

  test("it grows both ways and stops at the ends", () => {
    let w = windowAt(250);
    w = showEarlier(w);
    expect(w).toEqual({ from: 50, to: 450 });
    expect(showEarlier(w)).toEqual({ from: 0, to: 450 });
    expect(clampWindow(showLater(w), 500)).toEqual({ from: 50, to: 500 });
  });

  test("a history entry without a window, or one past the end, shows the first page", () => {
    expect(restoredWindow(0, 0)).toEqual(windowAt(0));
    expect(restoredWindow(50, 450)).toEqual({ from: 50, to: 450 });
    expect(clampWindow({ from: 900, to: 1100 }, 30)).toEqual({ from: 0, to: 30 });
    expect(clampWindow(windowAt(0), 0)).toEqual({ from: 0, to: 0 });
  });
});
