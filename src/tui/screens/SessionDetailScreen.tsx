import { resolve } from "node:path";
import { Box, useInput } from "ink";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  errorRate,
  formatCount,
  formatDuration,
  formatSignedUSD,
  formatTokens,
  formatUSD,
  pct,
} from "../../cli/format.ts";
import type { SessionAnalysis } from "../../core/analyze.ts";
import { analyzeSession } from "../../core/analyze.ts";
import {
  buildBurnSeries,
  buildCacheSeries,
  buildContextGrowth,
  buildContextSeries,
  buildGapMarkers,
  buildTurnSeries,
  burstAttributionNote,
  type ContextGrowthEntry,
  cacheHitPct,
  groupSidechainBursts,
  headroomTarget,
  modelMixRows,
  pctOfLimit,
  projectHeadroom,
  shareOf,
  summarizeCompactions,
  type TurnCostShape,
  turnCostShape,
  turnFlags,
} from "../../core/chart-series.ts";
import {
  ANALYSIS_MODELS,
  CLAUDE_NOT_FOUND_MESSAGE,
  resolveClaudeBinary,
  runClaudeAnalysis,
  type Spawner,
} from "../../core/claude-handoff.ts";
import { type CostBasis, costFramingNote } from "../../core/cost-framing.ts";
import { openDb } from "../../core/db.ts";
import { sessionSourceAt, sessionTree } from "../../core/discover.ts";
import { writePrivateFile } from "../../core/export.ts";
import { parseSessionTree } from "../../core/parser.ts";
import { getAnalysisModel, getCostBasis, setAnalysisModel } from "../../core/prefs.ts";
import { cacheTokens, ioTokens, type PricingTable } from "../../core/pricing.ts";
import type { IndexedSession } from "../../core/queries.ts";
import { ownValue } from "../../core/records.ts";
import { buildSessionDiagnostics } from "../../core/session-diagnostics.ts";
import { sessionExporter, sessionExportFilename } from "../../core/session-export.ts";
import {
  OUTCOME_CAVEAT,
  outcomeRows,
  sessionOutcomes,
  sessionWhatIf,
  whatIfNotes,
} from "../../core/session-insights.ts";
import { sessionCostRank } from "../../core/stats.ts";
import {
  CONTEXT_GROWTH_CAVEAT,
  CORRECTION_CAVEAT,
  FULL_EXPORT_NOTE,
  REDACTED_EXPORT_NOTE,
  SKILL_COST_CAVEAT,
  WHATIF_CAVEAT,
  type WhatIfRepricing,
} from "../../core/stats-types.ts";
import type { TurnStep } from "../../core/steps.ts";
import { singleLine, stripControl } from "../../core/terminal-text.ts";
import { buildTranscript, type TranscriptItem } from "../../core/transcript.ts";
import { brailleChart, markerRow, sparkline } from "../charts.ts";
import { ScrollView } from "../components/ScrollView.tsx";
import { Text } from "../components/Text.tsx";
import { KeyBar, Lines, Loading, ScrollRange } from "../components/ui.tsx";
import { hints, useHints } from "../hints.ts";
import { clampWindow } from "../scroll.ts";
import { masterRowWidth, masterWidth } from "../shell/MasterDetail.tsx";
import { cells, padCells, plural, truncate, wrapText } from "../text.ts";
import {
  KIND_COLOR,
  palette,
  pick,
  plain,
  role,
  STEP_COLOR,
  STEP_ICON,
  selection,
  tab,
  tint,
} from "../theme.ts";
import { useItemWindow } from "../useItemWindow.ts";
import { useLive } from "../useLive.ts";
import { type SortField, useSort } from "../useSort.ts";
import { layoutMode } from "../useTermSize.ts";

interface Props {
  session: IndexedSession;
  pricing: PricingTable;
  isActive: boolean;
  columns: number;
  rows: number;
  onBack: () => void;
  /** Reports whether a Claude run is going on, which leaving the session ends. */
  onClaudeRunning?: (running: boolean) => void;
  /** Frames the dollars of the summary tab; never changes them. */
  costBasis?: CostBasis;
  /** Stands in for the local `claude` in tests. */
  claudeSeams?: ClaudeSeams;
}

export interface ClaudeSeams {
  resolve?: () => string | undefined;
  spawn?: Spawner;
}

type Mode = "turns" | "charts" | "transcript" | "summary" | "claude" | "export";

type ExportFormat = "md" | "html" | "json";

interface Loaded {
  analysis: SessionAnalysis;
  transcript: TranscriptItem[];
  events: import("../../core/events.ts").SessionEvent[];
  coverage: import("../../core/events.ts").ParseCoverage | undefined;
  errors: import("../../core/parser.ts").ParseError[];
  /** False for an orphan: only its subagent transcripts are left. */
  parentExists: boolean;
}

/** Rows the screen spends around the active tab: the App's padding (2), title,
 *  vitals, tab row and footer, and the margins above the last two and the body.
 *  Each is a single line whatever the width. */
const SCREEN_CHROME_ROWS = 9;

/** Burst rows the summary pane shows before collapsing to "+N more", so a
 *  subagent-heavy session doesn't bury the diagnostics below the table. */
const BURST_ROWS_SHOWN = 5;

/** How many top turns the ranked turns header sums into its "top N = X%" read.
 *  Five is the smallest count that reliably says something about a real
 *  session and still fits beside the sort indicator on a narrow terminal. */
const PARETO_ROWS = 5;

/** Context-growth contributors named on the turns detail line. Two fits a
 *  narrow pane; the rest are visible in `analyze`'s Context growth table. */
const GROWTH_ENTRIES_SHOWN = 2;

/** Step rows that must remain before the context-growth lines may show. */
const MIN_STEP_ROWS = 4;

/** Stable empty list, so memos keyed on a turn's steps hold when there is none. */
const NO_STEPS: TurnStep[] = [];

