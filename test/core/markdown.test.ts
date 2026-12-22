import { describe, expect, test } from "bun:test";
import {
  inlineHtml,
  mdCode,
  mdFence,
  mdProse,
  mdTable,
  mdText,
  mdToHtml,
} from "../../src/core/markdown.ts";

/** What a browser shows for a piece of our HTML. */
const shown = (html: string): string =>
  html
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");

const HOSTILE = [
  "+cmd|' /C calc'!A0",
  "cat a | grep b || true",
  "ends with a backslash \\",
  "\\| already escaped \\\\|",
  "C:\\Users\\new_folder\\*",
  "`code` and ``two`` and a lone `",
  "**bold** _em_ __init__ snake_case *",
  "<script>alert(1)</script> <b> </td> a < b <!-- x -->",
  "&lt;b&gt; &amp; && &#124;",
  "[link](javascript:alert(1)) ![img](http://x) [redacted]",
  "~~gone~~ ~/src",
  "# heading ## ##",
  "\"quotes\" and 'single'",
  "pipe|then`tick|end`",
];

describe("mdText → table → HTML", () => {
  for (const text of HOSTILE) {
    test(JSON.stringify(text), () => {
      const html = mdToHtml(mdTable(["Prompt", "Next"], ["left", "right"], [[mdText(text), "9"]]));
      const cells = [...html.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) => m[1] as string);
      // Exactly the text, in its own column, with no markup of its own.
      expect(cells.map(shown)).toEqual([text, "9"]);
      expect(cells[0]).not.toMatch(/[<>]/);
      expect(mdToHtml(`### ${mdText(text)}`)).toBe(
        `<h3>${cells[0]}</h3>`, // the same text reads the same in a heading
      );
    });
  }

  test("random mixes of special characters keep their text and their column", () => {
    const parts = ["\\", "|", "`", "*", "_", "~", "<", "b>", "&", "lt;", "#", " ", "a", "](", "1"];
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed % n;
    };
    for (let i = 0; i < 3000; i++) {
      const text = Array.from({ length: 1 + next(9) }, () => parts[next(parts.length)]).join("");
      const html = mdToHtml(mdTable(["a", "b"], ["left", "left"], [[mdText(text), "end"]]));
      const cells = [...html.matchAll(/<td>(.*?)<\/td>/g)].map((m) => shown(m[1] as string));
      expect(cells).toEqual([text.trim(), "end"]);
    }
  });

  test("line breaks and control characters cannot split a row or build a tag", () => {
    expect(mdText("a\nb\r\nc")).toBe("a b c");
    expect(mdText("<\u0001script>")).toBe("\\<script>");
  });

  test("ordinary paths and prose stay readable in the raw file", () => {
    for (const s of ["src/foo_bar.ts", "a < 5 & b > 3", "[redacted]", "-home-u-x", "$4.00 (25%)"])
      expect(mdText(s)).toBe(s);
  });
});

describe("our own marks", () => {
  test("strong, em and code render; a marker without its partner is text", () => {
    expect(inlineHtml("**Total** _a snake_case b_ `x | <y>`")).toBe(
      "<strong>Total</strong> <em>a snake_case b</em> <code>x | &lt;y&gt;</code>",
    );
    expect(inlineHtml("**open _a** b_ `c")).toBe("<strong>open _a</strong> b_ `c");
  });
  test("mdProse keeps commands as code and the rest literal", () => {
    expect(mdProse("Run `cc-analyzer index` for *a|b*")).toBe(
      "Run `cc-analyzer index` for \\*a\\|b\\*",
    );
  });
  test("mdProse lets no line break end a code span early", () => {
    for (const nl of ["\r", "\n", "\r\n"])
      expect(mdProse(`_\`${nl}<!-- x \``)).toBe("\\_\\` \\<!-- x \\`");
  });
  test("code spans and fences hold any text", () => {
    for (const s of ["a`b", "``", "x\\y", "<i>"])
      expect(shown(/<code>(.*)<\/code>/.exec(mdToHtml(`id ${mdCode(s)}`))?.[1] ?? "")).toBe(s);
    const body = "```ts\nx | y\n````\n# not a heading\n</code></pre><script>";
    expect(mdToHtml(mdFence(body))).toBe(
      "<pre><code>```ts\nx | y\n````\n# not a heading\n&lt;/code&gt;&lt;/pre&gt;&lt;script&gt;</code></pre>",
    );
  });
});
