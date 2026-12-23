import type { Database } from "bun:sqlite";
import { Box, useInput } from "ink";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatCount, formatUSD, pctParsed } from "../../cli/format.ts";
import {
  PARSE_COVERAGE_MAX_UNPARSED_SHARE,
  PARSE_COVERAGE_MIN_LINES,
} from "../../core/portfolio-diagnostics.ts";
import {
  type AnalyticsRollup,
  analyticsRollup,
  CORRECTION_CAVEAT,
  type NameUsageRow,
  type ParseCoverageStats,
  parseCoverage,
  SKILL_COST_CAVEAT,
  type SkillUsageRow,
  type ToolUsageRow,
} from "../../core/stats.ts";
import { sparkline, weeklySkillSeries } from "../charts.ts";
import { ScrollView } from "../components/ScrollView.tsx";
import { Text } from "../components/Text.tsx";
import { Lines, ScrollRange } from "../components/ui.tsx";
import { hints, useHints } from "../hints.ts";
import { keyIndex } from "../keys.ts";
import { shellBodyRows, shellBodyWidth } from "../shell/AppShell.tsx";
import { padCells, truncate, truncateStart, wrapText } from "../text.ts";
import { palette, role, tab } from "../theme.ts";
import { useItemWindow } from "../useItemWindow.ts";
import { useLive } from "../useLive.ts";

type Panel = "tools" | "skills" | "subagents" | "reliability";
const PANELS: Panel[] = ["tools", "skills", "subagents", "reliability"];

const TOOL_SORTS = [
  { key: "uses", cmp: (a: ToolUsageRow, b: ToolUsageRow) => b.uses - a.uses },
  { key: "errors", cmp: (a: ToolUsageRow, b: ToolUsageRow) => b.errors - a.errors },
  { key: "err%", cmp: (a: ToolUsageRow, b: ToolUsageRow) => b.errorRate - a.errorRate },
  { key: "sessions", cmp: (a: ToolUsageRow, b: ToolUsageRow) => b.sessions - a.sessions },
  { key: "name", cmp: (a: ToolUsageRow, b: ToolUsageRow) => a.tool.localeCompare(b.tool) },
] as const;

const SKILL_SORTS = [
  {
    key: "invocations",
    cmp: (a: SkillUsageRow, b: SkillUsageRow) => b.invocations - a.invocations,
  },
  { key: "sessions", cmp: (a: SkillUsageRow, b: SkillUsageRow) => b.sessions - a.sessions },
  { key: "projects", cmp: (a: SkillUsageRow, b: SkillUsageRow) => b.projects - a.projects },
  { key: "err%", cmp: (a: SkillUsageRow, b: SkillUsageRow) => b.errorRate - a.errorRate },
  {
    key: "turn $",
    cmp: (a: SkillUsageRow, b: SkillUsageRow) => b.attributedCost - a.attributedCost,
  },
  { key: "session $", cmp: (a: SkillUsageRow, b: SkillUsageRow) => b.totalCost - a.totalCost },
  { key: "name", cmp: (a: SkillUsageRow, b: SkillUsageRow) => a.name.localeCompare(b.name) },
] as const;

interface Props {
  db: Database;
  columns: number;
  /** Terminal rows the shell may fill. */
  rows: number;
  isActive: boolean;
  onBack: () => void;
  /** Says which keys work now, for the key bar. */
  onHints?: (hints: string) => void;
  /** Changes when the indexed rows do: what is on screen is read again. */
  revision?: string;
}

/** Panel strip + the margin below it. */
const STRIP_ROWS = 2;
/** Column titles + the position line under the rows. */
const TABLE_CHROME_ROWS = 2;
/** The selected skill's dates and weekly sparkline. */
const SKILL_DETAIL_ROWS = 2;
/** Fewest list rows worth keeping above the skill detail. */
const MIN_LIST_ROWS = 3;

/** Error-rate color by severity. */
const rateColor = (r: number): string =>
  r >= 0.05 ? palette.red : r >= 0.01 ? palette.amberDim : role.muted;

/** Tool/skill/subagent usage analytics as switchable ranked-list panels. The
 * skills panel goes deeper: invocation/reach/reliability/cost columns plus an
 * adoption detail strip for the selected skill. */
