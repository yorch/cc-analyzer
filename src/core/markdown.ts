/**
 * Writing Markdown around untrusted text, and turning that same Markdown into
 * HTML. Both halves live here because they are inverses: `mdToHtml` undoes
 * exactly the escapes `mdText` writes, so a prompt reads the same in a Markdown
 * viewer and in the HTML report built from it.
 *
 * Bun-free and pure, shared by the session report and the weekly digest.
 */

import { stripControl } from "./terminal-text.ts";

const WORD = /[\p{L}\p{N}]/u;
const isWord = (ch: string | undefined): boolean => ch !== undefined && WORD.test(ch);

/**
 * Text as literal Markdown inline content, safe in a table cell, a heading or a
 * list item. Only characters that would change the rendering are escaped, so
 * paths and ordinary prose stay readable in the raw file: an underscore inside a
 * word and a `<` before a digit are left alone. A line break becomes a space,
 * since a table cell and a heading are one line.
 */
export function mdText(raw: string): string {
  // Strip first: a control character removed later could join `<` to a tag name.
  const s = stripControl(raw).replace(/\r\n?|\n/g, " ");
  return s.replace(
    /[\\`*|~]|<(?=[A-Za-z/!?])|&(?=#?\w+;)|\](?=\()|_+|(?<=\s|^)#+(?=\s*$)/gu,
    (m, at: number) => {
      if (m === "]") return "]\\"; // `[a](b)` stays text: the "(" is escaped
      if (m[0] !== "_") return `\\${m}`;
      const inWord = isWord(s[at - 1]) && isWord(s[at + m.length]);
      return inWord ? m : m.replaceAll("_", "\\_");
    },
  );
}

/** Our own prose, which marks commands as `code`, with names mixed in: the code
 *  spans survive, everything else is literal. */
export function mdProse(s: string): string {
  return s
    .split(/(`[^`\r\n]+`)/)
    .map((part, i) => (i % 2 === 1 ? stripControl(part) : mdText(part)))
    .join("");
}

const longestTickRun = (s: string): number =>
  Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));

/** A code span holding any text (backslash escapes do not work inside one). */
export function mdCode(raw: string): string {
  const s = stripControl(raw).replace(/\r\n?|\n/g, " ");
  const ticks = "`".repeat(longestTickRun(s) + 1);
  const pad = /^`|`$|^ .*[^ ].* $/.test(s) ? " " : "";
  return `${ticks}${pad}${s}${pad}${ticks}`;
}

/** A code block holding any text, fences included. */
export function mdFence(raw: string): string {
  const s = stripControl(raw);
  const ticks = "`".repeat(Math.max(3, longestTickRun(s) + 1));
  return `${ticks}\n${s}\n${ticks}`;
}

const mdRow = (cells: string[]): string => `| ${cells.join(" | ")} |`;

/** A table of cells that are already Markdown: pass free text through `mdText`. */
export function mdTable(headers: string[], align: ("left" | "right")[], rows: string[][]): string {
  const sep = headers.map((_, i) => (align[i] === "right" ? "---:" : "---"));
  return [mdRow(headers), mdRow(sep), ...rows.map(mdRow)].join("\n");
}

export function escHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** The cells of a table line: split at the pipes that are not escaped. Escapes
 *  stay in the cell for `inlineHtml` to resolve. */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (ch === "\\") cell += ch + (line[++i] ?? "");
    else if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  // Nothing stands before the first pipe, and what follows the last is dropped.
  return cells.slice(1);
}

