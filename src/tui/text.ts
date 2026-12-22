/**
 * Text fitting measured in terminal cells, not UTF-16 units.
 *
 * A CJK or emoji character takes two cells, so a title cut to N "characters" can
 * still be twice as wide as its column, wrap, and push every row below it down.
 * Everything the TUI fits into a fixed width goes through here.
 */

import { truncate as cleanText } from "../cli/format.ts";
import { stripControl } from "../core/terminal-text.ts";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (s: string): string[] => Array.from(segmenter.segment(s), (g) => g.segment);

/** Width of `s` in terminal cells. */
export const cells = (s: string): number => Bun.stringWidth(s);

/** The longest prefix of `parts` that fits `max` cells. */
function take(parts: string[], max: number): string[] {
  let used = 0;
  let n = 0;
  for (const part of parts) {
    used += cells(part);
    if (used > max) break;
    n++;
  }
  return parts.slice(0, n);
}

/** One line of `s` (whitespace collapsed), cut at the end to at most `max` cells. */
export function truncate(s: string, max: number): string {
  // The CLI's helper owns what a clean single line is; only the measuring differs.
  const clean = cleanText(s, Number.POSITIVE_INFINITY);
  if (cells(clean) <= max) return clean;
  if (max <= 0) return "";
  return `${take(graphemes(clean), max - 1).join("")}…`;
}

/** Like `truncate`, but drops the start and keeps the end. */
export function truncateStart(s: string, max: number): string {
  const clean = cleanText(s, Number.POSITIVE_INFINITY);
  if (cells(clean) <= max) return clean;
  if (max <= 0) return "";
  return `…${take(graphemes(clean).reverse(), max - 1)
    .reverse()
    .join("")}`;
}

/**
 * Cut a project label. Projects usually share a long parent directory, so a path
 * keeps its leaf (the part that tells two of them apart); a plain alias keeps its
 * start.
 */
export function truncateLabel(label: string, max: number): string {
  return /^(?:[~/\\]|[A-Za-z]:[\\/])/.test(label)
    ? truncateStart(label, max)
    : truncate(label, max);
}

/** Pad to `width` cells on the right. */
export function padCells(s: string, width: number): string {
  return s + " ".repeat(Math.max(0, width - cells(s)));
}

/**
 * `text` as the terminal lines it takes at `width` cells: broken at spaces where
 * possible, mid-word where a word is wider than the line. Screens that window
 * their content by line need the real count before they render.
 */
export function wrapText(text: string, width: number): string[] {
  const max = Math.max(1, width);
  const out: string[] = [];
  for (const raw of stripControl(text).replaceAll("\t", "  ").split("\n")) {
    if (cells(raw) <= max) {
      out.push(raw);
      continue;
    }
    let line = "";
    let used = 0;
    // Words keep the spaces that follow them, so indentation survives.
    for (const word of raw.match(/^\s+|\S+\s*/g) ?? []) {
      const bare = cells(word.trimEnd());
      if (used > 0 && used + bare > max && bare > 0) {
        out.push(line.trimEnd());
        line = "";
        used = 0;
      }
      if (used + bare <= max) {
        line += word;
        used += cells(word);
        continue;
      }
      let rest = graphemes(word);
      while (cells(rest.join("").trimEnd()) > max) {
        const head = take(rest, max);
        // A character wider than the whole line still has to go somewhere.
        const n = Math.max(1, head.length);
        out.push(rest.slice(0, n).join(""));
        rest = rest.slice(n);
      }
      line = rest.join("");
      used = cells(line);
    }
    out.push(line.trimEnd());
  }
  return out;
}

/** Hints separated by " · ", trimmed to one line. `? help` always survives. */
export function fitHints(hints: string, width: number): { hints: string; quit: boolean } {
  const HELP = " · ? help";
  const QUIT = " · ctrl-c quit";
  const parts = hints.split(" · ");
  const fits = (suffix: string) => cells(parts.join(" · ") + suffix) <= width;
  if (fits(HELP + QUIT)) return { hints, quit: true };
  while (parts.length > 1 && !fits(HELP)) {
    // Least important last, except the way out, which stays as long as possible.
    let drop = parts.length - 1;
    while (drop > 0 && parts[drop]?.startsWith("esc")) drop--;
    parts.splice(drop, 1);
  }
  return { hints: parts.join(" · "), quit: false };
}

/** "1 turn", "2 turns". */
export const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
