import { expect, test } from "bun:test";
import { calendarDays, shiftDay } from "../../src/core/stats-types.ts";
import { modelMixData } from "../../web/src/model-mix.ts";

test("every day the chart draws has its row, whatever the span", () => {
  const rows = [
    { day: "2026-01-01", model: "a", cost: 3 },
    { day: "2026-01-01", model: "b", cost: 1 },
    { day: "2026-06-24", model: "a", cost: 22.62 },
    { day: "2026-06-25", model: "b", cost: 3.46 },
  ];
  const { days, bands, total } = modelMixData(rows);
  expect(days.map((d) => d.day)).toEqual(calendarDays("2026-01-01", "2026-06-25"));
  expect(bands.map((b) => b.name)).toEqual(["a", "b"]);
  expect(days.at(-2)).toEqual({ day: "2026-06-24", costs: [22.62, 0], total: 22.62, used: true });
  expect(days[1]).toEqual({ day: "2026-01-02", costs: [0, 0], total: 0, used: false });
  expect(total).toBeCloseTo(30.08);
});

test("the smallest models share the last band, and none of their cost is lost", () => {
  const rows = Array.from({ length: 9 }, (_, i) => ({
    day: shiftDay("2026-01-01", i),
    model: `m${i}`,
    cost: 10 - i,
  }));
  const { bands, days, other, total } = modelMixData(rows);
  expect(bands).toHaveLength(7);
  expect(other).toEqual({ name: "other (3 models)", models: ["m6", "m7", "m8"] });
  expect(bands.at(-1)?.total).toBe(4 + 3 + 2);
  expect(days.at(-1)?.costs.at(-1)).toBe(2);
  expect(total).toBe(54);
});