export function ToolsView({ db, columns, rows, isActive, onBack, onHints, revision }: Props) {
  // One table scan feeds the ranked panels; reliability reads the same
  // rollup's tests/retries/thrash/corrections plus a parse-coverage scan.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` says the tables changed
  const { rollup, coverage } = useMemo(
    () => ({ rollup: analyticsRollup(db), coverage: parseCoverage(db) }),
    [db, revision],
  );
  const { tools, skills, subagents } = rollup;

  const [panel, setPanel, readPanel] = useLive<Panel>("tools");
  const [toolSortIdx, setToolSortIdx] = useState(0);
  const [skillSortIdx, setSkillSortIdx] = useState(0);

  const sortedTools = useMemo(
    () => [...tools].sort(TOOL_SORTS[toolSortIdx]?.cmp),
    [tools, toolSortIdx],
  );
  const sortedSkills = useMemo(
    () => [...skills].sort(SKILL_SORTS[skillSortIdx]?.cmp),
    [skills, skillSortIdx],
  );
  const list: (ToolUsageRow | SkillUsageRow | NameUsageRow)[] =
    panel === "tools" ? sortedTools : panel === "skills" ? sortedSkills : subagents;
  const isReliability = panel === "reliability";

  const width = shellBodyWidth(columns);
  const panelRows = Math.max(1, shellBodyRows(rows) - STRIP_ROWS);
  // The skills panel ends in the selected skill's detail and the mandatory cost
  // caveat, both pinned under the table while MIN_LIST_ROWS still fit. On a
  // shorter terminal the caveat becomes the list's last item, reached with G or by
  // moving past the last skill, and the detail goes once even that is too tall.
  const caveatLines = useMemo(() => wrapText(SKILL_COST_CAVEAT, width), [width]);
  const isSkills = panel === "skills" && skills.length > 0;
  const tableRows = panelRows - TABLE_CHROME_ROWS;
  // The pinned strip adds a margin and a divider.
  const pinnedRows = 2 + SKILL_DETAIL_ROWS + caveatLines.length;
  const pinned = isSkills && tableRows - pinnedRows >= MIN_LIST_ROWS;
  const showDetail = pinned || (isSkills && tableRows - SKILL_DETAIL_ROWS >= MIN_LIST_ROWS);
  const caveatInList = isSkills && !pinned;
  const pageSize = Math.max(
    1,
    tableRows - (pinned ? pinnedRows : showDetail ? SKILL_DETAIL_ROWS : 0),
  );

  const win = useItemWindow(
    useMemo(
      () => [...list.map(() => 1), ...(caveatInList ? [caveatLines.length] : [])],
      [list, caveatInList, caveatLines],
    ),
    pageSize,
  );

  // A reindex can reorder the rows: the cursor stays on what it was on.
  const nameAt = (i: number) => {
    const row = list[i];
    return row && ("tool" in row ? row.tool : row.name);
  };
  const selected = useRef<string | undefined>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only for newly read rows; a new sort or panel starts at the top
  useLayoutEffect(() => {
    const name = selected.current;
    if (name === undefined || name === nameAt(win.cursor)) return;
    const at = list.findIndex((_, i) => nameAt(i) === name);
    if (at >= 0) win.select(at);
  }, [rollup]);
  useLayoutEffect(() => {
    selected.current = nameAt(win.cursor);
  });

  const [scrolls, setScrolls] = useState(false);
  const moves = list.length > 1 || caveatInList;
  useHints(
    onHints,
    hints(
      "1-4/tab panel",
      (panel === "tools" || panel === "skills") && list.length > 1 && "s sort",
      isReliability ? scrolls && "↑↓ scroll" : moves && "↑↓ move · g/G jump",
      "esc menu",
      "/ search",
    ),
  );

  const go = (p: Panel) => {
    setPanel(p);
    win.showFrom(0);
  };

  useInput(
    (input, key) => {
      if (key.escape) return onBack();
      if (key.tab) return go(PANELS[(PANELS.indexOf(readPanel()) + 1) % PANELS.length] as Panel);
      const n = keyIndex("1234", input);
      if (n >= 0) return go(PANELS[n] as Panel);
      if (input === "s") {
        if (panel === "tools") setToolSortIdx((i) => (i + 1) % TOOL_SORTS.length);
        else if (panel === "skills") setSkillSortIdx((i) => (i + 1) % SKILL_SORTS.length);
        else return;
        return win.showFrom(0);
      }
      if (isReliability) return; // its ScrollView owns the movement keys
      if (key.downArrow || input === "j") return win.step(1);
      if (key.upArrow || input === "k") return win.step(-1);
      if (input === "g") return win.select(0);
      if (input === "G") return win.select(list.length - (caveatInList ? 0 : 1));
    },
    { isActive },
  );

  // What the 2-cell cursor and the number columns (each with its leading space)
  // leave: 6 columns on the skills panel, 4 on tools, one on subagents.
  const numberCells =
    panel === "skills" ? 8 + 7 + 6 + 7 + 10 + 10 : panel === "tools" ? 9 + 8 + 7 + 8 : 10;
  const nameW = Math.max(8, width - 2 - numberCells);
  const sortKey =
    panel === "tools"
      ? TOOL_SORTS[toolSortIdx]?.key
      : panel === "skills"
        ? SKILL_SORTS[skillSortIdx]?.key
        : undefined;
  // On the caveat below the last skill, the detail stays with that skill.
  const selSkill = showDetail
    ? sortedSkills[Math.min(win.cursor, sortedSkills.length - 1)]
    : undefined;

  const cursor = (absIdx: number) => (absIdx === win.cursor ? "›" : " ");

  /** The visible rows of the active table, and the caveat when it scrolls with them. */
  const tableOf = <T,>(rows: T[], render: (row: T, i: number) => React.ReactNode) =>
    win.rows((i) => {
      const row = rows[i];
      if (row !== undefined) return [render(row, i)];
      return caveatLines.map((line) => (
        <Text key={line} color={role.muted}>
          {line}
        </Text>
      ));
    });

  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        {PANELS.map((p) => (
          <Text key={p} {...(p === panel ? { color: palette.amber } : { color: role.muted })}>
            {tab(p, p === panel)}
          </Text>
        ))}
        <Text color={role.muted}>
          {" "}
          {/* Comparators are hardcoded descending — no reverse toggle here (unlike
           * the list views' tab/shift-tab sort), so the arrow is constant. */}
          {sortKey && list.length > 0 ? `${isActive ? "s " : ""}sort: ${sortKey} ↓` : ""}
          {isActive ? `${sortKey && list.length > 0 ? " · " : ""}tab · 1/2/3/4 · esc menu` : ""}
        </Text>
      </Text>

      <Box marginTop={1} flexDirection="column">
        {isReliability ? (
          <ScrollView height={panelRows} isActive={isActive} onOverflow={setScrolls}>
            <ReliabilityPanel rollup={rollup} coverage={coverage} width={width} />
          </ScrollView>
        ) : list.length === 0 ? (
          <Text color={role.muted}>Nothing recorded in the index.</Text>
        ) : panel === "tools" ? (
          <>
            <Text color={role.muted} wrap="truncate-end">
              {"  "}
              {"TOOL".padEnd(nameW)} {"USES".padStart(8)} {"ERR".padStart(7)} {"ERR%".padStart(6)}{" "}
              {"SESS".padStart(7)}
            </Text>
            {tableOf(sortedTools, (t, i) => (
              <Text key={t.tool} wrap="truncate-end">
                <Text color={palette.amber}>{cursor(i)} </Text>
                <Text color={role.body}>{padCells(truncate(t.tool, nameW), nameW)} </Text>
                <Text color={role.cost}>{formatCount(t.uses).padStart(8)}</Text>{" "}
                <Text color={role.muted}>{formatCount(t.errors).padStart(7)}</Text>{" "}
                <Text color={rateColor(t.errorRate)}>
                  {`${(t.errorRate * 100).toFixed(1)}%`.padStart(6)}
                </Text>{" "}
                <Text color={role.muted}>{formatCount(t.sessions).padStart(7)}</Text>
              </Text>
            ))}
          </>
        ) : panel === "skills" ? (
          <>
            <Text color={role.muted} wrap="truncate-end">
              {"  "}
              {"SKILL".padEnd(nameW)} {"INVOC".padStart(7)} {"SESS".padStart(6)}{" "}
              {"PROJ".padStart(5)} {"ERR%".padStart(6)} {"TURN $".padStart(9)}{" "}
              {"SESS $".padStart(9)}
            </Text>
            {tableOf(sortedSkills, (r, i) => (
              <Text key={r.name} wrap="truncate-end">
                <Text color={palette.amber}>{cursor(i)} </Text>
                <Text color={i === win.cursor ? palette.amber : role.body}>
                  {padCells(truncate(r.name, nameW), nameW)}{" "}
                </Text>
                <Text color={role.cost}>{formatCount(r.invocations).padStart(7)}</Text>{" "}
                <Text color={role.muted}>{formatCount(r.sessions).padStart(6)}</Text>{" "}
                <Text color={role.muted}>{formatCount(r.projects).padStart(5)}</Text>{" "}
                <Text color={rateColor(r.errorRate)}>
                  {`${(r.errorRate * 100).toFixed(1)}%`.padStart(6)}
                </Text>{" "}
                <Text color={role.cost}>{formatUSD(r.attributedCost).padStart(9)}</Text>{" "}
                <Text color={role.muted}>{formatUSD(r.totalCost).padStart(9)}</Text>
              </Text>
            ))}
          </>
        ) : (
          <>
            <Text color={role.muted} wrap="truncate-end">
              {"  "}
              {"SUBAGENT".padEnd(nameW)} {"SESSIONS".padStart(9)}
            </Text>
            {tableOf(subagents, (r, i) => (
              <Text key={r.name} wrap="truncate-end">
                <Text color={palette.amber}>{cursor(i)} </Text>
                <Text color={role.body}>{padCells(truncate(r.name, nameW), nameW)} </Text>
                <Text color={role.cost}>{formatCount(r.sessions).padStart(9)}</Text>
              </Text>
            ))}
          </>
        )}
        {!isReliability && (
          <ScrollRange
            offset={win.offset}
            size={pageSize}
            total={list.length + (caveatInList ? caveatLines.length : 0)}
            hint={caveatInList && isActive ? "G: what the $ columns mean" : undefined}
          />
        )}
      </Box>

      {selSkill && (
        <Box flexDirection="column" marginTop={pinned ? 1 : 0}>
          {pinned && (
            <Text color={role.muted}>{"─".repeat(Math.max(10, Math.min(width, 68)))}</Text>
          )}
          <Text wrap="truncate-end">
            <Text color={palette.amber}>{selSkill.name}</Text>
            <Text color={role.muted}>
              {"  ·  "}first {selSkill.firstUsed ?? "—"} · last {selSkill.lastUsed ?? "—"} ·{" "}
              {`${formatUSD(selSkill.attributedCost)} over ${selSkill.attributedTurns} ` +
                `${selSkill.attributedTurns === 1 ? "turn" : "turns"} · ` +
                `${formatUSD(selSkill.totalCost)} session-scoped`}
            </Text>
          </Text>
          <Text>
            <Text color={role.cost}>
              {sparkline(
                weeklySkillSeries(selSkill.daily),
                Math.max(10, Math.min(columns - 24, 48)),
              )}
            </Text>
            <Text color={role.muted}> invocations / week</Text>
          </Text>
          {/* Mandatory caveats print VERBATIM — Ink wraps long lines. */}
          {pinned && <Lines lines={caveatLines} />}
        </Box>
      )}
    </Box>
  );
}

