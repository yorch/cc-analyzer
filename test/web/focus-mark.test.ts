import { afterEach, expect, test } from "bun:test";

// By variable path, so the DOM-free root typecheck does not read a browser module.
const { markFocus } = await import(`${"../../web/src"}/focus-mark.ts`);

const page = globalThis as { document?: unknown };
afterEach(() => {
  delete page.document;
});

/** Just enough of an element for the mark: where it is, and what it says. */
const element = (tagName: string, textContent: string, up: Record<string, unknown> = {}) => ({
  tagName,
  textContent,
  id: "",
  getAttribute: () => null,
  closest: (selector: string) => up[selector] ?? null,
});

test("a link followed from a tooltip leaves the focus with its grid, which is still there on Back", () => {
  const grid = element("svg", "JanFebMar");
  const tip = { parentElement: { querySelector: () => grid } };
  const link = element("A", "show sessions", { ".chart-tip": tip });
  page.document = {
    activeElement: link,
    body: {},
    querySelectorAll: (tag: string) => (tag === "svg" ? [element("svg", "other"), grid] : [link]),
  };
  expect(markFocus()).toEqual({ tag: "svg", key: "JanFebMar", nth: 0 });
  page.document = {
    activeElement: element("A", "a session"),
    body: {},
    querySelectorAll: () => [],
  };
  expect(markFocus()).toMatchObject({ tag: "a", key: "a session" });
});
