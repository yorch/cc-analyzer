import type { Database } from "bun:sqlite";
import { Box, useInput } from "ink";
import { useEffect, useMemo, useState } from "react";
import { formatCount, formatUSD } from "../../cli/format.ts";
import { knownLabelPairs } from "../../cli/known-labels.ts";
import type { CostBasis } from "../../core/cost-framing.ts";
import {
  buildPortfolioDiagnostics,
  type PortfolioDiagnostic,
} from "../../core/portfolio-diagnostics.ts";
import { assemblePortfolioSignals } from "../../core/portfolio-signals.ts";
import type { PricingTable } from "../../core/pricing.ts";
import { labelProjects, projectDisplayName } from "../../core/project-labels.ts";
import { knownProjectLabels } from "../../core/queries.ts";
import { whatIfExclusions } from "../../core/session-insights.ts";
import {
  type CacheMetrics,
  type ContextTaxRow,
  type ContextTaxSummary,
  cacheVerdict,
  cacheWasteByProject,
  cacheWasteBySession,
  MAX_PROJECT_ROWS,
  type ProjectCacheRow,
  type SessionCacheRow,
  type WhatIfSummary,
} from "../../core/stats.ts";
import { WHATIF_CAVEAT } from "../../core/stats-types.ts";
import { useActiveList } from "../activeList.ts";
import { FilterableList } from "../components/FilterableList.tsx";
import { CachePreview } from "../components/previews.tsx";
import { Text } from "../components/Text.tsx";
import { Lines } from "../components/ui.tsx";
import { hints, listHints, useHints } from "../hints.ts";
import { shellBodyWidth } from "../shell/AppShell.tsx";
import { MasterDetail, masterRowWidth } from "../shell/MasterDetail.tsx";
import { cells, truncate, truncateLabel, wrapText } from "../text.ts";
import { gutter, palette, role, selection, VERDICT_COLOR } from "../theme.ts";
import { type SortField, useSort } from "../useSort.ts";
import { FindingsView } from "./FindingsView.tsx";

const PROJECT_SORT: SortField<ProjectCacheRow>[] = [
  { key: "waste", label: "waste", value: (r) => r.waste },
  { key: "ratio", label: "ratio", value: (r) => r.ratio },
  { key: "write", label: "write$", value: (r) => r.writeCost },
  {
    key: "name",
    label: "name",
    value: (r) => projectDisplayName(r.projectPath, r.projectId, r.projectAlias),
  },
];
const SESSION_SORT: SortField<SessionCacheRow>[] = [
  { key: "waste", label: "waste", value: (r) => r.waste },
  { key: "ratio", label: "ratio", value: (r) => r.ratio },
  { key: "write", label: "write$", value: (r) => r.writeCost },
  { key: "title", label: "title", value: (r) => r.title ?? r.sessionId ?? "" },
];

/** Longest verdict word ("efficient") — pads the master-row verdict column so
 * rows stay aligned regardless of which verdict a row carries. */
const VERDICT_WIDTH = Math.max(...Object.keys(VERDICT_COLOR).map((v) => v.length));

interface Props {
  db: Database;
  /** Rates for the what-if repricing summary line. */
  pricing: PricingTable;
  /** Words the findings; never changes a number. */
  costBasis?: CostBasis;
  columns: number;
  pageSize: number;
  isActive: boolean;
  /** Open a session's full detail. Takes the transcript path, the one unique key:
   *  a continuation file or a copy repeats another row's session id. */
  onOpenSession: (path: string) => void;
  /** Called on esc from the top-level project list (focus the rail). */
  onBack: () => void;
  /** Says which keys work now, for the key bar. */
  onHints?: (hints: string) => void;
  /** Changes when the indexed rows do: what is on screen is read again. */
  revision?: string;
}

/**
 * Cache-efficiency hit-list: projects ranked by wasted cache-write $,
 * drilling into a project's sessions. Self-contained two-level drill (like the
 * detail screen) so App only routes to it.
 */
