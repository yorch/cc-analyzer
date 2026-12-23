import type { Database } from "bun:sqlite";
import { Box, useApp, useInput } from "ink";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { knownLabelPairs } from "../cli/known-labels.ts";
import { claudeRoots } from "../core/claude-roots.ts";
import { inspectIndexStatus } from "../core/index-status.ts";
import type { IndexStatus } from "../core/index-status-types.ts";
import { INDEX_AGE_WARNING_MS } from "../core/index-status-types.ts";
import {
  buildPortfolioDiagnostics,
  type PortfolioDiagnostic,
} from "../core/portfolio-diagnostics.ts";
import { assemblePortfolioSignals } from "../core/portfolio-signals.ts";
import { getCostBasis } from "../core/prefs.ts";
import type { PricingTable } from "../core/pricing.ts";
import { labelProjects, projectDisplayName } from "../core/project-labels.ts";
import {
  type IndexedProject,
  type IndexedSession,
  indexedSessionById,
  listAllSessions,
  listIndexedProjects,
  listIndexedSessions,
  type SessionWithProject,
} from "../core/queries.ts";
import {
  cacheWasteByProject,
  costDistribution,
  durationSummary,
  localDayOfMs,
  MAX_PROJECT_ROWS,
  portfolioSummary,
  spendByMonth,
  streaks,
} from "../core/stats.ts";
import { type LedeDensity, ledeRows, PortfolioLede } from "./components/PortfolioLede.tsx";
import { Text } from "./components/Text.tsx";
import { HelpOverlay } from "./components/ui.tsx";
import { isFilterTyping } from "./inputGuard.ts";
import { keyIndex } from "./keys.ts";
import { type InsightsLevel, InsightsView } from "./screens/InsightsView.tsx";
import { ProjectsView } from "./screens/ProjectsView.tsx";
import { SearchResults } from "./screens/SearchResults.tsx";
import { type ClaudeSeams, SessionDetailScreen } from "./screens/SessionDetailScreen.tsx";
import { SessionListView } from "./screens/SessionListView.tsx";
import { ToolsView } from "./screens/ToolsView.tsx";
import { TrendsView } from "./screens/TrendsView.tsx";
import { findSessions } from "./sessionLookup.ts";
import { AppShell, type NavEntry, shellBodyRows } from "./shell/AppShell.tsx";
import { plural, truncateLabel } from "./text.ts";
import { role, tint } from "./theme.ts";
import { useIndexRevision } from "./useIndexRevision.ts";
import { useLive } from "./useLive.ts";
import { useTermSize } from "./useTermSize.ts";

interface Props {
  db: Database;
  pricing: PricingTable;
  indexStatus?: IndexStatus;
  /** Stands in for the local `claude` in tests. */
  claudeSeams?: ClaudeSeams;
}

/** Keys of a filterable list. */
const listHints = (inside: boolean) =>
  `type filter · tab sort · ↑↓ move · ↵ open · esc ${inside ? "back" : "menu"} · / search`;

const INSIGHTS_HINTS: Record<InsightsLevel, string> = {
  // Last hints go first on a small terminal, and nothing else there says that the
  // findings exist.
  projects: `→ findings · ${listHints(false)}`,
  drilled: listHints(true),
  "finding-list": "type filter · ↑↓ move · ↵ open · esc back · / search",
  "finding-text": "↑↓ scroll · esc back · / search",
  "finding-sessions": listHints(true),
};

type View = "portfolio" | "projects" | "sessions" | "insights" | "trends" | "tools";
const VIEW_KEYS: View[] = ["portfolio", "projects", "sessions", "insights", "trends", "tools"];
const RAIL: NavEntry[] = [
  { key: "portfolio", label: "portfolio", icon: "▤" },
  { key: "projects", label: "projects", icon: "▸" },
  { key: "sessions", label: "sessions", icon: "≡" },
  { key: "insights", label: "insights", icon: "◈" },
  { key: "trends", label: "trends", icon: "∿" },
  { key: "tools", label: "tools", icon: "⚒" },
];

/** Fewest list rows the lede may leave; below that it shows less. */
const MIN_LEDE_LIST_ROWS = 5;

