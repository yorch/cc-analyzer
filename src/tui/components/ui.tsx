import { Box, useInput } from "ink";
import { useMemo } from "react";
import { fitHints, wrapText } from "../text.ts";
import { palette, role, tint } from "../theme.ts";
import { useLive } from "../useLive.ts";
import { useTermSize } from "../useTermSize.ts";
import { Text } from "./Text.tsx";

/** The bottom hint bar, always exactly one line: `? help` is appended, and hints
 *  that do not fit are dropped rather than wrapped over the pane above. */
export function KeyBar({
  hints,
  width,
  help = true,
}: {
  hints: string;
  width: number;
  /** Off while a filter takes `?` as text. */
  help?: boolean;
}) {
  const fitted = fitHints(hints, width, help);
  return (
    <Box marginTop={1} flexShrink={0}>
      <Text color={role.muted} wrap="truncate-end">
        {fitted.hints}
        {help && (
          <>
            {" · "}
            <Text color={palette.amberDim}>?</Text> help
          </>
        )}
        {fitted.quit ? " · ctrl-c quit" : ""}
      </Text>
    </Box>
  );
}

/** Text already broken into lines, for screens that budget rows exactly. The
 *  wording is untouched, so mandatory caveats may render through it. */
export function Lines({ lines, color = role.muted }: { lines: string[]; color?: string }) {
  return (
    <Box flexDirection="column" flexShrink={0}>
      {lines.map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static, order-stable lines
        <Text key={i} color={color}>
          {line || " "}
        </Text>
      ))}
    </Box>
  );
}

/** A consistent loading line. */
export function Loading({ label }: { label: string }) {
  return <Text color={role.muted}>{label}…</Text>;
}

/** A consistent empty-state line. */
export function Empty({ label }: { label: string }) {
  return <Text color={role.muted}>{label}</Text>;
}

/** A consistent "showing X–Y / N" indicator; hidden when everything fits. */
export function ScrollRange({
  offset,
  size,
  total,
  hint,
}: {
  offset: number;
  size: number;
  total: number;
  hint?: string;
}) {
  if (total <= size) return null;
  return (
    <Text color={role.muted} wrap="truncate-end">
      {offset + 1}–{Math.min(offset + size, total)} / {total}
      {hint ? ` · ${hint}` : ""}
    </Text>
  );
}

const HELP_SECTIONS: { title: string; keys: [string, string][] }[] = [
  {
    title: "Global",
    keys: [
      ["?", "toggle this help"],
      ["ctrl-c", "quit"],
    ],
  },
  {
    title: "Navigation",
    keys: [
      ["esc", "clear the filter, go back, then focus the nav rail"],
      ["↑/↓ (in rail)", "switch view"],
      ["1-6 (in rail)", "jump to a view"],
      ["↵ / → (in rail)", "focus the list"],
    ],
  },
  {
    title: "Lists (portfolio / projects / sessions / insights)",
    keys: [
      ["type", "filter: every word must match"],
      ["tab / shift-tab", "cycle sort / flip direction"],
      ["↑/↓ · PgUp/PgDn", "move · updates the preview"],
      ["↵", "open (drill in)"],
      ["→ (insights)", "browse the findings and the sessions behind each"],
    ],
  },
  {
    title: "Trends",
    keys: [
      ["tab / 1 / 2 / 3 / 4", "burn / heatmap / calendar / models panel"],
      ["m", "cycle metric (burn / heatmap / calendar)"],
      ["g", "cycle granularity (burn)"],
      ["↑/↓ · j/k", "scroll a panel taller than the terminal"],
    ],
  },
  {
    title: "Tools",
    keys: [
      ["tab / 1 / 2 / 3 / 4", "tools / skills / subagents / reliability panel"],
      ["s", "cycle sort (tools / skills only)"],
      ["↑/↓ · j/k", "move (skills: pick one for its detail) · scroll reliability"],
      ["g / G", "jump to top / bottom"],
    ],
  },
  {
    title: "Session detail",
    keys: [
      ["1 / 2 / 3 / 4 / 5 / 6", "turns / charts / transcript / summary / claude / export"],
      ["u / c / t / s / a / e", "turns / charts / transcript / summary / claude / export"],
      ["→ / tab", "show the turn's steps (turns mode); ← / tab / esc go back"],
      ["o / O", "cycle turn sort / flip direction (turns mode)"],
      ["r / m", "run / switch model (claude mode)"],
      [
        "esc (while running)",
        "cancel the Claude run (leaving the session or opening another one cancels it too)",
      ],
      ["f / r / t / w", "format / redact / transcript / write (export mode)"],
      ["↑/↓ · j/k", "move, or scroll (charts / summary / claude)"],
      ["↵ / space", "expand row (turns / transcript)"],
      ["g / G", "jump to top / bottom"],
    ],
  },
  {
    title: "Session search",
    keys: [
      ["/", "open a session by ID or path, or find one"],
      ["type", "ID, .jsonl path, or words from a title, project or alias (all must match)"],
      ["↵", "open the exact one, or list the matches (type to narrow them)"],
      ["esc", "back, then cancel"],
    ],
  },
  {
    title: "Session charts legend",
    keys: [
      ["▼", "context compaction"],
      ["▲", "flagged turn (interrupted/correction/thrash/tool error)"],
      ["braille rows", "the plotted series (context, burn, …)"],
    ],
  },
];

