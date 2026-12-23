/**
 * No browser in the test run, so these hold the rules the keyboard and Windows
 * contrast themes depend on, and the one piece of arithmetic behind them.
 */
import { describe, expect, test } from "bun:test";
import { revealDelta } from "../../web/src/reveal-delta.ts";

const css = await Bun.file(new URL("../../web/src/styles.css", import.meta.url)).text();

/** The body of the first `@media` block with this query. */
function media(query: string): string {
  const start = css.indexOf(`@media ${query} {`);
  expect(start).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf("\n}\n", start));
}

describe("focus clear of sticky bars", () => {
  test("pages with sticky section tabs pad the scrollport, unless the screen is short", () => {
    expect(css).toMatch(/html:has\(\.view-nav\) \{\s*scroll-padding-top: 72px;/);
    const short = media("(max-height: 500px)");
    expect(short).toMatch(/\.view-nav \{\s*position: static;/);
    expect(short).toMatch(/scroll-padding-top: 0;/);
  });

  test("a scrolling data table pads for its sticky header", () => {
    expect(css).toMatch(/\.chart-data \.tablewrap \{\s*scroll-padding-top: 44px;/);
  });

  test("revealDelta scrolls a control out from under an edge, and only then", () => {
    expect(revealDelta(120, 160, 100, 300)).toBe(0);
    // Under the sticky column, which ends at 100.
    expect(revealDelta(60, 110, 100, 300)).toBe(-40);
    expect(revealDelta(280, 330, 100, 300)).toBe(30);
    // Wider than the view: show its start.
    expect(revealDelta(150, 500, 100, 300)).toBe(50);
  });
});

describe("forced colors", () => {
  const block = media("(forced-colors: active)");

  test("a disabled segmented control looks disabled", () => {
    expect(block).toMatch(/\.seg:disabled button\.active \{[^}]*color: GrayText;/);
  });

  test("selected states use the system highlight pair", () => {
    for (const selector of [
      ".seg button.active",
      '.tabs [role="tab"][aria-selected="true"]',
      ".view-nav button.active",
      ".masthead-nav a.active",
      ".skillrow.sel > td",
    ]) {
      expect(block).toContain(selector);
    }
    expect(block).toContain("background: Highlight;");
    expect(block).toContain("color: HighlightText;");
  });

  test("cells, swatches and bars stay visible", () => {
    for (const selector of [".heat-cell", ".cal-cell.on", ".legend-swatch", ".tip-key", ".bar"]) {
      expect(block).toContain(selector);
    }
  });
});

describe("not by color or motion alone", () => {
  test("the masthead cursor stops blinking within five seconds", () => {
    const [, seconds, times] =
      css.match(/animation: blink ([\d.]+)s steps\(1\) (\w+);/) ?? expect.unreachable();
    expect(Number(seconds) * Number(times)).toBeLessThan(5);
  });
  test("the current page has a thicker underline", () => {
    expect(css).toMatch(/\.masthead-nav a\.active \{\s*border-bottom: 2px solid/);
  });
  test("the cell being read is marked in contrast themes too", () => {
    const block = media("(forced-colors: active)");
    expect(block).toMatch(/\.heat-slot\.at \{\s*outline-color: Highlight;/);
    expect(block).toMatch(/\.cal-at \{\s*stroke: Highlight;/);
  });
});

test("the red error rate keeps 4.5:1 on a selected row, in both themes", () => {
  const share = Number(css.match(/var\(--signal\) (\d+)%, var\(--panel\)/)?.[1]) / 100;
  const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  const luminance = (c: number[]) => {
    const [r, g, b] = c.map((v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const light = css.indexOf(':root[data-theme="light"] {');
  for (const theme of [css.slice(0, light), css.slice(light)]) {
    const token = (name: string) => rgb(theme.match(new RegExp(`--${name}: (#\\w{6})`))?.[1] ?? "");
    const signal = token("signal");
    const row = token("panel").map((v, i) => v * (1 - share) + (signal[i] as number) * share);
    const [hi, lo] = [luminance(token("red")), luminance(row)].sort((a, b) => b - a) as [
      number,
      number,
    ];
    expect((hi + 0.05) / (lo + 0.05)).toBeGreaterThanOrEqual(4.5);
  }
});