export function SessionDetailScreen({
  session,
  pricing,
  isActive,
  columns,
  rows,
  onBack,
  onClaudeRunning,
  costBasis = "api",
  claudeSeams,
}: Props) {
  const [data, setData] = useState<Loaded | null>(null);
  const [mode, setMode] = useState<Mode>("turns");
  // The turns pane's cursor, lifted to the screen so `t` can open the
  // transcript AT that turn rather than at the top — the TUI half of the web's
  // charts/turns → transcript trail. The nonce makes a repeat request a new
  // event, exactly as the web focus protocol does.
  const [, setSelectedTurn, readSelectedTurn] = useLive(0);
  // What the tabs say about their keys, for the key bar.
  const [turnsPane, setTurnsPane] = useState<"turns" | "steps">("turns");
  const [turnsHints, setTurnsHints] = useState("");
  const [transcriptHints, setTranscriptHints] = useState("");
  const [scrolls, setScrolls] = useState(false);
  const [transcriptFocus, setTranscriptFocus] = useState<{ turn: number; nonce: number } | null>(
    null,
  );
  const openTranscriptAt = (turn: number) => {
    setTranscriptFocus((prev) => ({ turn, nonce: (prev?.nonce ?? 0) + 1 }));
    setMode("transcript");
  };

  const [loadError, setLoadError] = useState<string | null>(null);
  // The Claude run lives here, not in ClaudeView, so it carries on across tabs
  // (it is paid for) and is cancelled only by esc on its tab, or by leaving the
  // session or the TUI.
  const claude = useClaudeRun(session.path, claudeSeams);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    (async () => {
      try {
        // The whole tree, so a session's subagent spend is part of its detail.
        const source = await sessionSourceAt(session.path);
        const { events, coverage, errors } = await parseSessionTree(sessionTree(source));
        const analysis = analyzeSession(events, pricing, { coverage, agentMeta: source.agentMeta });
        const transcript = buildTranscript(events);
        if (!cancelled) {
          const { parentExists } = source;
          setData({ analysis, transcript, events, coverage, errors, parentExists });
        }
      } catch (err) {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session.path, pricing]);

  const claudeRunning = claude.state.running;
  useEffect(() => {
    if (!claudeRunning) return;
    onClaudeRunning?.(true);
    return () => onClaudeRunning?.(false);
  }, [claudeRunning, onClaudeRunning]);

  // Before the data arrives (or when it fails to) the mode keys are inert, but
  // esc must still leave the screen.
  useInput(
    (_input, key) => {
      if (key.escape) onBack();
    },
    { isActive: isActive && !data },
  );

  // Mode switching lives here; each mode owns its own cursor/scroll and handles
  // esc itself (steps→turns→close for turns mode; back-to-turns for the others).
  useInput(
    (input, key) => {
      // Export mode owns `t` (include-transcript toggle); the global
      // jump-to-transcript shortcut must not shadow it.
      if (input === "t" && mode !== "export") return openTranscriptAt(readSelectedTurn());
      if (input === "s") return setMode("summary");
      if (input === "c") return setMode("charts");
      if (input === "a") return setMode("claude");
      if (input === "e" || input === "6") return setMode("export");
      if (input === "u" || input === "1") return setMode("turns");
      if (input === "2") return setMode("charts");
      if (input === "3") return openTranscriptAt(readSelectedTurn());
      if (input === "4") return setMode("summary");
      if (input === "5") return setMode("claude");
      // Esc while a Claude run is in flight cancels the run (ClaudeView), it
      // does not leave the tab.
      if (key.escape && mode === "claude" && claudeRunning) return;
      if (key.escape && mode !== "turns") return setMode("turns");
    },
    { isActive: isActive && !!data },
  );

  // Computed at the screen boundary (has `pricing`) and handed down as a prop
  // — SummaryView only sees the analysis otherwise.
  const whatIf = useMemo<WhatIfRepricing | undefined>(
    () => (data ? sessionWhatIf(data.analysis, pricing) : undefined),
    [data, pricing],
  );

  if (loadError)
    return (
      <Box flexDirection="column">
        <Text color={palette.red}>Could not load session: {loadError}</Text>
        <Text color={role.muted}>esc back · ctrl-c quit</Text>
      </Box>
    );
  if (!data)
    return (
      <Box flexDirection="column">
        <Loading label="Loading session" />
        <Text color={role.muted}>esc back · ctrl-c quit</Text>
      </Box>
    );
  const { analysis } = data;
  const width = columns - 2;
  const skipped = data.errors.length;
  const bodyRows = Math.max(1, rows - SCREEN_CHROME_ROWS - (skipped > 0 ? 1 : 0));

  return (
    <Box flexDirection="column" height={Math.max(1, rows - 2)} overflow="hidden">
      {/* The chrome never shrinks; only the tab's body gives way. */}
      <Box flexDirection="column" flexShrink={0}>
        <Text bold color={role.heading} wrap="truncate-end">
          {truncate(analysis.title ?? session.sessionId ?? "(untitled)", width)}
        </Text>
        <SummaryBand a={analysis} />
        {skipped > 0 && (
          <Text color={role.error} wrap="truncate-end">
            ! {plural(skipped, "unreadable line")} skipped, totals may be low · cc-analyzer doctor{" "}
            {"<id>"}
          </Text>
        )}
        <Box marginTop={1} height={1} overflow="hidden">
          {(["turns", "charts", "transcript", "summary", "claude", "export"] as Mode[]).map((m) => (
            <Text key={m} {...(m === mode ? selection(true) : { color: role.muted })}>
              {m === "claude" && claudeRunning
                ? // Same width either way: the ellipsis takes the trailing space.
                  tab(`${m}…`, m === mode).slice(0, m === mode && plain() ? undefined : -1)
                : tab(m, m === mode)}
            </Text>
          ))}
        </Box>
      </Box>
      <Box marginTop={1} flexGrow={1} flexDirection="column" overflow="hidden">
        {/* Hidden, not unmounted, behind the other tabs: the turn cursor, sort and
         * expanded steps are where the reader left them. */}
        <Box flexDirection="column" flexShrink={0} display={mode === "turns" ? "flex" : "none"}>
          {analysis.turns.length === 0 ? (
            <NoTurns
              data={data}
              isActive={isActive && mode === "turns"}
              onBack={onBack}
              width={width}
            />
          ) : (
            <TurnsPane
              a={analysis}
              columns={columns}
              rows={bodyRows}
              isActive={isActive && mode === "turns"}
              onBack={onBack}
              onSelectTurn={setSelectedTurn}
              onPane={setTurnsPane}
              onHints={setTurnsHints}
            />
          )}
        </Box>
        {mode === "charts" && (
          <ScrollView height={bodyRows} isActive={isActive} onOverflow={setScrolls}>
            <ChartsView a={analysis} columns={columns} rows={bodyRows} />
          </ScrollView>
        )}
        {mode === "transcript" && (
          <TranscriptView
            items={data.transcript}
            width={width}
            rows={bodyRows}
            isActive={isActive}
            a={analysis}
            focus={transcriptFocus}
            onHints={setTranscriptHints}
          />
        )}
        {mode === "summary" && (
          <ScrollView height={bodyRows} isActive={isActive} onOverflow={setScrolls}>
            <SummaryView a={analysis} whatIf={whatIf} costBasis={costBasis} />
          </ScrollView>
        )}
        {mode === "claude" && (
          <ClaudeView
            a={analysis}
            whatIf={whatIf}
            run={claude}
            isActive={isActive}
            width={width}
            rows={bodyRows}
            claudeBin={claude.claudeBin}
            onOverflow={setScrolls}
          />
        )}
        {mode === "export" && (
          <ExportView
            key={`${session.path}-${mode}`}
            analysis={analysis}
            events={data.events}
            coverage={data.coverage}
            errors={data.errors}
            pricing={pricing}
            path={session.path}
            sessionId={session.sessionId ?? analysis.sessionId ?? "session"}
            isActive={isActive}
            rows={bodyRows}
            onOverflow={setScrolls}
          />
        )}
      </Box>
      <KeyBar
        width={width}
        hints={footerHints({
          mode,
          leaves: mode === "turns" && (analysis.turns.length === 0 || turnsPane === "turns"),
          running: claudeRunning,
          tabHints:
            mode === "turns"
              ? analysis.turns.length === 0
                ? "1-6 tabs · esc back"
                : turnsHints
              : mode === "transcript"
                ? transcriptHints
                : scrolls
                  ? "↑↓ scroll"
                  : "",
          canRun: claude.claudeBin !== undefined,
        })}
      />
    </Box>
  );
}

/** The key hints of the screen. While a Claude run is going on behind another
 *  tab, they say so first (hints are dropped from the end), and that leaving the
 *  session ends it. */
function footerHints({
  mode,
  leaves,
  running,
  tabHints,
  canRun,
}: {
  mode: Mode;
  /** Esc closes the session from here. */
  leaves: boolean;
  running: boolean;
  /** The keys that work in the tab as it is now. */
  tabHints: string;
  canRun: boolean;
}): string {
  if (mode === "claude")
    return running
      ? hints(tabHints, "esc cancel run", "1-6 tabs (run goes on)")
      : hints(canRun && "r run · m model", tabHints, "1-6 tabs", "esc turns");
  const away = running && `claude running${leaves ? ", esc ends it" : " (5)"}`;
  if (mode === "turns") return hints(away, tabHints);
  if (mode === "export")
    return hints(
      away,
      "w write · f format · r redact · t transcript",
      tabHints,
      "1-5 tabs",
      "esc turns",
    );
  return hints(away, tabHints, "1-6 tabs", "esc turns");
}

/** One-line vitals for the session, always visible above the body. */
function SummaryBand({ a }: { a: SessionAnalysis }) {
  // The number the charts tab shows, not cached tokens over all tokens: that is
  // near 100% in any long session, however often the cache was missed.
  const hit = useMemo(() => cacheHitPct(a), [a]);
  const models = Object.keys(a.models).join(", ") || "-";
  return (
    <Text color={role.muted} wrap="truncate-end">
      <Text color={role.cost}>{formatUSD(a.totals.cost.total)}</Text>
      {a.totals.cost.estimated ? " (est)" : ""} · {plural(a.totals.turns, "turn")} ·{" "}
      {plural(a.totals.apiCalls, "call")} · {plural(a.totals.toolCalls, "tool")} · cache hit{" "}
      {hit === undefined ? "—" : `${hit}%`} · {truncate(models, 28)} ·{" "}
      {formatDuration(a.durationMs)}
    </Text>
  );
}

/** Why a session has nothing to list, since "0 turns" next to a real cost reads
 *  like a bug. */
function noTurnsReason({ analysis, transcript, parentExists }: Loaded): string {
  const { cost, apiCalls } = analysis.totals;
  if (!parentExists && apiCalls > 0)
    return (
      "The main transcript of this session no longer exists; only its subagent transcripts are " +
      `left (${plural(apiCalls, "call")}, ${formatUSD(cost.total)}). There are no prompts to list ` +
      "as turns: open the transcript or summary tab to see that work."
    );
  if (apiCalls === 0 && transcript.length === 0)
    return "This session file holds no prompts and no API calls, so there is nothing to show.";
  return "This session has no human prompts, so there are no turns. The transcript tab shows what it does contain.";
}

function NoTurns({
  data,
  isActive,
  onBack,
  width,
}: {
  data: Loaded;
  isActive: boolean;
  onBack: () => void;
  width: number;
}) {
  useInput(
    (_input, key) => {
      if (key.escape) onBack();
    },
    { isActive },
  );
  return <Lines lines={wrapText(noTurnsReason(data), width)} />;
}

interface TurnRow {
  index: number;
  cost: number;
  calls: number;
  tokens: number;
  wallMs: number;
  prompt: string;
  steps: TurnStep[];
  /** What this turn's cost is made of, from the shared `turnCostShape`. */
  shape: TurnCostShape | undefined;
  /** Per-call context growth issued in this turn, biggest first. */
  growth: ContextGrowthEntry[];
}

function turnRows(a: SessionAnalysis): TurnRow[] {
  const shapes = new Map(buildTurnSeries(a).map((p) => [p.index, turnCostShape(p)]));
  const growth = new Map<number, ContextGrowthEntry[]>();
  for (const entry of buildContextGrowth(a).entries) {
    const list = growth.get(entry.turnIndex) ?? [];
    list.push(entry);
    growth.set(entry.turnIndex, list);
  }
  for (const list of growth.values()) list.sort((x, y) => y.deltaTokens - x.deltaTokens);
  return a.turns.map((t) => {
    const start = t.startTime ? Date.parse(t.startTime) : Number.NaN;
    const end = t.endTime ? Date.parse(t.endTime) : Number.NaN;
    return {
      index: t.index,
      cost: t.cost.total,
      calls: t.apiCalls.length,
      tokens: ioTokens(t.tokens) + cacheTokens(t.tokens),
      wallMs: Number.isNaN(start) || Number.isNaN(end) ? 0 : end - start,
      prompt: t.prompt,
      steps: t.apiCalls.flatMap((c) => c.steps),
      shape: shapes.get(t.index),
      growth: growth.get(t.index) ?? [],
    };
  });
}

/** Sort keys for the turns list. `index` leads because a session is a
 *  narrative — ranking by cost is the added lens, one `o` away. */
const TURN_SORT_FIELDS: SortField<TurnRow>[] = [
  { key: "index", label: "turn", value: (t) => t.index },
  { key: "cost", label: "cost", value: (t) => t.cost },
  { key: "tokens", label: "tokens", value: (t) => t.tokens },
  { key: "calls", label: "calls", value: (t) => t.calls },
  { key: "time", label: "time", value: (t) => t.wallMs },
];

/** Turns list (master) → selected turn's steps (detail), with a turns↔steps
 * focus toggle mirroring the app shell's rail↔body model. */
function TurnsPane({
  a,
  columns,
  rows: bodyRows,
  isActive,
  onBack,
  onSelectTurn,
  onPane,
  onHints,
}: {
  a: SessionAnalysis;
  columns: number;
  /** Rows this pane may fill. */
  rows: number;
  isActive: boolean;
  onBack: () => void;
  /** Reports the highlighted turn's index so the screen can open other modes
   *  at the same turn. Sorting reorders rows, so this is the turn's own index,
   *  never its position in the list. */
  onSelectTurn?: (turnIndex: number) => void;
  /** Reports which half has the keyboard, for the key bar. */
  onPane?: (pane: "turns" | "steps") => void;
  onHints?: (hints: string) => void;
}) {
  const all = useMemo(() => turnRows(a), [a]);
  // Ascending by default so the list opens in session order; `o` cycles the
  // key and `O` flips the direction (tab is already the turns↔steps toggle).
  const sort = useSort(TURN_SORT_FIELDS, 1);
  const rows = sort.sorted(all);
  const sessionCost = a.totals.cost.total;
  const [pane, setPane, readPane] = useLive<"turns" | "steps">("turns");
  const [turnWin, setTurnWin, readTurnWin] = useLive({ cursor: 0, offset: 0 });
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const wide = layoutMode(columns) !== "narrow";
  // Minus the list's own header and range lines.
  const pageSize = Math.max(1, bodyRows - 2);

  const clampTurns = (w: { cursor: number; offset: number }) =>
    clampWindow(w.cursor, w.offset, pageSize, rows.length);
  const { cursor: activeTurn, offset: turnOff } = clampTurns(turnWin);
  const turn = rows[activeTurn];
  const steps = turn?.steps ?? NO_STEPS;
  // Side by side the detail pane gets what the master and its margin leave;
  // below that breakpoint one pane shows at a time and takes the full width.
  const detailWidth = Math.max(10, columns - 2 - (wide ? masterWidth(columns) + 1 : 0));

  // "+47.0k after call 2 (Read)" — the biggest few contributors in this turn.
  const growthLine = (turn?.growth ?? [])
    .slice(0, GROWTH_ENTRIES_SHOWN)
    .map(
      (e) =>
        `+${formatCount(e.deltaTokens)} after call ${e.callIndex + 1}` +
        (e.steps.length > 0 ? ` (${truncate(e.steps.join(", "), 28)})` : ""),
    )
    .join(" · ");
  // Lines above the steps come OUT of the step list's height. The growth figure
  // and its mandatory caveat (verbatim, so it wraps) show together or not at all,
  // and only when they leave room to read the steps.
  const growthCaveat = growthLine ? wrapText(CONTEXT_GROWTH_CAVEAT, detailWidth) : [];
  const stepRows = bodyRows - 2 - (turn?.shape ? 1 : 0); // heading + range line
  const showGrowth =
    growthLine !== "" &&
    stepRows - 1 - growthCaveat.length >= Math.min(MIN_STEP_ROWS, steps.length);
  const detailPageSize = Math.max(1, stepRows - (showGrowth ? 1 + growthCaveat.length : 0));
  const stepBodies = useMemo(
    () =>
      steps.map((step, i) =>
        expanded.has(i)
          ? stepDetailLines(step).flatMap((l) => wrapText(l, Math.max(8, detailWidth - 4)))
          : [],
      ),
    [steps, expanded, detailWidth],
  );
  const stepWin = useItemWindow(
    useMemo(() => stepBodies.map((lines) => 1 + lines.length), [stepBodies]),
    detailPageSize,
  );
  const showPane = (next: "turns" | "steps") => {
    setPane(next);
    onPane?.(next);
  };
  // `selectTurn` covers every move, but the pane's opening row (and the row
  // under the cursor after a re-sort) never passes through it.
  const selectedIndex = turn?.index;
  useEffect(() => {
    if (selectedIndex !== undefined) onSelectTurn?.(selectedIndex);
  }, [selectedIndex, onSelectTurn]);

  const selectTurn = (next: number) => {
    const n = Math.max(0, Math.min(next, rows.length - 1));
    setTurnWin(clampTurns({ cursor: n, offset: clampTurns(readTurnWin()).offset }));
    stepWin.showFrom(0);
    setExpanded(new Set());
    const row = rows[n];
    if (row) onSelectTurn?.(row.index);
  };

  useInput(
    (input, key) => {
      if (readPane() === "turns") {
        const at = clampTurns(readTurnWin()).cursor;
        if (key.downArrow || input === "j") return selectTurn(at + 1);
        if (key.upArrow || input === "k") return selectTurn(at - 1);
        if (input === "g") return selectTurn(0);
        if (input === "G") return selectTurn(rows.length - 1);
        // Re-ordering moves rows under the cursor, so both keys reset the
        // selection to the top rather than leaving it on an arbitrary turn.
        if (input === "o") {
          sort.cycle();
          return selectTurn(0);
        }
        if (input === "O") {
          sort.reverse();
          return selectTurn(0);
        }
        // On a narrow terminal the detail pane is otherwise invisible, so it opens
        // even for a turn with no steps.
        const hasSteps = (rows[at]?.steps.length ?? 0) > 0;
        if ((key.rightArrow || key.tab || key.return) && (hasSteps || !wide))
          return showPane("steps");
        if (key.escape) return onBack();
        return;
      }
      // pane === "steps"
      if (key.leftArrow || key.tab || key.escape) return showPane("turns");
      if (key.downArrow || input === "j") return stepWin.step(1);
      if (key.upArrow || input === "k") return stepWin.step(-1);
      if (input === "g") return stepWin.select(0);
      if (input === "G") return stepWin.select(steps.length - 1);
      if (key.return || input === " ") {
        const at = stepWin.current();
        setExpanded((prev) => toggle(prev, at));
      }
    },
    { isActive },
  );

  const step = steps[stepWin.cursor];
  useHints(
    onHints,
    pane === "turns"
      ? hints(
          rows.length > 1 && "↑↓ turn",
          (steps.length > 0 || !wide) && "→/tab steps",
          "t read turn",
          rows.length > 1 && "o/O sort",
          "1-6 tabs",
          rows.length > 1 && "g/G jump",
          "esc back",
        )
      : hints(
          (steps.length > 1 || !stepWin.fits) && "↑↓ step",
          step && hasDetail(step) && "↵ expand",
          steps.length > 1 && "g/G jump",
          "esc back to turns",
          "1-6 tabs",
        ),
  );

  const indexW = String(rows.length).length;
  // marker, "#N", cost, share, with the spaces between them.
  const promptW = Math.max(8, masterRowWidth(columns) - (2 + 1 + indexW + 1 + 8 + 1 + 4 + 1));
  // A running share reads as a Pareto only while the list is ranked descending
  // by the very column it accumulates; in session order it would just be a
  // burn curve wearing a share's label, so the line appears only in that order.
  const ranked = sort.key === "cost" && sort.dir === -1;
  const paretoRows = Math.min(PARETO_ROWS, rows.length);
  const paretoShare = ranked
    ? shareOf(
        rows.slice(0, paretoRows).reduce((sum, r) => sum + r.cost, 0),
        sessionCost,
      )
    : 0;
  const master = (
    <Box flexDirection="column">
      <Text color={role.muted} wrap="truncate-end">
        turns · {rows.length} · {sort.label}
        {ranked && paretoRows > 0 ? ` · top ${paretoRows} = ${pct(paretoShare)}` : ""}
      </Text>
      {rows.slice(turnOff, turnOff + pageSize).map((r, i) => {
        const sel = turnOff + i === activeTurn;
        return (
          <Text key={r.index} wrap="truncate-end" {...selection(sel && pane === "turns")}>
            {sel && pane === "turns" ? "❯" : " "} #{String(r.index + 1).padEnd(indexW)}{" "}
            {formatUSD(r.cost).padStart(8)} {pct(shareOf(r.cost, sessionCost)).padStart(4)}{" "}
            {truncate(r.prompt || "(no text)", promptW)}
          </Text>
        );
      })}
      <ScrollRange offset={turnOff} size={pageSize} total={rows.length} />
    </Box>
  );

  const detail = (
    <Box flexDirection="column">
      <Text color={role.heading} wrap="truncate-end">
        turn #{(turn?.index ?? 0) + 1} · {plural(turn?.calls ?? 0, "call")} ·{" "}
        {formatUSD(turn?.cost ?? 0)} · {pct(shareOf(turn?.cost ?? 0, sessionCost))} of session
      </Text>
      {turn?.shape ? (
        // The detail pane, not the master list: the shape's value is its
        // evidence sentence, and the narrow master column has no room for it
        // without eating the prompt preview that makes a turn recognisable.
        <Text color={role.muted} wrap="truncate-end">
          shape: {turn.shape.detail}
        </Text>
      ) : null}
      {showGrowth ? (
        <Text color={role.muted} wrap="truncate-end">
          context: {growthLine}
        </Text>
      ) : null}
      {showGrowth ? <Lines lines={growthCaveat} /> : null}
      {steps.length === 0 ? (
        <Text color={role.muted}>(no steps)</Text>
      ) : (
        stepWin.rows((i) => {
          const step = steps[i] as TurnStep;
          return [
            <StepRow
              key={i}
              step={step}
              width={detailWidth}
              selected={i === stepWin.cursor && pane === "steps"}
              expanded={expanded.has(i)}
            />,
            ...(stepBodies[i] ?? []).map((line, n) => (
              <Text key={`${i}:${n}`} color={role.muted} wrap="truncate-end">
                {" "}
                <Text color={palette.amber}>│</Text> {line}
              </Text>
            )),
          ];
        })
      )}
      {!stepWin.fits && <Position label="step" at={stepWin.cursor} total={steps.length} />}
    </Box>
  );

  if (!wide) return pane === "turns" ? master : detail;
  return (
    <Box>
      <Box
        flexDirection="column"
        width={masterWidth(columns)}
        flexShrink={0}
        borderStyle="single"
        borderColor={tint(palette.line)}
        borderTop={false}
        borderBottom={false}
        borderLeft={false}
        paddingRight={1}
        marginRight={1}
      >
        {master}
      </Box>
      <Box flexDirection="column" flexGrow={1}>
        {detail}
      </Box>
    </Box>
  );
}

/** "step 3 / 25": the position line for lists whose items differ in height, where
 *  a range of rows would not match a range of items. */
function Position({ label, at, total }: { label: string; at: number; total: number }) {
  return (
    <Text color={role.muted}>
      {label} {at + 1} / {total}
    </Text>
  );
}

const hasDetail = (step: TurnStep): boolean => Boolean(step.detail?.input || step.detail?.result);

function StepRow({
  step,
  width,
  selected,
  expanded,
}: {
  step: TurnStep;
  width: number;
  selected: boolean;
  expanded: boolean;
}) {
  const chevron = hasDetail(step) ? (expanded ? "▾" : "▸") : " ";
  const mark = step.status === "error" ? " ✗" : step.status === "ok" ? " ✓" : "";
  const head = `${STEP_ICON[step.kind]} ${singleLine(step.label)}`;
  const summaryW = Math.max(0, width - 2 - cells(head) - 1 - cells(mark));
  return (
    <Text wrap="truncate-end" {...selection(selected)}>
      {pick(selected, chevron)}{" "}
      <Text color={selected ? palette.bg : STEP_COLOR[step.kind]}>{head}</Text>
      {step.summary ? <Text> {truncate(step.summary, summaryW)}</Text> : null}
      <Text color={selected ? palette.bg : step.status === "error" ? role.error : role.ok}>
        {mark}
      </Text>
    </Text>
  );
}

function stepDetailLines(step: TurnStep): string[] {
  const isNote = step.kind === "note" || step.kind === "thinking";
  const out: string[] = [];
  if (step.detail?.input && !isNote) {
    out.push("input:");
    out.push(...capLines(step.detail.input, 12));
  }
  if (step.detail?.result) {
    out.push(isNote ? "full text:" : "result:");
    out.push(...capLines(step.detail.result, 12));
  }
  if (step.detail?.truncated) out.push("truncated · see transcript for full");
  return out;
}

function capLines(s: string, n: number): string[] {
  const lines = stripControl(s).split("\n");
  if (lines.length <= n) return lines;
  return [...lines.slice(0, n), `… +${lines.length - n} more lines`];
}

function toggle<T>(set: Set<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

// The cache-hit chart's own row budget (`ChartsView` below): 4 rows × 4
// dot-rows/row = 16 levels across the 0–100% range, enough to show real
// variation instead of collapsing to a solid glyph above ~87.5% — the failure
// mode of the old fixed height-1 row (only 4 levels total). It competes with
// the context-window chart for the same space, so it only renders when the
// budget leaves the context chart at least its own floor.
const CACHE_CHART_ROWS = 4;
const MIN_CONTEXT_CHART_ROWS = 3;

/** Session charts: context-window sawtooth (▼ = compaction), cache hit rate,
 * cost per call, and per-turn cost — series shared with the web charts via
 * chart-series.ts. */
function ChartsView({
  a,
  columns,
  rows,
}: {
  a: SessionAnalysis;
  columns: number;
  /** Rows this view may fill. */
  rows: number;
}) {
  const ctx = useMemo(() => buildContextSeries(a), [a]);
  const cache = useMemo(() => buildCacheSeries(ctx), [ctx]);
  const headroom = useMemo(() => projectHeadroom(ctx), [ctx]);
  const burn = useMemo(() => buildBurnSeries(a), [a]);
  const gaps = useMemo(() => buildGapMarkers(burn, a.totals.idlePeriods), [burn, a]);
  const turnSeries = useMemo(() => buildTurnSeries(a), [a]);
  const models = useMemo(() => modelMixRows(a), [a]);
  const subagents = useMemo(() => groupSidechainBursts(a.sidechainBursts), [a]);

  if (ctx.points.length === 0) {
    return <Text color={role.muted}>No main-chain API calls to chart.</Text>;
  }

  // Unlike the trends burn chart, this screen renders standalone with no nav
  // rail — only a small padding is needed to stay clear of the terminal edge
  // (a wrapped braille row destroys the whole layout).
  const CHART_MARGIN = 4;
  const width = Math.max(16, Math.min(columns - CHART_MARGIN, 120));
  const values = ctx.points.map((p) => p.contextTokens);

  // One canonical split (chart-series.ts): own compactions get ▼ markers;
  // subagent and inherited ones are labeled, never marked.
  const b = summarizeCompactions(a.compactions);
  const reclaimed = ctx.markers.reduce(
    (sum, m) => (m.reclaimed !== undefined ? sum + m.reclaimed : sum),
    0,
  );
  const hasReclaimed = ctx.markers.some((m) => m.reclaimed !== undefined);
  const compactions =
    (b.own.length === 0
      ? "no compactions"
      : `${b.own.length} compaction${b.own.length > 1 ? "s" : ""} (${b.own
          .map((c) => c.trigger ?? "?")
          .join(", ")})`) +
    (hasReclaimed ? ` (reclaimed ${formatCount(reclaimed)})` : "") +
    (b.inherited > 0 ? " · continued post-compaction" : "") +
    (b.sidechain > 0 ? ` · ${b.sidechain} subagent` : "");
  const totalCost = burn[burn.length - 1]?.cost ?? 0;
  const peakTurn = turnSeries.reduce(
    (best, t) => (t.cost > (turnSeries[best]?.cost ?? -1) ? t.index : best),
    0,
  );

  const limitLabel = ctx.contextLimit
    ? ` (${pctOfLimit(ctx.peakTokens, ctx.contextLimit)}% of ${formatCount(ctx.contextLimit)})`
    : "";
  const headroomLabel = headroom
    ? ` · ~${formatCount(headroom.callsToLimit)} calls to ${headroomTarget(headroom)} (+${formatCount(
        Math.round(headroom.perCallTokens),
      )} tok/call)`
    : "";

  const totalGapMs = gaps.reduce((s, g) => s + g.durationMs, 0);
  const gapsLabel =
    gaps.length > 0
      ? ` · ${gaps.length} idle gap${gaps.length === 1 ? "" : "s"} (${formatDuration(totalGapMs)} idle)`
      : "";

  const flaggedTurns = turnSeries.filter((t) => turnFlags(t).length > 0).map((t) => t.index);
  // The sparkline underneath emits min(width, turns) characters, so the ▲ row
  // must use that SAME width or its markers land past the sparkline's end.
  const turnChartWidth = Math.min(width, turnSeries.length);
  const flagMarkers = markerRow(flaggedTurns, turnSeries.length, turnChartWidth, "▲");
  const showFlags = flaggedTurns.length > 0;

  const showModels = models.length > 1;
  const modelsLabel = models
    .map((m) => `${truncate(m.model, 22)} ${formatUSD(m.cost)} (${pct(m.share)})`)
    .join(" · ");

  const showSubagents = subagents.length > 0;
  const SUBAGENT_ROWS_SHOWN = 3;
  const subagentsLabel = subagents
    .slice(0, SUBAGENT_ROWS_SHOWN)
    .map((s) => `${s.type} ${formatUSD(s.cost)}/${s.apiCalls} call${s.apiCalls === 1 ? "" : "s"}`)
    .join(" · ");
  const subagentsMore =
    subagents.length > SUBAGENT_ROWS_SHOWN
      ? ` · +${subagents.length - SUBAGENT_ROWS_SHOWN} more`
      : "";

  const markers = markerRow(
    ctx.markers.map((m) => m.pos),
    ctx.points.length,
    width,
  );

  // Every line of this view EXCEPT the braille charts, as arrays — their
  // height is derived from these arrays' actual lengths, so a newly added or
  // toggled line shrinks a chart instead of pushing content off the pane.
  const aboveChart = [
    <Text key="head" color={role.muted} wrap="truncate-end">
      context window · peak <Text color={role.accent}>{formatCount(ctx.peakTokens)} tokens</Text>
      {limitLabel} · {compactions}
      {headroomLabel}
    </Text>,
    ...(ctx.markers.length > 0
      ? [
          <Text key="markers" color={role.error}>
            {markers}
          </Text>,
          <Text key="markers-legend" color={role.muted}>
            ▼ = context compaction
          </Text>,
        ]
      : []),
  ];
  const axisLine = (
    <Text key="axis" color={role.muted}>
      call 1 {"─".repeat(Math.max(0, width - 13 - String(ctx.points.length).length))} call{" "}
      {ctx.points.length}
    </Text>
  );
  const modelsLines = showModels
    ? [
        <Text key="models" color={role.muted} wrap="truncate-end">
          models: {modelsLabel}
        </Text>,
      ]
    : [];
  const subagentsLines = showSubagents
    ? [
        <Text key="subagents" color={role.muted} wrap="truncate-end">
          subagents: {subagentsLabel}
          {subagentsMore}
        </Text>,
      ]
    : [];
  const restLines = [
    <Text key="blank"> </Text>,
    <Text key="burn-head" color={role.muted} wrap="truncate-end">
      cost per call{burn.length > width ? " (bucketed)" : ""} ·{" "}
      <Text color={role.cost}>{formatUSD(totalCost)}</Text> total
      {gapsLabel}
    </Text>,
    <Text key="burn-row" color={palette.amber}>
      {sparkline(
        burn.map((p) => p.callCost),
        width,
      )}
    </Text>,
    <Text key="turn-head" color={role.muted} wrap="truncate-end">
      cost per turn{turnSeries.length > width ? " (bucketed)" : ""} · peak{" "}
      <Text color={role.cost}>{formatUSD(turnSeries[peakTurn]?.cost ?? 0)}</Text> (#
      {peakTurn + 1})
    </Text>,
    <Text key="turn-row" color={palette.amber}>
      {sparkline(
        turnSeries.map((t) => t.cost),
        width,
      )}
    </Text>,
    ...(showFlags
      ? [
          <Text key="flag-row" color={role.error}>
            {flagMarkers}
          </Text>,
          <Text key="flag-legend" color={role.muted} wrap="truncate-end">
            ▲ = interrupted/correction/thrash/tool-error turns ({flaggedTurns.length})
          </Text>,
        ]
      : []),
    // Mandatory caveat prints VERBATIM (wrap is fine, truncation is not) —
    // only when the session actually has corrections/interruptions to caveat.
    ...(a.correctionTurns > 0 || a.interruptionTurns > 0
      ? [
          ...wrapText(CORRECTION_CAVEAT, columns - 2).map((line) => (
            <Text key={`correction-caveat-${line}`} color={role.muted}>
              {line}
            </Text>
          )),
        ]
      : []),
  ];
  // What's left for the two braille charts to split, BEFORE deciding whether
  // the cache chart fits — every other line is fixed (axis + cache-head
  // always render; the rest are the conditional blocks above).
  const fixedBelowRows =
    1 /* axis */ +
    1 /* cache-head */ +
    modelsLines.length +
    subagentsLines.length +
    restLines.length;
  const available = Math.max(0, rows - aboveChart.length - fixedBelowRows);
  // A chart that cannot vary is worse than no chart: give the cache row real
  // height when the budget allows, and drop it entirely otherwise rather than
  // rendering the old always-solid height-1 version — the "cache hit N% · M
  // cold calls" text below already carries the number.
  const showCacheChart = available - CACHE_CHART_ROWS >= MIN_CONTEXT_CHART_ROWS;
  const chartH = Math.max(
    MIN_CONTEXT_CHART_ROWS,
    available - (showCacheChart ? CACHE_CHART_ROWS : 0),
  );
  // Ceiling at the window limit (like the web chart): the empty rows above
  // the sawtooth are the headroom signal.
  const chart = brailleChart(values, width, chartH, ctx.contextLimit);
  // A rate series needs a fixed 100 ceiling (so a flat 90% renders flat rather
  // than filling the chart) AND "min" bucketing. Height alone does not rescue
  // this chart: hit rates cluster in the 90s, so the *best* call in a
  // downsampled column is ~100% however bad its neighbours were, and max
  // bucketing paints a solid block at any height. The dips are the whole
  // signal here — a column shows its worst call, so a cache miss survives
  // downsampling the way a spend spike does on the charts above.
  const cacheChartRows = showCacheChart
    ? brailleChart(
        cache.points.map((p) => p.hitPct),
        width,
        CACHE_CHART_ROWS,
        100,
        "min",
      )
    : [];

  const belowChart = [
    axisLine,
    <Text key="cache-head" color={role.muted} wrap="truncate-end">
      cache hit {cache.hitPct}% · {cache.coldCalls} cold call{cache.coldCalls === 1 ? "" : "s"}
      {showCacheChart ? " (y: 0–100%, worst call per column)" : ""}
    </Text>,
    ...cacheChartRows.map((line, i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: fixed-order chart rows
      <Text key={`cache-row-${i}`} color={palette.blue}>
        {line}
      </Text>
    )),
    ...modelsLines,
    ...subagentsLines,
    ...restLines,
  ];

  return (
    <Box flexDirection="column">
      {aboveChart}
      {chart.map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed-order chart rows
        <Text key={i} color={palette.amberDim}>
          {line}
        </Text>
      ))}
      {belowChart}
    </Box>
  );
}