type HelpLine = { kind: "title" | "key" | "gap"; text: string; desc?: string };

/** Width of the key column. */
const HELP_KEY_CELLS = 24;

/** The cheatsheet flattened to lines so it can be windowed to the terminal height;
 *  a description too long for `width` continues on lines of its own. */
const helpLines = (width: number): HelpLine[] =>
  HELP_SECTIONS.flatMap((sec, i) => [
    ...(i > 0 ? [{ kind: "gap" as const, text: "" }] : []),
    { kind: "title" as const, text: sec.title },
    ...sec.keys.flatMap(([k, desc]) =>
      wrapText(desc, Math.max(16, width - HELP_KEY_CELLS)).map((line, n) => ({
        kind: "key" as const,
        text: n === 0 ? k : "",
        desc: line,
      })),
    ),
  ]);

/** Frame rows the overlay spends on chrome: border (2) + padding (2) + title (1)
 *  + footer (2) + the App's own padding (2). */
const HELP_CHROME_ROWS = 9;
/** Columns around the text: the App's padding, the border and its padding. */
const HELP_CHROME_CELLS = 6;

/**
 * A modal keybinding cheatsheet pinned to the terminal height: it shows a window
 * of the sheet and ↑/↓/PgUp/PgDn scroll it, so a short terminal never overflows
 * the frame. Any other key closes it.
 */
export function HelpOverlay({
  isActive,
  onClose,
  rows,
  columns,
}: {
  isActive: boolean;
  onClose: () => void;
  /** Terminal size; falls back to the live size. */
  rows?: number;
  columns?: number;
}) {
  const live = useTermSize();
  const termRows = rows ?? live.rows;
  const size = Math.max(3, termRows - HELP_CHROME_ROWS);
  const termColumns = columns ?? live.columns;
  const lines = useMemo(() => helpLines(termColumns - HELP_CHROME_CELLS), [termColumns]);
  const maxOffset = Math.max(0, lines.length - size);
  const [offset, setOffset, readOffset] = useLive(0);
  const at = Math.min(offset, maxOffset);
  useInput(
    (_input, key) => {
      const from = Math.min(readOffset(), maxOffset);
      if (key.downArrow) return setOffset(Math.min(maxOffset, from + 1));
      if (key.upArrow) return setOffset(Math.max(0, from - 1));
      if (key.pageDown) return setOffset(Math.min(maxOffset, from + size));
      if (key.pageUp) return setOffset(Math.max(0, from - size));
      onClose();
    },
    { isActive },
  );
  const visible = lines.slice(at, at + size);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={tint(palette.amber)} padding={1}>
      <Text bold color={role.heading}>
        Keybindings
      </Text>
      {visible.map((l, i) => {
        const key = `${at + i}`;
        if (l.kind === "gap") return <Text key={key}> </Text>;
        if (l.kind === "title")
          return (
            <Text key={key} bold color={role.body}>
              {l.text}
            </Text>
          );
        return (
          <Text key={key}>
            <Text color={palette.amberDim}>{l.text.padEnd(HELP_KEY_CELLS)}</Text>
            <Text color={role.muted}>{l.desc}</Text>
          </Text>
        );
      })}
      <Box marginTop={1}>
        <Text color={role.muted} wrap="truncate-end">
          {maxOffset > 0
            ? `↑/↓ PgUp/PgDn scroll (${at + 1}-${at + visible.length}/${lines.length}) · `
            : ""}
          any other key closes
        </Text>
      </Box>
    </Box>
  );
}
