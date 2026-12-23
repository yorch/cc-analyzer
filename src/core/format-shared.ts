/**
 * The one number-formatting family, shared by every renderer that isn't the
 * browser's `Intl` layer.
 *
 * Money, counts, and durations were independently re-implemented three times
 * (terminal renderer, weekly digest, web card) and drifted: one copy grew the
 * rounding-bucket fix below, another kept printing "1000.0k". This module is
 * the single source. It is **bun-free and pure** (like `stats-types.ts` /
 * `digest.ts`), so the CLI, the TUI, the digest's markdown, and the SPA can all
 * import it and print the same string for the same number.
 *
 * `src/cli/format.ts` re-exports these for terminal call sites; `web/src/format.ts`
 * keeps its own `Intl`-based, locale-aware helpers for the SPA's chrome — the
 * digest card imports these so its numbers match the markdown it copies.
 */

/** Formatting a delta rather than a magnitude: keep the sign, then abbreviate. */
export interface SignOptions {
  /**
   * Treat the value as signed: format its magnitude and prefix "-" when
   * negative. Off by default, which keeps plain counts (tokens, invocations —
   * never negative) rendering exactly as they always have.
   */
  signed?: boolean;
}

/**
 * `n` without the noise that adding floats leaves in its last digits. The same
 * dollars summed in another order differ by a few 1e-15, which is enough to
 * print $56.92 in one place and $56.93 in another.
 */
const settle = (n: number): number => Number(n.toPrecision(12));

/** Money rounded to `digits`, half away from zero: the same cents everywhere. */
export function roundUSD(n: number, digits: number): number {
  const scale = 10 ** digits;
  return (Math.sign(n) * Math.round(settle(Math.abs(n) * scale))) / scale;
}

export function formatUSD(n: number): string {
  if (!Number.isFinite(n)) return "-";
  const abs = settle(Math.abs(n));
  if (abs === 0) return "$0.00";
  if (abs < 0.01) {
    const body = roundUSD(abs, 4).toFixed(4);
    // A negative that rounds to zero must not read "-$0.0000".
    return `${n < 0 && Number(body) !== 0 ? "-" : ""}$${body}`;
  }
  return `${n < 0 ? "-" : ""}$${roundUSD(abs, 2).toFixed(2)}`;
}

function abbreviate(n: number): string {
  if (n < 1000) return String(n);
  // Bucket on the rounded value so 999_960 renders as "1.0M", not "1000.0k".
  if (Math.round(n / 100) < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (Math.round(n / 100_000) < 10_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${(n / 1_000_000_000).toFixed(2)}B`;
}

export function formatCount(n: number, opts: SignOptions = {}): string {
  if (!Number.isFinite(n)) return "-";
  if (!opts.signed) return abbreviate(n);
  return n < 0 ? `-${abbreviate(-n)}` : abbreviate(n);
}

/** A count that may be a delta: `-30.0k` rather than `-30000`. */
export const formatSignedCount = (n: number): string => formatCount(n, { signed: true });

/** A signed dollar delta ("-$3.20" / "+$0.45") — savings vs overspend read
 * the same in the CLI report, the TUI line, and the web card. `-0` and `0`
 * both render "+$0.00" so a zero delta never looks like a saving. */
export function formatSignedUSD(n: number): string {
  if (!Number.isFinite(n)) return "-";
  const text = formatUSD(n);
  return text.startsWith("-") ? text : `+${text}`;
}

/** A ratio as a percent string — whole ("25%") by default, the form every
 * findings/evidence string uses; `digits` > 0 gives fixed precision ("25.3%").
 * Deltas that need a sign carry their own formatter (`digest.ts`). */
export const pct = (value: number, digits = 0): string =>
  digits > 0 ? `${(value * 100).toFixed(digits)}%` : `${Math.round(value * 100)}%`;

/** `pct` rounded DOWN, for a share where "100%" is a claim: 17,797 of 17,800
 *  lines understood is 99.98%, never 100%. Exactly 1 still reads "100%". */
export const pctFloor = (value: number, digits = 0): string => {
  if (value >= 1) return "100%";
  const scale = 10 ** digits;
  // The epsilon absorbs float noise (0.57 * 100 = 56.99…) without rounding up.
  return `${(Math.floor(value * 100 * scale + 1e-9) / scale).toFixed(digits)}%`;
};

/** Parse coverage from the share of lines NOT understood: one rounding for every
 *  surface, and a pair that always adds up to 100%. */
export const pctParsed = (unparsedShare: number): string => pctFloor(1 - unparsedShare, 2);
export const pctUnparsed = (unparsedShare: number): string =>
  `${(100 - Number.parseFloat(pctParsed(unparsedShare))).toFixed(2)}%`;

/** The estimated part of a cost. "0%" is a claim that every dollar was priced
 *  exactly, so a small share reads "<1%". */
export const pctEstimated = (share: number): string =>
  share > 0 && share < 0.01 ? "<1%" : pct(share);

/** errors/calls as a whole-percent string; "0%" when there were no calls. */
export const errorRate = (errors: number, calls: number): string =>
  calls > 0 ? pct(errors / calls) : "0%";

/** Hours before the day band takes over. Below it, "36h 10m" is still the
 * reading a person wants; above it, hour counts stop being countable — a
 * portfolio's total time with Claude is five digits of hours and one of days. */
const DAY_BAND_HOURS = 48;

function durationOf(ms: number | undefined, seconds: boolean): string {
  if (ms === undefined || Number.isNaN(ms)) return "-";
  const sign = ms < 0 ? "-" : "";
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 60) return `${sign}${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return seconds ? `${sign}${m}m ${s % 60}s` : `${sign}${m}m`;
  const h = Math.floor(m / 60);
  if (h < DAY_BAND_HOURS) return `${sign}${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return seconds ? `${sign}${d}d ${h % 24}h` : `${sign}${d}d`;
}

/** Duration with the leftover unit carried in every band ("3m 20s", "18d 1h")
 * — the terminal form, where the extra precision is worth the width. */
export const formatDuration = (ms: number | undefined): string => durationOf(ms, true);

/** Duration rounded to its leading unit ("3m", "18d") — the compact form the
 * digest and the web cards use, where the column is a glance, not a
 * measurement. `web/src/format.ts`'s `duration()` is this function: the SPA
 * grew a private copy to get the day band, and the copies then disagreed
 * (a portfolio read "1657d" in the browser and "39770h 1m" in the TUI). */
export const formatCompactDuration = (ms: number | undefined): string => durationOf(ms, false);
