import { describe, expect, test } from "bun:test";
import { nextTip, type Tip, type TipEvent } from "../../web/src/chart-pin.ts";

type At = { i: number };
const same = (a: At, b: At) => a.i === b.i;

/** Fold events the way React folds functional updates: no render between them. */
const run = (events: TipEvent<At>[], from: Tip<At> | null = null, follow = false) =>
  events.reduce<Tip<At> | null>((tip, event) => nextTip(tip, event, same, follow), from);

/** What a touch tap delivers, in order: the pointer leaves before the click. */
const touchTap = (i: number): TipEvent<At>[] => [
  { type: "move", at: { i } },
  { type: "leave" },
  { type: "tap", at: { i } },
];
const pinnedAt = (i: number) => ({ i, pinned: true });

describe("nextTip", () => {
  test("a touch tap pins the tapped point", () => {
    expect(run(touchTap(3))).toEqual(pinnedAt(3));
  });

  test("a mouse click on a hovered point pins it", () => {
    expect(
      run([
        { type: "move", at: { i: 2 } },
        { type: "tap", at: { i: 2 } },
      ]),
    ).toEqual(pinnedAt(2));
  });

  test("a second tap elsewhere moves the pin", () => {
    expect(run([...touchTap(3), ...touchTap(7)])).toEqual(pinnedAt(7));
  });

  test("a second tap on the same point releases it", () => {
    expect(run([...touchTap(3), ...touchTap(3)])).toBeNull();
    expect(run([...touchTap(3), ...touchTap(3), ...touchTap(3)])).toEqual(pinnedAt(3));
  });

  test("a pinned tooltip ignores the pointer", () => {
    expect(run([{ type: "move", at: { i: 9 } }, { type: "leave" }], pinnedAt(1))).toEqual(
      pinnedAt(1),
    );
  });

  test("hover follows the pointer and ends when it leaves", () => {
    expect(run([{ type: "move", at: { i: 4 } }])).toEqual({ i: 4, pinned: false });
    expect(run([{ type: "move", at: { i: 4 } }, { type: "leave" }])).toBeNull();
  });

  test("dismiss and a tap on nothing clear a pin", () => {
    expect(run([{ type: "dismiss" }], pinnedAt(1))).toBeNull();
    expect(run([{ type: "tap", at: undefined }], pinnedAt(1))).toBeNull();
  });

  test("a move within one point keeps the state object unless the tooltip follows", () => {
    const tip = run([{ type: "move", at: { i: 4 } }]);
    expect(run([{ type: "move", at: { i: 4 } }], tip)).toBe(tip);
    expect(run([{ type: "move", at: { i: 4 } }], tip, true)).not.toBe(tip);
  });
});