export function InsightsView(props: Props) {
  const { db, pricing, revision } = props;
  // One assembly at the screen boundary, deferred past first paint: it scans
  // the index and the filesystem inventory, which froze the UI with no frame.
  // After a reindex the old signals stay on screen until the new ones are there.
  const [signals, setSignals] = useState<ReturnType<typeof assemblePortfolioSignals>>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` says the tables changed
  useEffect(() => {
    const timer = setTimeout(() => setSignals(assemblePortfolioSignals(db, pricing)), 0);
    return () => clearTimeout(timer);
  }, [db, pricing, revision]);
  useHints(props.onHints, signals ? undefined : "esc menu · / search");
  // The body registers its own input once loaded; until then esc must still
  // leave the screen (global quit is ctrl-c, which Ink handles itself).
  useInput(
    (_input, key) => {
      if (key.escape) props.onBack();
    },
    { isActive: props.isActive && !signals },
  );
  if (!signals) return <Text color={role.muted}>Loading insights…</Text>;
  return <InsightsBody {...props} signals={signals} />;
}

function InsightsBody({
  db,
  costBasis = "api",
  columns,
  pageSize,
  isActive,
  onOpenSession,
  onBack,
  onHints,
  signals,
}: Props & { signals: ReturnType<typeof assemblePortfolioSignals> }) {
  // The portfolio signals carry every number this screen shows (cache summary,
  // context tax, what-if) as well as the inputs the rules fold, so computing
  // them twice would only be a second chance to disagree. Everything below is
  // a plain prop — the presentation components never touch the database.
  const summary = signals.cache.summary;
  // The one list not taken off the shared signals: the rules only need the
  // default top slice (limit 50), but this screen filters and sorts
  // client-side, so it needs every cache-active project — a top-N slice would
  // make a low-waste project unreachable by the filter box. Same carve-out
  // the web /api/insights route makes for the same reason. Read again with the
  // signals, never apart from them, so the header and the list agree.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  const projects = useMemo(() => cacheWasteByProject(db, MAX_PROJECT_ROWS), [db, signals]);
  const tax = signals.contextTax;
  const whatIf = signals.whatIf;
  const diagnostics = useMemo(
    () => buildPortfolioDiagnostics(signals, costBasis),
    [signals, costBasis],
  );
  const [browsing, setBrowsing] = useState(false);
  const [drilled, setDrilled] = useState<ProjectCacheRow | null>(null);
  const isDrilled = drilled !== null || browsing;
  const list = useActiveList();
  useHints(
    onHints,
    browsing
      ? undefined // FindingsView says its own
      : drilled
        ? listHints(list, { esc: "back" })
        : hints(
            // Last hints go first on a small terminal, and nothing else there says
            // that the findings exist.
            diagnostics.length > 0 && "→ findings",
            projects.length > 0 ? listHints(list, { esc: "menu" }) : "esc menu · / search",
          ),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again with the signals
  const sessions = useMemo(
    () => (drilled ? cacheWasteBySession(db, drilled.projectId) : []),
    [db, drilled, signals],
  );
  // Two Claude roots can each hold a project for the same working directory,
  // so the labels would be byte-identical — qualify only the ones that
  // actually collide, same rule ProjectsView applies.
  // `known` = every indexed project: the hit-list and the context-tax rows are
  // capped slices, so a twin in another root may be absent from them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again with the signals
  const known = useMemo(() => knownLabelPairs(knownProjectLabels(db)), [db, signals]);
  const { label: projectLabel } = useMemo(
    () =>
      labelProjects(
        projects,
        (p) => projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
        (p) => p.claudeDir,
        known,
      ),
    [projects, known],
  );
  const { label: taxProjectLabel } = useMemo(
    () =>
      labelProjects(
        tax.byProject,
        (p) => projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
        (p) => p.claudeDir,
        known,
      ),
    [tax.byProject, known],
  );

  const shownFindings = diagnostics.slice(0, MAX_FINDING_LINES);
  const overflow = diagnostics.length - shownFindings.length;
  // Every header line is one row except the mandatory what-if caveat, which
  // wraps, so its lines are counted. When the header would leave too short a
  // list, the what-if goes first (number and caveat together), then the
  // findings: the ranked list is what this screen is for.
  const width = shellBodyWidth(columns);
  const caveatLines = wrapText(
    [...whatIfExclusions(whatIf.summary), WHATIF_CAVEAT].join(" "),
    width,
  );
  const taxRows = tax.summary.sessions > 0 ? 1 : 0;
  const findingRows = shownFindings.length + (overflow > 0 ? 1 : 0);
  const listRows = pageSize - 1 - taxRows;
  const showWhatIf =
    whatIfShown(whatIf.summary) && listRows - findingRows - 1 - caveatLines.length >= MIN_LIST_ROWS;
  // They are the whole portfolio's, and → opens them only from the project list.
  const showFindings = !drilled && listRows - findingRows >= MIN_LIST_ROWS;
  const listSize = Math.max(
    1,
    listRows - (showWhatIf ? 1 + caveatLines.length : 0) - (showFindings ? findingRows : 0),
  );
  const wastePct =
    summary.totalCost > 0 ? Math.round((summary.waste / summary.totalCost) * 100) : 0;

  const header = (
    <Box flexDirection="column">
      {showFindings && (
        <FindingLines
          findings={shownFindings}
          overflow={overflow}
          columns={columns}
          isActive={isActive}
        />
      )}
      <Text color={role.muted} wrap="truncate-end">
        cache: <Text color={role.body}>{formatUSD(summary.writeCost)}</Text> written ·{" "}
        <Text color={role.cost}>{formatUSD(summary.waste)}</Text> wasted (est.) · {wastePct}% of
        total
      </Text>
      <ContextTaxLine
        summary={tax.summary}
        top={tax.byProject[0]}
        label={taxProjectLabel}
        width={width}
      />
      {showWhatIf && <WhatIfLine summary={whatIf.summary} caveatLines={caveatLines} />}
    </Box>
  );

  // → is free: the list's filter takes every printable key.
  useInput(
    (_input, key) => {
      if (key.rightArrow && diagnostics.length > 0) setBrowsing(true);
    },
    { isActive: isActive && !isDrilled },
  );
  // No list means nobody else handles esc.
  useInput(
    (_input, key) => {
      if (key.escape) onBack();
    },
    { isActive: isActive && projects.length === 0 && !browsing },
  );
  const findings = browsing && (
    <FindingsView
      db={db}
      findings={diagnostics}
      known={known}
      costBasis={costBasis}
      columns={columns}
      pageSize={pageSize}
      isActive={isActive}
      onOpenSession={onOpenSession}
      onHints={onHints}
      onBack={() => setBrowsing(false)}
    />
  );
  if (projects.length === 0) {
    if (findings) return findings;
    return (
      <Box flexDirection="column">
        {header}
        <Box marginTop={1}>
          <Text color={role.muted}>No cache activity in the index.</Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      {!browsing && header}
      {findings}
      {/* Hidden, not unmounted, while drilled in: esc returns to the same row. */}
      <Box flexDirection="column" display={isDrilled ? "none" : "flex"}>
        <CacheHitList
          items={projects}
          itemKey={(r) => r.projectId}
          columns={columns}
          pageSize={listSize}
          isActive={isActive && !isDrilled}
          sortFields={PROJECT_SORT}
          filterText={projectLabel}
          label={projectLabel}
          previewTitle={projectLabel}
          previewHint="↵ break down this project's sessions"
          onOpen={setDrilled}
          onBack={onBack}
        />
      </Box>
      {drilled && (
        <CacheHitList
          key={drilled.projectId}
          items={sessions}
          itemKey={(s) => s.path}
          columns={columns}
          pageSize={listSize}
          isActive={isActive}
          sortFields={SESSION_SORT}
          filterText={(s) => `${s.title ?? ""} ${s.sessionId ?? ""}`}
          label={(s) => s.title ?? s.sessionId ?? "(untitled)"}
          previewTitle={(s) => s.title ?? s.sessionId ?? "(untitled)"}
          previewHint="↵ open full session"
          onOpen={(s) => onOpenSession(s.path)}
          onBack={() => setDrilled(null)}
        />
      )}
    </Box>
  );
}

/** Header space is scarce: three findings keeps the hit-list usable. */
const MAX_FINDING_LINES = 3;
/** Fewest list rows worth showing; the header gives way before the list does. */
const MIN_LIST_ROWS = 4;

/**
 * Compact portfolio findings (severity glyph + title, warnings first — the
 * engine already ranks them). Titles only; → opens all of them with their
 * evidence, action and sessions (`FindingsView`).
 */
function FindingLines({
  findings,
  overflow,
  columns,
  isActive,
}: {
  findings: PortfolioDiagnostic[];
  overflow: number;
  columns: number;
  isActive: boolean;
}) {
  if (findings.length === 0) return null;
  return (
    <Box flexDirection="column">
      {findings.map((d) => (
        <Text
          key={`${d.code}:${d.projectId ?? ""}`}
          color={d.severity === "warning" ? role.accent : role.muted}
          wrap="truncate-end"
        >
          {d.severity === "warning" ? "!" : "·"} {truncate(d.title, Math.max(16, columns - 6))}
        </Text>
      ))}
      {overflow > 0 && (
        <Text color={role.muted}>
          {"  "}…{overflow} more{isActive ? " · → opens them all" : ""}
        </Text>
      )}
    </Box>
  );
}

/**
 * Context tax: the tokens every session pays before the user types (system
 * prompt + CLAUDE.md + MCP tool schemas). Heuristic — median, not mean, because
 * continuation sessions and big opening pastes inflate individual sessions.
 */
function ContextTaxLine({
  summary,
  top,
  label,
  width,
}: {
  summary: ContextTaxSummary;
  top: ContextTaxRow | undefined;
  /** Root-qualified label (see `labelProjects`) so two roots holding the same
   * project path stay distinguishable. */
  label: (row: ContextTaxRow) => string;
  width: number;
}) {
  if (summary.sessions === 0) return null;
  const median = formatCount(Math.round(summary.medianTokens));
  const rest = ` median · ${formatCount(Math.round(summary.p90Tokens))} p90 tokens before you type`;
  const intro = " · heaviest ";
  const room = Math.min(28, width - cells(`context tax: ${median}${rest}${intro}`));
  return (
    <Text color={role.muted} wrap="truncate-end">
      context tax: <Text color={role.body}>{median}</Text>
      {rest}
      {/* Too little room for a recognizable name is no room. */}
      {top && room >= 12 ? `${intro}${truncateLabel(label(top), room)}` : ""}
    </Text>
  );
}

/**
 * What-if: the cheapest single model to have run everything on. Rate comparison
 * only — a different model produces different tokens, and quality isn't priced.
 */
const whatIfShown = (summary: WhatIfSummary): boolean =>
  Boolean(summary.bestModel) && summary.bestDelta < 0;

function WhatIfLine({ summary, caveatLines }: { summary: WhatIfSummary; caveatLines: string[] }) {
  return (
    <Box flexDirection="column">
      <Text color={role.muted} wrap="truncate-end">
        what-if: all tokens on <Text color={role.body}>{summary.bestModel}</Text> ={" "}
        <Text color={role.cost}>{formatUSD(summary.bestCost)}</Text> vs{" "}
        {formatUSD(summary.actualCost)} actual
      </Text>
      {/* Mandatory caveat: verbatim and wrapping, never truncated. */}
      <Lines lines={caveatLines} />
    </Box>
  );
}

/** Shared ranked-by-waste master list + cache preview, for projects or sessions. */
function CacheHitList<T extends CacheMetrics>({
  items,
  itemKey,
  columns,
  pageSize,
  isActive,
  sortFields,
  filterText,
  label,
  previewTitle,
  previewHint,
  onOpen,
  onBack,
}: {
  items: T[];
  itemKey: (item: T) => string;
  columns: number;
  pageSize: number;
  isActive: boolean;
  sortFields: SortField<T>[];
  filterText: (item: T) => string;
  label: (item: T) => string;
  previewTitle: (item: T) => string;
  previewHint: string;
  onOpen: (item: T) => void;
  onBack: () => void;
}) {
  const sort = useSort(sortFields);
  const rows = sort.sorted(items);
  const [highlighted, setHighlighted] = useState<T | undefined>(rows[0]);
  // Dot + waste + ratio budget, plus the verdict word (padded to the longest
  // value, "efficient") and its separating space — the master row's colored
  // dot was color-only, invisible to colorblind users, so the word joins it.
  const nameW = Math.max(10, masterRowWidth(columns) - (2 + 8 + 1 + 6 + 1 + 2 + VERDICT_WIDTH + 1));

  return (
    <MasterDetail
      columns={columns}
      master={
        <FilterableList
          items={rows}
          isActive={isActive}
          pageSize={pageSize}
          onSelect={onOpen}
          onBack={onBack}
          onHighlight={setHighlighted}
          itemKey={itemKey}
          sortLabel={sort.label}
          onCycleSort={sort.cycle}
          onReverseSort={sort.reverse}
          filterText={filterText}
          renderItem={(r, sel) => {
            const verdict = cacheVerdict(r);
            return (
              <Text wrap="truncate-end" {...selection(sel)}>
                {gutter(sel)}
                {formatUSD(r.waste).padStart(8)} {`${r.ratio.toFixed(1)}×`.padStart(6)}{" "}
                <Text color={sel ? palette.bg : VERDICT_COLOR[verdict]}>
                  ● {verdict.padEnd(VERDICT_WIDTH)}
                </Text>{" "}
                {truncateLabel(label(r), nameW)}
              </Text>
            );
          }}
        />
      }
      detail={
        <CachePreview
          title={highlighted ? previewTitle(highlighted) : ""}
          row={highlighted}
          hint={previewHint}
        />
      }
    />
  );
}