/** A padded `label   value` line, matching the preview panes' field style. */
function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Text>
      <Text color={role.muted}>{label.padEnd(13)}</Text>
      {children}
    </Text>
  );
}

const pct = (share: number): string => `${(share * 100).toFixed(1)}%`;

/**
 * Reliability at a glance: tests, tool-call churn, the two thrash signals,
 * corrections (with its mandatory caveat), and parse coverage — the same
 * numbers the web Tools view's Reliability/Environment sections and
 * `cc-analyzer stats` report, in compact field lines.
 */
function ReliabilityPanel({
  rollup,
  coverage,
  width,
}: {
  rollup: AnalyticsRollup;
  coverage: ParseCoverageStats;
  width: number;
}) {
  const { tests, retries, thrash, corrections } = rollup;
  const cov = coverage.summary;
  const newest = coverage.byVersion[0];
  // Same thresholds as the parse-coverage-drop portfolio rule, so this panel
  // and the diagnostic can never disagree about when the parser is behind.
  const parserBehind =
    newest !== undefined &&
    newest.lines >= PARSE_COVERAGE_MIN_LINES &&
    newest.unparsedShare >= PARSE_COVERAGE_MAX_UNPARSED_SHARE;
  if (cov.sessions === 0) {
    return <Text color={role.muted}>Nothing recorded in the index.</Text>;
  }
  return (
    <Box flexDirection="column">
      <Line label="tests">
        {tests.runs > 0 ? (
          <>
            <Text color={role.body}>{formatCount(tests.runs)} runs</Text>
            <Text color={role.muted}>
              {" "}
              · {formatCount(tests.failures)} failed ({pct(tests.failureRate)}) ·{" "}
              {formatCount(tests.sessions)} sessions
            </Text>
          </>
        ) : (
          <Text color={role.muted}>none detected</Text>
        )}
      </Line>
      <Line label="churn">
        {retries.total > 0 ? (
          <>
            <Text color={role.body}>{formatCount(retries.total)} repeated identical calls</Text>
            <Text color={role.muted}>
              {" "}
              in {formatCount(retries.sessions)} sessions
              {retries.byTool[0]
                ? ` · worst ${retries.byTool[0].tool} (${formatCount(retries.byTool[0].retries)})`
                : ""}
            </Text>
          </>
        ) : (
          <Text color={role.muted}>none</Text>
        )}
      </Line>
      <Line label="test thrash">
        {thrash.testThrashSessions > 0 ? (
          <>
            <Text color={role.body}>
              {formatCount(thrash.testThrashSessions)} sessions with 3+ failing test runs in a row
            </Text>
            <Text color={role.muted}> · worst streak {thrash.worstTestFailStreak}</Text>
          </>
        ) : (
          <Text color={role.muted}>none</Text>
        )}
      </Line>
      <Line label="re-reads">
        {thrash.redundantReads > 0 ? (
          <>
            <Text color={role.body}>{formatCount(thrash.redundantReads)} redundant reads</Text>
            <Text color={role.muted}>
              {" "}
              · {formatCount(thrash.rereadSessions)} reread-heavy sessions
            </Text>
          </>
        ) : (
          <Text color={role.muted}>none</Text>
        )}
      </Line>
      {thrash.topRereadFiles.slice(0, 3).map((f) => (
        <Text key={f.file}>
          <Text color={role.muted}>{"".padEnd(13)}</Text>
          <Text color={role.body}>{String(f.sessions).padStart(3)}× </Text>
          <Text color={role.muted}>{truncateStart(f.file, Math.max(16, width - 18))}</Text>
        </Text>
      ))}
      {thrash.redundantReads > 0 && (
        <Text color={role.muted}>
          {"".padEnd(13)}every re-read loads the whole file into context again
        </Text>
      )}
      <Box marginTop={1} flexDirection="column">
        <Line label="corrections">
          {corrections.turns > 0 ? (
            <>
              <Text color={role.body}>{pct(corrections.correctionShare)}</Text>
              <Text color={role.muted}>
                {" "}
                of {formatCount(corrections.turns)} turns (
                {formatCount(corrections.correctionTurns)}) · {formatCount(corrections.sessions)}{" "}
                sessions · {formatCount(corrections.interruptionTurns)} interrupted mid-flight
              </Text>
            </>
          ) : (
            <Text color={role.muted}>no turns recorded</Text>
          )}
        </Line>
        {/* Mandatory caveat prints VERBATIM — Ink wraps long lines. */}
        <Text color={role.muted}>{CORRECTION_CAVEAT}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Line label="parse cover">
          <Text color={role.body}>{pctParsed(cov.unparsedShare)} parsed</Text>
          <Text color={role.muted}>
            {" "}
            of {formatCount(cov.lines)} lines · {formatCount(cov.parseErrors)} unreadable ·{" "}
            {formatCount(cov.unknownEvents)} unknown events
          </Text>
        </Line>
        {newest && (
          <Line label="">
            <Text color={role.muted}>
              newest {newest.version}: {pctParsed(newest.unparsedShare)} parsed of{" "}
              {formatCount(newest.lines)} lines
            </Text>
            {parserBehind && (
              <Text color={role.accent}> · parser behind — run cc-analyzer update</Text>
            )}
          </Line>
        )}
      </Box>
    </Box>
  );
}