const PUNCTUATION = /[!-/:-@[-`{-~]/;

/**
 * Inline Markdown to HTML: backslash escapes, code spans, `**strong**` and
 * `_em_`. Every character of the text goes through `escHtml`; only the four
 * fixed tags are added. A marker without its partner stays text.
 */
export function inlineHtml(md: string): string {
  const out: string[] = [];
  /** Where an open marker sits in `out`, to be replaced once it closes. */
  const open: { strong?: number; em?: number } = {};
  const toggle = (kind: "strong" | "em", marker: string, canOpen: boolean, canClose: boolean) => {
    const at = open[kind];
    if (at !== undefined && canClose) {
      out[at] = `<${kind}>`;
      out.push(`</${kind}>`);
      open[kind] = undefined;
      // Tags must nest: what opened inside and has not closed is text.
      const other = kind === "strong" ? "em" : "strong";
      if ((open[other] ?? -1) > at) open[other] = undefined;
      return;
    }
    if (at === undefined && canOpen) open[kind] = out.length;
    out.push(marker);
  };
  let i = 0;
  while (i < md.length) {
    const ch = md[i] as string;
    const next = md[i + 1];
    if (ch === "\\" && next !== undefined && PUNCTUATION.test(next)) {
      out.push(escHtml(next));
      i += 2;
    } else if (ch === "`") {
      const ticks = (/^`+/.exec(md.slice(i)) as RegExpExecArray)[0];
      const close = new RegExp(`(?<!\`)${ticks}(?!\`)`, "g");
      close.lastIndex = i + ticks.length;
      const end = close.exec(md)?.index;
      if (end === undefined) {
        out.push(ticks);
        i += ticks.length;
      } else {
        const code = md.slice(i + ticks.length, end);
        const padded = code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "";
        out.push(`<code>${escHtml(padded ? code.slice(1, -1) : code)}</code>`);
        i = end + ticks.length;
      }
    } else if (ch === "*" && next === "*") {
      toggle("strong", "**", !/\s/.test(md[i + 2] ?? " "), !/\s/.test(md[i - 1] ?? " "));
      i += 2;
    } else if (ch === "_") {
      const run = (/^_+/.exec(md.slice(i)) as RegExpExecArray)[0];
      const before = md[i - 1];
      const after = md[i + run.length];
      if (run.length === 1)
        toggle(
          "em",
          "_",
          !isWord(before) && after !== undefined && !/\s/.test(after),
          !isWord(after) && before !== undefined && !/\s/.test(before),
        );
      else out.push(run);
      i += run.length;
    } else {
      // A plain stretch, up to the next character that can mean something.
      const text = (/^[^\\`*_]+/.exec(md.slice(i)) ?? [ch])[0];
      out.push(escHtml(text));
      i += text.length;
    }
  }
  return out.join("");
}

/**
 * Minimal Markdown to HTML for our own builders' output: headings, tables,
 * lists, quotes, rules, code fences and the inline marks above. Not a general
 * parser. A table for which `foldTable` returns a label is collapsed under it.
 */
export function mdToHtml(
  md: string,
  foldTable?: (headers: string[], rows: number) => string | undefined,
): string {
  const lines = md.split("\n");
  const html: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    const fence = /^`{3,}/.exec(line)?.[0];
    if (fence) {
      const code: string[] = [];
      i++;
      // Closed only by a fence at least as long, which the body cannot contain.
      while (i < lines.length && !(/^`+$/.test(lines[i] ?? "") && (lines[i] ?? "") >= fence))
        code.push(lines[i++] as string);
      i++;
      html.push(`<pre><code>${escHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (line.startsWith("| ")) {
      const rows: string[][] = [];
      while (lines[i]?.startsWith("| ")) rows.push(splitRow(lines[i++] as string));
      const [headers, seps, ...body] = rows;
      if (!headers || !seps) continue;
      const cls = headers.map((_, c) => (seps[c]?.endsWith(":") ? ' class="num"' : ""));
      const tr = (tag: "th" | "td", cells: string[]) =>
        `<tr>${cls.map((k, c) => `<${tag}${k}>${inlineHtml(cells[c] ?? "")}</${tag}>`).join("")}</tr>`;
      const table = `<div class="tablewrap"><table><thead>${tr("th", headers)}</thead><tbody>${body.map((r) => tr("td", r)).join("\n")}</tbody></table></div>`;
      const fold = foldTable?.(headers, body.length);
      html.push(
        fold === undefined
          ? table
          : `<details><summary>${escHtml(fold)}</summary>${table}</details>`,
      );
      continue;
    }
    if (line.startsWith("- ")) {
      html.push("<ul>");
      while (lines[i]?.startsWith("- ")) {
        let item = inlineHtml((lines[i++] as string).slice(2));
        // One indented continuation line: "  - Next: ...".
        if (lines[i]?.startsWith("  - "))
          item += `<br><span class="muted">${inlineHtml((lines[i++] as string).slice(4))}</span>`;
        html.push(`<li>${item}</li>`);
      }
      html.push("</ul>");
      continue;
    }
    const heading = /^(#{1,3}) /.exec(line)?.[1];
    if (heading) {
      const tag = `h${heading.length}`;
      html.push(`<${tag}>${inlineHtml(line.slice(heading.length + 1))}</${tag}>`);
    } else if (line.startsWith("> ")) {
      html.push(`<blockquote class="muted">${inlineHtml(line.slice(2))}</blockquote>`);
    } else if (line === "---") {
      html.push("<hr>");
    } else if (line.trim() !== "") {
      html.push(`<p>${inlineHtml(line)}</p>`);
    }
    i++;
  }
  return html.join("\n");
}
