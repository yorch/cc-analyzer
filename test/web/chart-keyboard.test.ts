import { describe, expect, test } from "bun:test";
import { stepCell } from "../../web/src/cell-step.ts";
import { pan, zoomIn } from "../../web/src/zoom-window.ts";

describe("stepCell", () => {
  // Three weeks, the newest only two days old.
  const rowsIn = (col: number) => (col === 2 ? 2 : 7);
  const step = (col: number, row: number, key: string) => stepCell({ col, row }, key, 3, rowsIn);
  test("arrows move one cell and stop at the edges", () => {
    expect(step(1, 3, "ArrowLeft")).toEqual({ col: 0, row: 3 });
    expect(step(0, 3, "ArrowLeft")).toEqual({ col: 0, row: 3 });
    expect(step(1, 6, "ArrowDown")).toEqual({ col: 1, row: 6 });
    expect(step(1, 0, "ArrowUp")).toEqual({ col: 1, row: 0 });
  });
  test("a short column takes its last cell", () => {
    expect(step(1, 5, "ArrowRight")).toEqual({ col: 2, row: 1 });
    expect(step(0, 5, "End")).toEqual({ col: 2, row: 1 });
    expect(step(2, 1, "ArrowDown")).toEqual({ col: 2, row: 1 });
    expect(step(2, 1, "Home")).toEqual({ col: 0, row: 1 });
  });
  test("other keys stay with the page", () => {
    expect(step(1, 1, "Tab")).toBeNull();
    expect(step(1, 1, " ")).toBeNull();
  });
});

describe("zoom buttons", () => {
  test("halve the window around its middle or a pinned point", () => {
    expect(zoomIn([0, 24])).toEqual([6, 18]);
    expect(zoomIn([0, 24], 0)).toEqual([0, 12]);
    expect(zoomIn([0, 24], 24)).toEqual([12, 24]);
  });
  test("end at two neighbouring points", () => {
    let view = zoomIn([0, 24]);
    for (let i = 0; i < 10; i++) view = zoomIn(view);
    expect(view[1] - view[0]).toBe(1);
    expect(zoomIn(view)).toEqual(view);
  });
  test("move by half a window, inside the series, keeping its size", () => {
    expect(pan([6, 18], 1, 25)).toEqual([12, 24]);
    expect(pan([12, 24], 1, 25)).toEqual([12, 24]);
    expect(pan([6, 18], -1, 25)).toEqual([0, 12]);
    expect(pan([3, 4], 1, 25)).toEqual([4, 5]);
  });
});
