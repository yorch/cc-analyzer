/**
 * Amber-phosphor design system for the TUI.
 *
 * Single source of palette + semantic roles so screens reference intent
 * ("cost", "heading", "ok") rather than raw hex. Colors are hex strings; Ink
 * hands them to chalk, which auto-downsamples to 256/16-color on weaker
 * terminals (amber → yellow), so the identity degrades gracefully rather than
 * breaking. There is no painted full-screen background — a terminal shows its
 * own — so the phosphor look comes from amber foregrounds, borders, and the
 * inverse selection bar.
 *
 * Inherited from the docs-site "amber phosphor" theme
 * (site/.vitepress/theme/custom.css).
 */

import type { CacheVerdict } from "../core/stats.ts";
import type { StepKind } from "../core/steps.ts";
import type { TranscriptKind } from "../core/transcript.ts";

export const palette = {
  amber: "#ffb454", // bright phosphor — headings, accents, selection
  amberHi: "#ffc978", // highlight / hover
  amberDim: "#d7a24a", // cost figures, links
  ink: "#e7d6ad", // body copy — warm parchment
  ink2: "#b09a6d", // secondary text
  ink3: "#7c6f4f", // muted / comments / dim
  green: "#74d68a", // ok ticks (used sparingly)
  red: "#ff6b5e", // errors
  blue: "#7fb0e0", // tool results / web
  magenta: "#d79ee0", // skills / models
  line: "#2a2a1f", // borders / rules
  bg: "#0b0c0a", // near-black — used only as the selection foreground
} as const;

/** Intent-named roles. Screens use these, not raw palette entries. */
export const role = {
  heading: palette.amber,
  cost: palette.amberDim,
  body: palette.ink,
  muted: palette.ink3,
  ok: palette.green,
  error: palette.red,
  accent: palette.amber,
  border: palette.line,
} as const;

/**
 * No colour: `NO_COLOR` (any value, per no-color.org) or `FORCE_COLOR=0`, as the
 * CLI reads them. Chalk already obeys `FORCE_COLOR`, but not `NO_COLOR`, so
 * `Text` drops its colours then, and whatever only a background colour said
 * gets an inverse attribute or a marker (`pick`, `tab`).
 */
export function plain(): boolean {
  const { NO_COLOR: no, FORCE_COLOR: force } = process.env;
  return (no !== undefined && no !== "") || force === "0" || force === "false";
}

/** A colour for a `Box` border, or none. */
export const tint = (color: string): string | undefined => (plain() ? undefined : color);

/** The marker of a selected row: `❯` without colour, since `FORCE_COLOR=0` also
 *  drops the inverse attribute; the usual leading character otherwise. */
export const pick = (selected: boolean, usual: string): string =>
  selected && plain() ? "❯" : usual;

/** One entry of a tab row, the same width bracketed or not. */
export const tab = (label: string, on: boolean): string =>
  on && plain() ? `[${label}]` : ` ${label} `;

export interface SelectionStyle {
  color?: string;
  backgroundColor?: string;
}

/**
 * Props for a selectable row: amber inverse when selected, default otherwise.
 * Paired with `gutter()` this replaces the old flat `backgroundColor="cyan"` on
 * a bare text run, which only tinted the text width and left a ragged highlight.
 */
export function selection(selected: boolean): SelectionStyle {
  return selected ? { color: palette.bg, backgroundColor: palette.amber } : {};
}

/** Leading marker for a selectable row: "❯ " when selected, blanks otherwise. */
export function gutter(selected: boolean): string {
  return selected ? "❯ " : "  ";
}

/** Proportional block bar, up to `width` cells wide. */
export function bar(value: number, max: number, width = 16): string {
  if (max <= 0) return "";
  const filled = Math.round((Math.max(0, value) / max) * width);
  return "█".repeat(Math.max(0, Math.min(width, filled)));
}

export const STEP_ICON: Record<StepKind, string> = {
  note: "»",
  thinking: "◦",
  run: "$",
  read: "▤",
  edit: "✎",
  search: "⌕",
  skill: "◆",
  subagent: "⌥",
  web: "◍",
  task: "☑",
  ask: "?",
  tool: "·",
};

export const STEP_COLOR: Record<StepKind, string> = {
  note: palette.ink,
  thinking: palette.ink3,
  run: palette.amber,
  read: palette.ink3,
  edit: palette.amberHi,
  search: palette.amber,
  skill: palette.magenta,
  subagent: palette.blue,
  web: palette.blue,
  task: palette.ink3,
  ask: palette.amber,
  tool: palette.ink3,
};

/** Cache-efficiency verdict → color: green ok / amber marginal / red leaky,
 *  muted where there is too little to judge. */
export const VERDICT_COLOR: Record<CacheVerdict, string> = {
  efficient: palette.green,
  ok: palette.amberDim,
  leaky: palette.red,
  unrated: palette.ink3,
};

export const KIND_COLOR: Record<TranscriptKind, string> = {
  prompt: palette.amber,
  text: palette.ink,
  thinking: palette.ink3,
  tool_use: palette.amberHi,
  tool_result: palette.blue,
};
