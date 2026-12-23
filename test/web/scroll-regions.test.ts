import { expect, test } from "bun:test";
import { type ScrollBox, updateScrollRegion } from "../../web/src/scroll-region.ts";

function box(scrollWidth: number, link = false) {
  const attributes = new Map<string, string>();
  const el: ScrollBox & { scrollWidth: number } = {
    scrollWidth,
    clientWidth: 300,
    scrollHeight: 100,
    clientHeight: 100,
    querySelector: () => (link ? {} : null),
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
  };
  return { el, attributes };
}

test("a table that scrolls is a named stop, for as long as it scrolls", () => {
  const { el, attributes } = box(500);
  updateScrollRegion(el, () => "Burn");
  expect(Object.fromEntries(attributes)).toEqual({
    tabindex: "0",
    role: "region",
    "aria-label": "Burn, scrollable",
  });
  el.scrollWidth = 300;
  updateScrollRegion(el, () => "Burn", true); // focused: not pulled away
  expect(attributes.size).toBe(3);
  updateScrollRegion(el, () => "Burn");
  expect(attributes.size).toBe(0);
  el.scrollHeight = 900; // or taller than its box
  updateScrollRegion(el, () => "Burn");
  expect(attributes.get("tabindex")).toBe("0");
});

test("no stop where nothing scrolls, or where a link inside can scroll it", () => {
  for (const { el, attributes } of [box(300), box(500, true)]) {
    updateScrollRegion(el, () => "Burn");
    expect(attributes.size).toBe(0);
  }
});
