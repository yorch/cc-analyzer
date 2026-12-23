import { formatCompactDuration, roundUSD } from "../../src/core/format-shared.ts";

export function usd(n: number): string {
  const digits = n !== 0 && Math.abs(n) < 0.01 ? 4 : Math.abs(n) < 1000 ? 2 : 0;
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(roundUSD(n, digits));
}

export function count(n: number): string {
  if (n < 1000) return String(n);
  return new Intl.NumberFormat(undefined, {
    notation: "compact",
    maximumFractionDigits: n >= 1_000_000_000 ? 2 : 1,
  }).format(n);
}

import type { TokenCounts } from "./api.ts";

/** Token count next to a cost: "213M" or "213M +52B cache". */
export function tokens(io: number, cache: number): string {
  const base = count(io);
  return cache > 0 ? `${base} +${count(cache)} cache` : base;
}

export const ioOf = (t: TokenCounts): number => t.inputTokens + t.outputTokens;
export const cacheOf = (t: TokenCounts): number =>
  t.cacheWrite5mTokens + t.cacheWrite1hTokens + t.cacheReadTokens;
/** Token label from a TokenCounts: "213M +52B cache". */
export const tokensOf = (t: TokenCounts): string => tokens(ioOf(t), cacheOf(t));

/** One API call's tokens with its cache reads and writes apart, since a write
 *  costs over ten times as much as a read: "661 · 155K cache read". */
export function callTokens(t: TokenCounts): string {
  const written = t.cacheWrite5mTokens + t.cacheWrite1hTokens;
  return [
    count(ioOf(t)),
    ...(t.cacheReadTokens > 0 ? [`${count(t.cacheReadTokens)} cache read`] : []),
    ...(written > 0 ? [`${count(written)} cache written`] : []),
  ].join(" · ");
}

/**
 * The shared compact duration, re-exported under the SPA's own name. This was a
 * private copy that grew a day band the shared formatter lacked, so the same
 * figure read "1657d" here and "39770h 1m" in the TUI. Per the one-formatter-
 * family rule, the day band moved into `format-shared.ts` and this became an
 * alias — keep it that way rather than re-implementing a band locally.
 */
export const duration = formatCompactDuration;

export function relTime(ms: number): string {
  const diff = Date.now() - ms;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return date(ms);
}

export function date(value: number | string): string {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(new Date(value));
}

export function shortPath(p: string | null | undefined, fallback = "?"): string {
  if (!p) return fallback;
  const parts = p.split("/").filter(Boolean);
  return parts.length <= 2 ? p : `…/${parts.slice(-2).join("/")}`;
}

/** "1 session", "12 sessions", "1.2K sessions". */
export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${count(n)} ${n === 1 ? one : many}`;

/** Abbreviate each path to its last two segments, or as many as it takes to
 *  tell it from every other path in the list ("…/web/src/api.ts" beside
 *  "…/server/src/api.ts", never two rows reading "…/src/api.ts"). */
export function distinctTails(paths: readonly string[]): string[] {
  const split = paths.map((p) => p.split("/").filter(Boolean));
  return paths.map((path, i) => {
    const parts = split[i] as string[];
    for (let n = 2; n < parts.length; n++) {
      const tail = parts.slice(-n).join("/");
      const clash = split.some((o, j) => paths[j] !== path && o.slice(-n).join("/") === tail);
      if (!clash) return `…/${tail}`;
    }
    return path;
  });
}