function TranscriptView({
  items,
  width,
  rows,
  isActive,
  a,
  focus,
  onHints,
}: {
  items: TranscriptItem[];
  width: number;
  /** Rows this view may fill. */
  rows: number;
  isActive: boolean;
  a: SessionAnalysis;
  /** Open at this turn (see `openTranscriptAt`). The nonce re-fires the jump
   *  when the same turn is requested twice. */
  focus?: { turn: number; nonce: number } | null;
  onHints?: (hints: string) => void;
}) {
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  // `TranscriptItem.turnIndex` is what lets the reader's position in the words
  // carry a price tag; the first item of each turn is where the divider goes
  // and where a focus request lands.
  const costByTurn = useMemo(() => new Map(a.turns.map((t) => [t.index, t.cost.total])), [a]);
  const sessionCost = a.totals.cost.total;
  const turnStarts = useMemo(() => {
    const starts = new Map<number, number>();
    items.forEach((item, i) => {
      if (!starts.has(item.turnIndex)) starts.set(item.turnIndex, i);
    });
    return starts;
  }, [items]);

  // An open item's body, broken into the lines it takes, so the window below can
  // count every row it shows: turn dividers and bodies as well as the items.
  const bodies = useMemo(
    () =>
      new Map(
        items
          .filter((item) => expanded.has(item.index))
          .map((item) => [
            item.index,
            wrapText(capLines(item.body, 40).join("\n") || "(empty)", width),
          ]),
      ),
    [items, expanded, width],
  );
  const heights = useMemo(
    () =>
      items.map((item, i) => {
        const body = bodies.get(item.index);
        return (turnStarts.get(item.turnIndex) === i ? 1 : 0) + 1 + (body ? body.length + 1 : 0);
      }),
    [items, bodies, turnStarts],
  );
  const win = useItemWindow(heights, Math.max(1, rows - 1));
  useHints(
    onHints,
    hints(
      (items.length > 1 || !win.fits) && "↑↓ move",
      items[win.cursor]?.body && "↵ expand",
      items.length > 1 && "g/G jump",
    ),
  );

  // Depends on the whole `focus` object, not its fields: the nonce inside it is
  // what makes asking for the same turn twice jump twice (the web session view
  // uses the identical protocol).
  // biome-ignore lint/correctness/useExhaustiveDependencies: a jump happens once per request; `win` changes on every scroll and must not repeat it
  useLayoutEffect(() => {
    if (!focus) return;
    const start = turnStarts.get(focus.turn);
    if (start === undefined) return;
    // Put the turn's first item at the top of the pane, not mid-scroll: the
    // reader asked to start reading here.
    win.showFrom(start);
  }, [focus, turnStarts]);

  useInput(
    (input, key) => {
      if (key.return || input === " ") {
        const item = items[win.current()];
        if (item?.body) setExpanded((prev) => toggle(prev, item.index));
        return;
      }
      if (input === "g") return win.select(0);
      if (input === "G") return win.select(items.length - 1);
      if (key.downArrow || input === "j") return win.step(1);
      if (key.upArrow || input === "k") return win.step(-1);
    },
    { isActive },
  );

  if (items.length === 0)
    return <Text color={role.muted}>This session's transcript is empty.</Text>;

  return (
    <Box flexDirection="column">
      {win.rows((i) => {
        const item = items[i] as TranscriptItem;
        const selected = i === win.cursor;
        const body = bodies.get(item.index);
        const chevron = item.body ? (body ? "▾" : "▸") : " ";
        const head = `${pick(selected, chevron)} ${singleLine(item.label)}${item.isError ? " ✗" : ""}`;
        const preview = truncate(item.body.split("\n")[0] ?? "", width - cells(head) - 1);
        const turnCost = costByTurn.get(item.turnIndex);
        const out: React.ReactNode[] = [];
        if (turnStarts.get(item.turnIndex) === i)
          out.push(
            <Text key={`${i}:turn`} color={role.muted} wrap="truncate-end">
              {turnCost !== undefined
                ? `── turn #${item.turnIndex + 1} · ${formatUSD(turnCost)} · ${pct(
                    shareOf(turnCost, sessionCost),
                  )} of session`
                : "── not part of any turn"}
            </Text>,
          );
        out.push(
          <Text
            key={i}
            bold
            wrap="truncate-end"
            {...(selected ? selection(true) : { color: KIND_COLOR[item.kind] })}
          >
            {head}
            {!body && item.body ? (
              <Text color={selected ? palette.bg : role.muted}> {preview}</Text>
            ) : null}
          </Text>,
        );
        body?.forEach((line, n) => {
          out.push(
            <Text
              key={`${i}:${n}`}
              color={item.kind === "thinking" ? role.muted : undefined}
              wrap="truncate-end"
            >
              {line || " "}
            </Text>,
          );
        });
        if (body) out.push(<Text key={`${i}:gap`}> </Text>);
        return out;
      })}
      {!win.fits && <Position label="item" at={win.cursor} total={items.length} />}
    </Box>
  );
}