export function App({ db, pricing, indexStatus, claudeSeams }: Props) {
  // Moves when indexed rows do: what was read from the index is read again when
  // another process (`cc-analyzer index`, `serve`) refreshes it, so the header,
  // the lists and their previews keep agreeing.
  const { revision, scannedAt } = useIndexRevision(db);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` says the tables changed
  const { projects, allSessions, summary, months, duration, distribution, streakInfo } = useMemo(
    () => ({
      projects: listIndexedProjects(db),
      allSessions: listAllSessions(db),
      summary: portfolioSummary(db),
      months: spendByMonth(db),
      duration: durationSummary(db),
      distribution: costDistribution(db),
      streakInfo: streaks(db, localDayOfMs(Date.now())),
    }),
    [db, revision],
  );
  const [status, setStatus] = useState(indexStatus);
  const started = useRef({ revision, scannedAt });
  useEffect(() => {
    // The notice was worked out for the index the TUI started with.
    if (
      !indexStatus ||
      (revision === started.current.revision && scannedAt === started.current.scannedAt)
    )
      return;
    inspectIndexStatus(db)
      .then(setStatus)
      .catch(() => {});
  }, [db, revision, scannedAt, indexStatus]);
  // Display-only preference, read once at the screen boundary — TUI
  // presentation components never touch the state dir themselves.
  const costBasis = useMemo(() => getCostBasis(), []);
  // Per-project cache efficiency for the project preview, at full width (the
  // default limit is a top-50 slice, which would make a filtered-for project
  // show no waste it actually has). Computed here, not in ProjectsView, so
  // switching rail views doesn't re-scan.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` says the tables changed
  const wasteByProject = useMemo(
    () => new Map(cacheWasteByProject(db, MAX_PROJECT_ROWS).map((r) => [r.projectId, r] as const)),
    [db, revision],
  );
  // Project-scoped portfolio findings for the preview. `audit: false` skips
  // the filesystem inventory scan at startup — no project-scoped rule *fires*
  // on the audit (context-tax-heavy only names unused MCP servers in its
  // action text), so the per-project set is the same either way. The Insights
  // screen still assembles its own full signals when opened.
  const [findingsByProject, setFindingsByProject] = useState<Map<string, PortfolioDiagnostic[]>>(
    () => new Map(),
  );
  // Deferred past first paint: assembling signals scans the whole index, and
  // doing it in render froze the UI with no frame on screen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` says the tables changed
  useEffect(() => {
    const timer = setTimeout(() => {
      const diagnostics = buildPortfolioDiagnostics(
        assemblePortfolioSignals(db, pricing, { audit: false }),
        costBasis,
      );
      const byProject = new Map<string, PortfolioDiagnostic[]>();
      for (const d of diagnostics) {
        if (!d.projectId) continue;
        byProject.set(d.projectId, [...(byProject.get(d.projectId) ?? []), d]);
      }
      setFindingsByProject(byProject);
    }, 0);
    return () => clearTimeout(timer);
  }, [db, pricing, costBasis, revision]);
  // Root-qualified labels for the drill breadcrumb — bare projectDisplayName
  // would render two same-path projects from different roots identically.
  const { label: projectLabel } = useMemo(
    () =>
      labelProjects(
        projects,
        (p) => projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
        (p) => p.claudeDir,
        knownLabelPairs(projects),
      ),
    [projects],
  );
  const { columns, rows } = useTermSize();

  const [view, setView, readView] = useLive<View>("portfolio");
  const [focus, setFocus] = useState<"rail" | "body">("body");
  const [drill, setDrill] = useState<IndexedProject | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` says the tables changed
  const drillSessions = useMemo(
    () => (drill ? listIndexedSessions(db, drill.projectId) : []),
    [db, drill, revision],
  );
  const [openSession, setOpenSession] = useState<IndexedSession | null>(null);
  const closeSession = useCallback(() => setOpenSession(null), []);
  // The Insights view drills on its own; the App only needs to label its keys.
  const [insightsLevel, setInsightsLevel] = useState<InsightsLevel>("projects");
  const { exit } = useApp();
  const [help, setHelp] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchInput, setSearchInput, readSearchInput] = useLive("");
  const [searchError, setSearchError] = useState<string | null>(null);
  /** Sessions matching what was typed, to pick one from. */
  const [picks, setPicks] = useState<{
    query: string;
    sessions: SessionWithProject[];
    total: number;
  } | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);

  const moveView = (delta: number) => {
    const idx = VIEW_KEYS.indexOf(readView());
    const next = VIEW_KEYS[Math.max(0, Math.min(idx + delta, VIEW_KEYS.length - 1))];
    if (next) setView(next);
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchInput("");
    setSearchError(null);
    setPicks(null);
  };

  const openFound = (session: IndexedSession) => {
    setOpenSession(session);
    closeSearch();
  };

  const handleSessionSearch = async (raw: string) => {
    if (!raw.trim()) return;
    setSearchLoading(true);
    setSearchError(null);
    try {
      const result = await findSessions(db, raw);
      if (result.ok) openFound(result.session);
      else if ("matches" in result) {
        setPicks({ query: result.query, sessions: result.matches, total: result.total });
      } else setSearchError(result.message);
    } finally {
      setSearchLoading(false);
    }
  };

  // Search prompt input handler — active only when search is open
  useInput(
    (input, key) => {
      if (!searchOpen) return;
      if (key.escape) return closeSearch();
      if (key.return) {
        void handleSessionSearch(readSearchInput());
        return;
      }
      if (key.backspace || key.delete) {
        setSearchInput(readSearchInput().slice(0, -1));
        return;
      }
      // Printable characters (including paste which arrives as multiple chars in quick succession)
      if (input && !key.ctrl && !key.meta && input.length === 1) {
        setSearchInput(readSearchInput() + input);
        return;
      }
      // Handle paste of multiple characters (e.g., full path)
      if (input && input.length > 1 && !key.ctrl && !key.meta) {
        setSearchInput(readSearchInput() + input);
      }
    },
    { isActive: searchOpen && !help && !picks },
  );

  useInput(
    (input, key) => {
      // A list filter that already has text owns every printable key, `/` and
      // `?` included — they are filter characters then, not global shortcuts.
      if (isFilterTyping()) return;
      if (searchOpen) return; // the search box owns every key, `?` included
      if (input === "?") return setHelp(true);
      if (input === "/") {
        closeSearch();
        setSearchOpen(true);
        return;
      }
      // Body focus or an open session: the active view owns input.
      if (openSession || focus !== "rail") return;
      if (key.upArrow) return moveView(-1);
      if (key.downArrow) return moveView(1);
      if (key.return || key.rightArrow || key.escape || key.leftArrow) return setFocus("body");
      const n = keyIndex("123456", input);
      if (n >= 0) {
        setView(VIEW_KEYS[n] as View);
        setFocus("body");
      }
    },
    // Active even while a session is open so `?` and `/` still work there.
    { isActive: !help && projects.length > 0 },
  );

  const isEmpty = projects.length === 0;
  useInput(
    (input, key) => {
      if (input === "q" || key.escape) exit();
    },
    { isActive: isEmpty },
  );

  const sessionActive = !help && !searchOpen;
  // Kept as one element across App renders so search keystrokes don't re-render a
  // possibly huge session tree. Not `memo(SessionDetailScreen)`: Ink's `useInput`
  // reads its handler through `useEffectEvent`, which React does not refresh inside
  // a memo() component, so every key would run the first render's closure forever.
  const sessionElement = useMemo(
    () =>
      openSession && (
        <SessionDetailScreen
          key={openSession.path}
          session={openSession}
          pricing={pricing}
          isActive={sessionActive}
          columns={columns}
          rows={rows}
          onBack={closeSession}
          costBasis={costBasis}
          claudeSeams={claudeSeams}
        />
      ),
    [openSession, pricing, sessionActive, columns, rows, closeSession, costBasis, claudeSeams],
  );

  if (isEmpty) return <EmptyIndex />;

  const bodyActive = focus === "body" && sessionActive && !openSession;
  const focusRail = () => setFocus("rail");
  const openProject = (p: IndexedProject) => {
    setDrill(p);
    setFocus("body");
  };
  const popDrill = () => setDrill(null);
  // By path: a continuation file or a copy repeats another row's session id.
  const openSessionAt = (path: string) => {
    const session = indexedSessionById(db, path);
    if (session) setOpenSession(session);
  };

  const showLede = view === "portfolio" && !drill;
  const indexNotice = status
    ? status.stale || status.lastRefreshedAt === null || (status.ageMs ?? 0) >= INDEX_AGE_WARNING_MS
      ? status.stale
        ? `Index behind: ${status.added} new · ${status.changed} changed · ${status.deleted} deleted · run cc-analyzer index`
        : status.lastRefreshedAt === null
          ? "Index refresh time unknown · run cc-analyzer index"
          : "Index refresh is over 24h old · run cc-analyzer index"
      : undefined
    : undefined;
  const lede = { summary, months, duration, distribution, streaks: streakInfo, costBasis };
  // Rows the shell may fill, and the rows a master list may render: the shell's
  // body minus the lede and the list's own filter line, margin and range line.
  // Exact, not estimated: every chrome line is one row and the lede counts its
  // own wrapped lines. On a terminal too short for both, the lede gives way.
  const shellRows = rows - (indexNotice ? 1 : 0);
  const LIST_CHROME_ROWS = 3;
  const ledeWidth = columns - 2;
  const listRows = shellBodyRows(shellRows) - LIST_CHROME_ROWS;
  const leavesRoom = (density: LedeDensity) =>
    listRows - ledeRows(lede, ledeWidth, density) >= MIN_LEDE_LIST_ROWS;
  const ledeDensity = leavesRoom("full") ? "full" : leavesRoom("compact") ? "compact" : "count";
  const listPageSize = Math.max(
    1,
    listRows - (showLede ? ledeRows(lede, ledeWidth, ledeDensity) : 0),
  );

  const breadcrumb = drill
    ? `projects ▸ ${truncateLabel(projectLabel(projects.find((p) => p.projectId === drill.projectId) ?? drill), Math.max(10, Math.min(60, columns - 38)))}`
    : view;

  const keyHints =
    focus === "rail"
      ? "↑↓ switch view · ↵ focus list · 1-6 jump · / search"
      : view === "trends"
        ? "tab/1·2·3·4 panel · m metric · g granularity · esc menu · / search"
        : view === "tools"
          ? "tab/1·2·3·4 panel · s sort · ↑↓ scroll · esc menu · / search"
          : view === "insights"
            ? INSIGHTS_HINTS[insightsLevel]
            : listHints(drill !== null);

  let body: React.ReactNode;
  if (view === "portfolio" || view === "projects") {
    body = (
      <>
        {/* Hidden, not unmounted, while drilled in: esc returns to the same row. */}
        <Box flexDirection="column" display={drill ? "none" : "flex"}>
          <ProjectsView
            projects={projects}
            db={db}
            wasteByProject={wasteByProject}
            findingsByProject={findingsByProject}
            columns={columns}
            pageSize={listPageSize}
            isActive={bodyActive && !drill}
            onOpen={openProject}
            onBack={focusRail}
          />
        </Box>
        {drill && (
          <SessionListView
            key={drill.projectId}
            sessions={drillSessions}
            columns={columns}
            pageSize={listPageSize}
            isActive={bodyActive}
            onOpen={setOpenSession}
            onBack={popDrill}
          />
        )}
      </>
    );
  } else if (view === "sessions") {
    body = (
      <SessionListView
        sessions={allSessions}
        columns={columns}
        pageSize={listPageSize}
        isActive={bodyActive}
        showProject
        onOpen={setOpenSession}
        onBack={focusRail}
      />
    );
  } else if (view === "insights") {
    body = (
      <InsightsView
        db={db}
        pricing={pricing}
        costBasis={costBasis}
        columns={columns}
        pageSize={listPageSize}
        isActive={bodyActive}
        onOpenSession={openSessionAt}
        onBack={focusRail}
        onLevel={setInsightsLevel}
      />
    );
  } else if (view === "trends") {
    body = (
      <TrendsView
        db={db}
        columns={columns}
        rows={shellRows}
        isActive={bodyActive}
        onBack={focusRail}
      />
    );
  } else {
    body = (
      <ToolsView
        db={db}
        columns={columns}
        rows={shellRows}
        isActive={bodyActive}
        onBack={focusRail}
      />
    );
  }

  // One layer shows at a time; the ones under it stay mounted and hidden, so
  // closing a session, the help or the search returns to the same row, sort,
  // filter and panel. Each layer states `display` in both states: when React
  // removes the prop from a reused box, Ink reads that as "none" and the whole
  // screen goes blank.
  const layer = help ? "help" : searchOpen ? "search" : openSession ? "session" : "shell";
  const layerProps = (name: typeof layer) => ({
    flexDirection: "column" as const,
    padding: 1,
    display: layer === name ? ("flex" as const) : ("none" as const),
  });

  return (
    <>
      <Box key="shell" {...layerProps("shell")}>
        <AppShell
          breadcrumb={breadcrumb}
          entries={RAIL}
          active={view}
          keyHints={keyHints}
          columns={columns}
          rows={rows}
          railFocused={focus === "rail"}
          notice={indexNotice}
          lede={
            showLede ? (
              <PortfolioLede {...lede} width={ledeWidth} density={ledeDensity} />
            ) : undefined
          }
        >
          {body}
        </AppShell>
      </Box>
      {sessionElement && (
        <Box key="session" {...layerProps("session")}>
          {sessionElement}
        </Box>
      )}
      {layer === "help" && (
        <Box key="help" {...layerProps("help")}>
          <HelpOverlay isActive rows={rows} columns={columns} onClose={() => setHelp(false)} />
        </Box>
      )}
      {layer === "search" && (
        <Box key="search" {...layerProps("search")}>
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={tint("cyan")}
            paddingX={1}
            paddingY={picks ? 0 : 1}
          >
            <Text bold color="cyan" wrap="truncate-end">
              {picks
                ? `${picks.total > picks.sessions.length ? `${picks.sessions.length} of ` : ""}${plural(picks.total, "session")} matching "${picks.query}"`
                : "Open or find a session"}
            </Text>
            {picks ? (
              <SearchResults
                sessions={picks.sessions}
                width={columns - 6}
                // The App's padding, the box's border and title, the list's own
                // lines and the key hint.
                pageSize={Math.max(1, rows - 10)}
                isActive={!help}
                onOpen={openFound}
                onBack={() => setPicks(null)}
              />
            ) : (
              <>
                <Text color={role.muted}>
                  Session id, .jsonl path, or words from a title, project or alias
                </Text>
                <Box marginTop={1}>
                  <Text color="cyan">❯ </Text>
                  <Text>{searchInput}</Text>
                  <Text color={role.muted}>█</Text>
                </Box>
                {searchLoading && <Text color={role.muted}>Resolving…</Text>}
                {searchError && <Text color="red">{searchError}</Text>}
              </>
            )}
            <Box marginTop={picks ? 0 : 1}>
              <Text color={role.muted} wrap="truncate-end">
                {picks
                  ? "type to narrow · ↑↓ move · ↵ open · esc back"
                  : "Press Enter to open · Esc to cancel · paste supported"}
              </Text>
            </Box>
          </Box>
        </Box>
      )}
    </>
  );
}

/** Nothing indexed: say where the scan looked, since that is the usual cause. */
function EmptyIndex() {
  const roots = useMemo(() => claudeRoots(), []);
  return (
    <Box flexDirection="column" padding={1}>
      <Text color={role.heading}>The index is empty: no Claude Code sessions were found.</Text>
      <Text color={role.body}>
        Looked for projects/*/*.jsonl in{" "}
        {roots.length === 1 ? "this directory" : "these directories"}:
      </Text>
      {roots.map((r) => (
        <Text key={r.path} color={role.accent}>
          {"  "}
          {r.path}
        </Text>
      ))}
      <Box marginTop={1} flexDirection="column">
        <Text color={role.body}>
          If your sessions are elsewhere, run{" "}
          <Text color={role.accent}>{"cc-analyzer claude-dir set <path>"}</Text> or set
          CLAUDE_CONFIG_DIR, then relaunch.
        </Text>
        <Text color={role.body}>
          If the directory is right, use Claude Code once, then relaunch.
        </Text>
      </Box>
      <Box marginTop={1}>
        <Text color={role.muted}>q or esc quits</Text>
      </Box>
    </Box>
  );
}
