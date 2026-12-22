import { describe, expect, test } from "bun:test";
import { linePath } from "../../web/src/chart-path.ts";
import { type LaneCall, mergeLaneDots } from "../../web/src/timeline-dots.ts";

describe("linePath", () => {
  const at = (v: number) => v;
  test("joins consecutive values", () => {
    expect(linePath([1, 2], at, at)).toBe("M 0.0,1.0 L 1.0,2.0");
  });
  test("lifts the pen over a period with nothing to measure", () => {
    expect(linePath([1, null, null, 4, 5], at, at)).toBe("M 0.0,1.0 M 3.0,4.0 L 4.0,5.0");
  });
});

describe("mergeLaneDots", () => {
  const call = (x: number, over: Partial<LaneCall> = {}): LaneCall => ({
    x,
    cost: 1,
    sidechain: false,
    error: false,
    ...over,
  });
  test("bounds the dots of a huge turn and keeps every call and dollar", () => {
    const calls = Array.from({ length: 10_000 }, (_, i) => call(i / 100));
    const dots = mergeLaneDots(calls, 2);
    expect(dots.length).toBeLessThanOrEqual(51);
    expect(dots.reduce((n, d) => n + d.calls, 0)).toBe(10_000);
    expect(dots.reduce((n, d) => n + d.cost, 0)).toBe(10_000);
  });
  test("never folds an error or a subagent call into an ordinary one", () => {
    const dots = mergeLaneDots(
      [call(0), call(0.1, { error: true }), call(0.2, { sidechain: true }), call(0.3)],
      2,
    );
    expect(dots.map((d) => [d.calls, d.error, d.sidechain])).toEqual([
      [2, false, false],
      [1, true, false],
      [1, false, true],
    ]);
  });
  test("keeps separate dots apart", () => {
    expect(mergeLaneDots([call(0), call(5)], 2)).toHaveLength(2);
  });
});