/**
 * "Analyze with Claude Code": runs a local `claude` headless over this session
 * (read-only, grounded in cc-analyzer's metrics) and streams the retrospective
 * into a scrollable pane. Opt-in (`r`) because the run costs real tokens.
 */
interface ClaudeRunState {
  output: string;
  cost: number | undefined;
  error: string | undefined;
  running: boolean;
  /** A run was started at least once (so "done" vs "press r to run"). */
  started: boolean;
  /** The last run was cancelled before it finished. */
  cancelled: boolean;
}

const IDLE_CLAUDE: ClaudeRunState = {
  output: "",
  cost: undefined,
  error: undefined,
  running: false,
  started: false,
  cancelled: false,
};

interface ClaudeRun {
  state: ClaudeRunState;
  claudeBin: string | undefined;
  start: (args: {
    analysis: SessionAnalysis;
    whatIf: WhatIfRepricing | undefined;
    model: string;
  }) => void;
  cancel: () => void;
}

/**
 * The Claude Code run, owned by the screen. An AbortController's signal goes to
 * `runClaudeAnalysis`, which kills the spawned `claude` child; it fires on
 * cancel, on re-run, and on unmount (quitting the TUI).
 */
function useClaudeRun(sessionPath: string, seams?: ClaudeSeams): ClaudeRun {
  const claudeBin = useMemo(() => (seams?.resolve ?? resolveClaudeBinary)(), [seams]);
  const spawn = seams?.spawn;
  const [state, setState] = useState<ClaudeRunState>(IDLE_CLAUDE);
  const controller = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    const c = controller.current;
    if (!c) return;
    controller.current = null;
    c.abort();
    setState((prev) => ({ ...prev, running: false, cancelled: true }));
  }, []);

  useEffect(
    () => () => {
      controller.current?.abort();
      controller.current = null;
    },
    [],
  );

  const start = useCallback(
    ({
      analysis,
      whatIf,
      model,
    }: {
      analysis: SessionAnalysis;
      whatIf: WhatIfRepricing | undefined;
      model: string;
    }) => {
      if (!claudeBin) {
        setState({ ...IDLE_CLAUDE, started: true, error: CLAUDE_NOT_FOUND_MESSAGE });
        return;
      }
      controller.current?.abort();
      const mine = new AbortController();
      controller.current = mine;
      let streamed = false;
      setState({ ...IDLE_CLAUDE, started: true, running: true });
      (async () => {
        try {
          for await (const event of runClaudeAnalysis(
            { claudeBin, sessionPath, analysis, model, whatIf, signal: mine.signal },
            { spawn },
          )) {
            if (mine.signal.aborted) return;
            if (event.type === "text") {
              streamed = true;
              setState((prev) => ({ ...prev, output: prev.output + event.delta }));
            } else if (event.type === "result") {
              setState((prev) => ({
                ...prev,
                output: !streamed && event.text ? event.text : prev.output,
                cost: event.costUsd,
              }));
            } else {
              setState((prev) => ({ ...prev, error: event.message, cost: event.costUsd }));
            }
          }
        } catch (err) {
          if (!mine.signal.aborted)
            setState((prev) => ({
              ...prev,
              error: err instanceof Error ? err.message : String(err),
            }));
        } finally {
          if (controller.current === mine) {
            controller.current = null;
            setState((prev) => ({ ...prev, running: false }));
          }
        }
      })();
    },
    [claudeBin, sessionPath, spawn],
  );

  return { state, claudeBin, start, cancel };
}

