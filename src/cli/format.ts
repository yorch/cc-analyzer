/**
 * Human-friendly formatting helpers for terminal output.
 *
 * Money, counts, and durations live in the bun-free `core/format-shared.ts` —
 * the digest's markdown and the web digest card print the same strings — and
 * are re-exported here so terminal call sites keep one import source.
 */

import { formatCount } from "../core/format-shared.ts";
import { singleLine } from "../core/terminal-text.ts";

export {
  errorRate,
  formatCompactDuration,
  formatCount,
  formatDuration,
  formatSignedCount,
  formatSignedUSD,
  formatUSD,
  pct,
  pctFloor,
} from "../core/format-shared.ts";

/** Token count next to a cost: "213M" or "213M +52B cache". */
export function formatTokens(io: number, cache: number): string {
  const base = formatCount(io);
  return cache > 0 ? `${base} +${formatCount(cache)} cache` : base;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatRelativeTime(mtimeMs: number, now = Date.now()): string {
  const diff = now - mtimeMs;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(mtimeMs).toISOString().slice(0, 10);
}

export interface TableOptions {
  align?: Array<"left" | "right">;
}

/**
 * Render a simple aligned text table, with optional numeric column alignment.
 *
 * Widths are terminal columns, not string lengths: CJK and most emoji take two,
 * and counting code units shifts every column after them. Cells are session
 * text as often as numbers, so each is sanitized to one safe line here.
 */
export function table(headers: string[], rows: string[][], options: TableOptions = {}): string {
  const safeRows = rows.map((r) => headers.map((_, i) => singleLine(r[i] ?? "")));
  const widths = headers.map((h, i) =>
    safeRows.reduce((w, r) => Math.max(w, Bun.stringWidth(r[i] ?? "")), Bun.stringWidth(h)),
  );
  const pad = (cells: string[]) =>
    cells
      .map((c, i) => {
        const fill = " ".repeat(Math.max(0, (widths[i] ?? 0) - Bun.stringWidth(c)));
        return options.align?.[i] === "right" ? fill + c : c + fill;
      })
      .join("  ")
      .trimEnd();
  const sep = widths.map((w) => "-".repeat(w)).join("  ");
  return [pad(headers), sep, ...safeRows.map(pad)].join("\n");
}

/** One sanitized, whitespace-collapsed line of at most `max` terminal columns.
 *  Cuts between code points, so an emoji is never split into a lone surrogate. */
export function truncate(s: string, max: number): string {
  const clean = singleLine(s).replace(/\s+/g, " ").trim();
  if (Bun.stringWidth(clean) <= max) return clean;
  let out = "";
  let width = 0;
  for (const ch of clean) {
    width += Bun.stringWidth(ch);
    if (width > max - 1) break;
    out += ch;
  }
  return `${out}…`;
}

/**
 * The one color gate for terminal rendering: only on a TTY, never when
 * NO_COLOR is set (any value, per no-color.org), and FORCE_COLOR (any value
 * but "0") turns it on for piped output.
 */
export function colorEnabled(stream: { isTTY?: boolean } = process.stdout): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  const force = process.env.FORCE_COLOR;
  if (force !== undefined && force !== "") return force !== "0" && force !== "false";
  return stream.isTTY === true;
}
