import { Box } from "ink";
import type { ReactNode } from "react";
import { VERSION } from "../../core/version.ts";
import { Text } from "../components/Text.tsx";
import { KeyBar } from "../components/ui.tsx";
import { cells, truncateStart } from "../text.ts";
import { palette, plain, tint } from "../theme.ts";
import { type LayoutMode, layoutMode } from "../useTermSize.ts";

export interface NavEntry {
  key: string;
  label: string;
  icon: string;
}

interface Props {
  /** Location line, e.g. "portfolio ▸ projects". */
  breadcrumb: string;
  entries: NavEntry[];
  active: string;
  /** Context-specific key hints; `? help · ctrl-c quit` is appended. */
  keyHints: string;
  /** Whether `?` opens the help right now. */
  helpKey?: boolean;
  columns: number;
  /** Terminal height; the shell is pinned to it so it never overflows the viewport. */
  rows: number;
  /** Whether the nav rail (vs. the body) currently has input focus. */
  railFocused?: boolean;
  /** Optional band under the title bar (e.g. the portfolio lede). */
  lede?: ReactNode;
  /** Optional one-line status notice under the title bar. */
  notice?: string;
  children: ReactNode;
}

/** Fixed rail widths, border, padding and margin included. */
const RAIL_WIDTH: Record<LayoutMode, number> = { full: 16, compact: 6, narrow: 0 };

/** Columns the body may fill beside the rail, inside the App's padding. */
export const shellBodyWidth = (columns: number): number =>
  Math.max(10, columns - 2 - RAIL_WIDTH[layoutMode(columns)]);

/**
 * Rows left for the body: the terminal minus the App's padding (2), the title
 * bar, the body's top margin and the key bar with its margin. Every one of those
 * is a single line whatever the width, so this is exact.
 */
export const shellBodyRows = (rows: number): number => Math.max(1, rows - 6);

/**
 * The persistent app chrome: title bar · breadcrumb · nav rail · key bar.
 *
 * The whole shell is pinned to the terminal height and the body between the
 * title/lede and the key bar flex-grows and clips its overflow. This keeps the
 * title bar and key bar always on screen and stops the frame from ever growing
 * taller than the viewport (which would make the terminal scroll the header
 * off the top). The caller sizes the scrollable list via `pageSize` so content
 * fits without relying on the clip. Content that does overflow is clipped at the
 * bottom: it sits in a box that does not shrink, because Ink would otherwise
 * squeeze its rows on top of each other.
 */
export function AppShell({
  breadcrumb,
  entries,
  active,
  keyHints,
  helpKey = true,
  columns,
  rows,
  railFocused = false,
  lede,
  notice,
  children,
}: Props) {
  const mode = layoutMode(columns);
  return (
    <Box flexDirection="column" height={Math.max(1, rows - 2)} overflow="hidden">
      <TitleBar breadcrumb={breadcrumb} width={columns - 2} />
      {notice ? (
        <Box flexShrink={0}>
          <Text color={palette.amberDim} wrap="truncate-end">
            ◇ {notice}
          </Text>
        </Box>
      ) : null}
      {lede ? <Box flexShrink={0}>{lede}</Box> : null}
      <Box marginTop={1} flexGrow={1} overflow="hidden">
        {mode !== "narrow" && (
          <NavRail entries={entries} active={active} mode={mode} focused={railFocused} />
        )}
        <Box flexDirection="column" flexGrow={1} overflow="hidden">
          <Box flexDirection="column" flexShrink={0}>
            {children}
          </Box>
        </Box>
      </Box>
      <KeyBar hints={keyHints} width={columns - 2} help={helpKey} />
    </Box>
  );
}

function TitleBar({ breadcrumb, width }: { breadcrumb: string; width: number }) {
  const name = `◆ cc-analyzer v${VERSION}`;
  return (
    <Box justifyContent="space-between" flexShrink={0} height={1}>
      <Box flexShrink={0}>
        <Text bold color={palette.amber}>
          ◆ cc-analyzer <Text color={palette.ink3}>v{VERSION}</Text>
        </Text>
      </Box>
      <Text color={palette.ink3}>
        {truncateStart(breadcrumb, Math.max(0, width - cells(name) - 2))}
      </Text>
    </Box>
  );
}

function NavRail({
  entries,
  active,
  mode,
  focused,
}: {
  entries: NavEntry[];
  active: string;
  mode: LayoutMode;
  focused: boolean;
}) {
  const compact = mode === "compact";
  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      width={RAIL_WIDTH[mode] - 1}
      borderStyle="single"
      borderColor={tint(focused ? palette.amber : palette.line)}
      borderTop={false}
      borderBottom={false}
      borderLeft={false}
      paddingRight={1}
      marginRight={1}
    >
      {entries.map((e) => {
        const on = e.key === active;
        const fg = on ? palette.bg : palette.ink2;
        // Without colour the marker is the only sign of the active view.
        const marker = on && focused ? "❯" : on && plain() ? "›" : " ";
        return (
          <Text
            key={e.key}
            wrap="truncate-end"
            color={fg}
            backgroundColor={on ? palette.amber : undefined}
          >
            {marker} {e.icon}
            {compact ? "" : ` ${e.label}`}
          </Text>
        );
      })}
    </Box>
  );
}