function ClaudeView({
  a,
  whatIf,
  run,
  isActive,
  width,
  rows,
  claudeBin,
  onOverflow,
}: {
  a: SessionAnalysis;
  whatIf: WhatIfRepricing | undefined;
  run: ClaudeRun;
  isActive: boolean;
  width: number;
  /** Rows this view may fill. */
  rows: number;
  claudeBin: string | undefined;
  onOverflow: (overflows: boolean) => void;
}) {
  const [model, setModel] = useState(() => getAnalysisModel());
  // Remounts the output pane per run, so each one starts following its own end.
  const [runs, setRuns] = useState(0);
  const { output, cost, error, running, started, cancelled } = run.state;

  useInput(
    (input, key) => {
      // The output pane handles scrolling, also while a run streams; only
      // run/model/re-run are locked.
      if (running) {
        if (key.escape) run.cancel();
        return;
      }
      // Starting a run is explicit and snapshots the chosen model: changing the
      // model must not silently start a new (billable) run.
      if (!claudeBin) return;
      if (input === "r") {
        setRuns((n) => n + 1);
        run.start({ analysis: a, whatIf, model });
        return;
      }
      if (input === "m") {
        const idx = ANALYSIS_MODELS.indexOf(model as (typeof ANALYSIS_MODELS)[number]);
        const next: string =
          ANALYSIS_MODELS[(idx + 1) % ANALYSIS_MODELS.length] ?? ANALYSIS_MODELS[0];
        setModel(next);
        try {
          setAnalysisModel(next);
        } catch {
          // Not saved: the choice still applies to this session's runs.
        }
      }
    },
    { isActive },
  );

  const intro = wrapText(
    "Runs Claude Code locally over this session (read-only), grounded in the metrics above. A " +
      "real Claude Code run — it costs tokens.",
    width,
  );
  const problem = claudeBin ? error : CLAUDE_NOT_FOUND_MESSAGE;
  const hasPane = Boolean(problem || output);
  // Everything around the pane: the model line and the pane's margin. Once there is
  // something to read, a short terminal gives the intro's rows to it.
  const paneRows = rows - 2;
  const withIntro = paneRows - intro.length - 1;
  const showIntro = !hasPane || withIntro >= 3;

  return (
    <Box flexDirection="column">
      {showIntro && <Lines lines={intro} />}
      <Box marginTop={showIntro ? 1 : 0}>
        <Text wrap="truncate-end">
          Model <Text color={role.heading}>{model}</Text>
          {"  ·  "}
          {running ? (
            <Text color={palette.amber}>analyzing…</Text>
          ) : cancelled ? (
            <Text color={palette.amber}>cancelled (r to re-run)</Text>
          ) : !claudeBin ? (
            <Text color={palette.red}>not installed</Text>
          ) : error ? (
            <Text color={palette.red}>failed (r to retry)</Text>
          ) : started ? (
            <Text color={role.muted}>done (r to re-run)</Text>
          ) : (
            <Text color={role.muted}>press r to run</Text>
          )}
          {cost !== undefined ? (
            <Text color={role.muted}>{`  ·  run cost ${formatUSD(cost)}`}</Text>
          ) : null}
        </Text>
      </Box>
      {hasPane && (
        <Box marginTop={1}>
          {/* One pane for both, scrolled by the lines they wrap to: an error can be
           * as long as an answer. It starts at the error, and otherwise follows the
           * answer as it grows. */}
          <ScrollView
            key={`${runs}:${problem ? "problem" : "output"}`}
            height={Math.max(3, showIntro ? withIntro : paneRows)}
            isActive={isActive}
            follow={!problem}
            onOverflow={onOverflow}
          >
            {problem && <Lines lines={wrapText(problem, width)} color={palette.red} />}
            {problem && output && <Text> </Text>}
            {output && <Text>{stripControl(output).replaceAll("\t", "  ")}</Text>}
          </ScrollView>
        </Box>
      )}
    </Box>
  );
}

