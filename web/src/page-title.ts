import { singleLine } from "../../src/core/terminal-text.ts";

// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.

const MAX_PART = 60;

/** Bidirectional overrides reorder the text around them, the site name included. */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * The browser tab's text, most specific part first: tabs cut the end off. A
 * session title comes from a transcript, so each part is one plain line of
 * bounded length.
 */
export function pageTitle(...parts: (string | null | undefined)[]): string {
  const clean = parts.flatMap((part) => {
    const line = singleLine((part ?? "").replace(BIDI, "")).trim();
    if (!line) return [];
    const chars = [...line];
    return chars.length > MAX_PART
      ? [
          `${chars
            .slice(0, MAX_PART - 1)
            .join("")
            .trimEnd()}…`,
        ]
      : line;
  });
  return [...clean, "cc-analyzer"].join(" · ");
}

/** A tab's name as a title part: the tab strips capitalize them in CSS only. */
export const tabTitle = (tab: string): string => `${tab.charAt(0).toUpperCase()}${tab.slice(1)}`;