function SummaryView({
  a,
  whatIf,
  costBasis,
}: {
  a: SessionAnalysis;
  whatIf: WhatIfRepricing | undefined;
  costBasis: CostBasis;
}) {
  const framing = costFramingNote(costBasis);
  const c = a.totals.cost;
  const est = c.estimated ? " (estimated)" : "";
  const diagnostics = buildSessionDiagnostics(a);
  // The shared row set (labels, order, absent-not-$0 rule) — same list the
  // CLI report and the web summary render.
  const outcomes = useMemo(() => outcomeRows(sessionOutcomes(a)), [a]);
  const burstNote = burstAttributionNote(a.sidechainBursts);
  const line = (k: string, v: string) => (
    <Text>
      {/* padEnd only helps up to 16 chars — the outcome rows carry a
       * parenthesized count and can run longer, so guarantee a gap. */}
      <Text color={role.muted}>{k.length >= 16 ? `${k} ` : k.padEnd(16)}</Text>
      <Text color={role.body}>{v}</Text>
    </Text>
  );
  // A non-null bestModel implies rows exist (repriceModelMixes nulls it for
  // an empty fold), so this is the one guard the section needs.
  const whatIfSummary = whatIf?.summary.bestModel ? whatIf.summary : undefined;
  return (
    <Box flexDirection="column">
      {line("session", a.sessionId ?? "?")}
      {line("project", a.projectPath ?? "?")}
      {line("cost", `${formatUSD(c.total)}${est}`)}
      {line("  input", formatUSD(c.input))}
      {line("  output", formatUSD(c.output))}
      {line("  cache write", formatUSD(c.cacheWrite))}
      {line("  cache read", formatUSD(c.cacheRead))}
      {framing && <Text color={role.muted}>{framing}</Text>}
      {line("tokens", formatTokens(ioTokens(a.totals.tokens), cacheTokens(a.totals.tokens)))}
      {line(
        "  input/output",
        `${formatCount(a.totals.tokens.inputTokens)} / ${formatCount(a.totals.tokens.outputTokens)}`,
      )}
      {line("turns", String(a.totals.turns))}
      {line("api calls", String(a.totals.apiCalls))}
      {line("tool calls", String(a.totals.toolCalls))}
      {line("duration", formatDuration(a.durationMs))}
      {line("models", Object.keys(a.models).join(", ") || "-")}
      {Object.keys(a.tools).length > 0 &&
        line(
          "tools",
          (() => {
            const sorted = Object.entries(a.tools).sort((x, y) => y[1] - x[1]);
            const shown = sorted.slice(0, 6).map(([tool, count]) => {
              const errs = ownValue(a.toolErrors, tool) ?? 0;
              return `${tool}:${count} (${errs} err ${errorRate(errs, count)})`;
            });
            const more = sorted.length > 6 ? ` +${sorted.length - 6} more` : "";
            return shown.join(" · ") + more || "-";
          })(),
        )}
      {Object.keys(a.skills).length > 0 && (
        <Box flexDirection="column">
          {line(
            "skills",
            (() => {
              const sorted = Object.entries(a.skills).sort((x, y) => y[1] - x[1]);
              const shown = sorted.slice(0, 6).map(([skill, uses]) => {
                const attr = ownValue(a.skillTurnCosts, skill);
                const errs = ownValue(a.skillErrors, skill) ?? 0;
                const errPct = errorRate(errs, uses);
                const cost = formatUSD(attr?.cost ?? 0);
                return `${skill}:${uses} (${attr?.turns ?? 0} turns ${cost} ${errs} err ${errPct})`;
              });
              const more = sorted.length > 6 ? ` +${sorted.length - 6} more` : "";
              return shown.join(" · ") + more || "-";
            })(),
          )}
          <Text color={role.muted}>{SKILL_COST_CAVEAT}</Text>
        </Box>
      )}
      {a.subagents.length > 0 && line("subagents", a.subagents.join(", "))}
      {/* Per-burst rows answer "which subagent burst cost $3", which the
       * type list above cannot. Rendered here rather than in the charts
       * pane because it is a table, not a series.
       *
       * Capped (BURST_ROWS_SHOWN), as the charts pane caps its own rows. */}
      {a.sidechainBursts.length > 0 && (
        <Box flexDirection="column">
          {a.sidechainBursts.slice(0, BURST_ROWS_SHOWN).map((b, i) => (
            <Text key={b.agentId ?? `${b.startTime ?? "?"}-${i}`}>
              <Text color={role.muted}>{`  ${String(i + 1)}.`.padEnd(16)}</Text>
              <Text color={role.body}>
                {padCells(truncate(b.subagentType ?? "(unmatched)", 22), 23)}
                {(b.turnIndex !== undefined ? `#${b.turnIndex + 1}` : "-").padEnd(5)}
                {`${b.apiCalls} call${b.apiCalls === 1 ? "" : "s"}`.padEnd(10)}
              </Text>
              <Text color={role.cost}>{formatUSD(b.cost)}</Text>
            </Text>
          ))}
          {a.sidechainBursts.length > BURST_ROWS_SHOWN && (
            <Text color={role.muted}>
              {`  +${a.sidechainBursts.length - BURST_ROWS_SHOWN} more burst${
                a.sidechainBursts.length - BURST_ROWS_SHOWN === 1 ? "" : "s"
              } · see \`cc-analyzer analyze\` for the full table`}
            </Text>
          )}
          {burstNote && <Text color={role.muted}>{`  ${burstNote}`}</Text>}
        </Box>
      )}
      {a.compactions.length > 0 &&
        line(
          "compactions",
          `${a.compactions.length} (${a.compactions
            .map(
              (c) =>
                `${c.trigger ?? "?"}${c.isSidechain ? " subagent" : ""}${c.inherited ? " inherited" : ""}`,
            )
            .join(", ")})`,
        )}
      {line("files touched", String(a.filesTouched.length))}
      {/* Diagnostics sit right after the totals, above the outcome and what-if
       * sections: they are what the reader should reach first when scrolling. */}
      <Box marginTop={1} flexDirection="column">
        <Text color={role.heading}>Actionable diagnostics</Text>
        {diagnostics.length === 0 ? (
          <Text color={role.muted}>
            No notable context or cost patterns crossed the thresholds.
          </Text>
        ) : (
          diagnostics.map((diagnostic) => (
            <Box key={diagnostic.code} flexDirection="column" marginBottom={1}>
              <Text color={diagnostic.severity === "warning" ? palette.red : palette.blue}>
                {diagnostic.severity === "warning" ? "! " : "· "}
                {diagnostic.title}
              </Text>
              <Text color={role.body}>{diagnostic.evidence}</Text>
              <Text color={role.muted}>Next: {diagnostic.action}</Text>
            </Box>
          ))
        )}
      </Box>
      {outcomes.length > 0 && (
        <Box marginTop={1} flexDirection="column">
          <Text color={role.heading}>Cost per outcome</Text>
          {outcomes.map((r) => (
            <Box key={r.label}>{line(r.label, formatUSD(r.cost))}</Box>
          ))}
          {/* Mandatory caveats print VERBATIM — Ink wraps long lines. */}
          <Text color={role.muted}>{OUTCOME_CAVEAT}</Text>
        </Box>
      )}
      {whatIfSummary && (
        <Box marginTop={1} flexDirection="column">
          <Text color={role.muted}>
            what-if: cheapest single model{" "}
            <Text color={role.accent}>{whatIfSummary.bestModel}</Text> at{" "}
            <Text color={role.cost}>{formatUSD(whatIfSummary.bestCost)}</Text> (
            {formatSignedUSD(whatIfSummary.bestDelta)} vs actual)
          </Text>
          <Text color={role.muted}>{whatIfNotes(whatIfSummary).join(" ")}</Text>
          <Text color={role.muted}>{WHATIF_CAVEAT}</Text>
        </Box>
      )}
    </Box>
  );
}

function ExportView({
  analysis,
  events,
  coverage,
  errors,
  pricing,
  path,
  sessionId,
  isActive,
  rows,
  onOverflow,
}: {
  analysis: SessionAnalysis;
  events: import("../../core/events.ts").SessionEvent[];
  coverage: import("../../core/events.ts").ParseCoverage | undefined;
  errors: import("../../core/parser.ts").ParseError[];
  pricing: PricingTable;
  /** Names the indexed row for the cost rank; a session id can name several. */
  path: string;
  sessionId: string;
  isActive: boolean;
  /** Rows this view may fill. */
  rows: number;
  onOverflow: (overflows: boolean) => void;
}) {
  const [format, setFormat] = useState<ExportFormat>("md");
  const [redact, setRedact] = useState(false);
  const [includeTranscript, setIncludeTranscript] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // What a key did shows at the top, which a short terminal may have scrolled away.
  const [acted, setActed] = useState(0);
  const act = () => setActed((n) => n + 1);

  const filename = sessionExportFilename(sessionId, format, redact);

  const write = async () => {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    try {
      let rank: ReturnType<typeof sessionCostRank> | null = null;
      try {
        const db = openDb();
        try {
          rank = sessionCostRank(db, path) ?? null;
        } finally {
          db.close();
        }
      } catch {
        // index unavailable — export without rank
      }
      const content = sessionExporter({
        analysis,
        parsed: { events, errors, coverage },
        pricing,
        rank,
        costBasis: getCostBasis(),
        redact,
        includeTranscript,
      })(format);
      // Never overwrite an earlier export silently, and say where it went.
      const target = resolve(filename);
      if (await Bun.file(target).exists()) {
        setStatus(`Failed: ${target} already exists — move or delete it first.`);
        return;
      }
      writePrivateFile(target, content);
      setStatus(`Wrote ${target} (${formatCount(content.length)} chars)`);
    } catch (err) {
      setStatus(`Failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
      act();
    }
  };

  useInput(
    (input) => {
      if (input && "frtw".includes(input)) act();
      if (input === "f") {
        setFormat((prev) => (prev === "md" ? "html" : prev === "html" ? "json" : "md"));
        setStatus(null);
      } else if (input === "r") {
        setRedact((prev) => !prev);
        setStatus(null);
      } else if (input === "t") {
        setIncludeTranscript((prev) => !prev);
        setStatus(null);
      } else if (input === "w") {
        void write();
      }
    },
    { isActive },
  );

  return (
    <ScrollView height={rows} isActive={isActive} topKey={acted} onOverflow={onOverflow}>
      {/* The action and its result first: a short terminal shows only the top. */}
      <Text color={role.heading} wrap="truncate-end">
        Export session ·{" "}
        <Text color={busy ? role.muted : palette.amber}>
          {busy ? "writing…" : "press w to write"}
        </Text>
      </Text>
      {status && (
        <Text color={status.startsWith("Wrote") ? palette.green : palette.red}>{status}</Text>
      )}
      <Box marginTop={1} flexDirection="column">
        <Text>
          <Text color={role.muted}>format </Text>
          <Text color={role.accent}>{format}</Text>
          <Text color={role.muted}> (f to cycle md → html → json)</Text>
        </Text>
        <Text>
          <Text color={role.muted}>redact </Text>
          <Text color={redact ? palette.green : role.muted}>{redact ? "on" : "off"}</Text>
          <Text color={role.muted}> (r to toggle)</Text>
        </Text>
        <Text>
          <Text color={role.muted}>transcript </Text>
          <Text color={includeTranscript ? palette.green : role.muted}>
            {includeTranscript ? "included" : "omitted"}
          </Text>
          <Text color={role.muted}> (t to toggle — off by default)</Text>
        </Text>
        <Text color={role.muted}>file {filename}</Text>
        <Text color={role.muted}>{redact ? REDACTED_EXPORT_NOTE : FULL_EXPORT_NOTE}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text color={role.muted}>
          Same builders as CLI <Text color={role.accent}>analyze --md/--html/--json --out</Text> and
          Web Download — byte-identical reports.
        </Text>
      </Box>
    </ScrollView>
  );
}
