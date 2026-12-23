import type { Database } from "bun:sqlite";
import { Box, useInput } from "ink";
import { useMemo, useState } from "react";
import { type CostBasis, costFramingNote } from "../../core/cost-framing.ts";
import type { PortfolioDiagnostic } from "../../core/portfolio-diagnostics.ts";
import { type KnownLabel, labelProjects, projectDisplayName } from "../../core/project-labels.ts";
import { sessionsBySignal } from "../../core/session-signal-query.ts";
import {
  formatSignalNumber,
  SECTION_LABEL,
  type SessionsEvidence,
  SIGNAL_INFO,
  type SignalReport,
  type SignalSession,
  scopeLabel,
  signalCaveat,
  signalDetail,
  signalSummary,
} from "../../core/session-signals.ts";
import { useActiveList } from "../activeList.ts";
import { FilterableList } from "../components/FilterableList.tsx";
import { SessionPreview } from "../components/previews.tsx";
import { ScrollView } from "../components/ScrollView.tsx";
import { Text } from "../components/Text.tsx";
import { Lines } from "../components/ui.tsx";
import { hints, listHints, useHints } from "../hints.ts";
import { shellBodyWidth } from "../shell/AppShell.tsx";
import { MasterDetail, masterRowWidth, masterWidth } from "../shell/MasterDetail.tsx";
import { plural, truncate, wrapText } from "../text.ts";
import { gutter, role, selection } from "../theme.ts";
import { type SortField, useSort } from "../useSort.ts";
import { layoutMode } from "../useTermSize.ts";

const SESSION_SORT: SortField<SignalSession>[] = [
  { key: "value", label: "signal", value: (s) => s.value },
  { key: "recent", label: "recent", value: (s) => s.mtimeMs },
  { key: "cost", label: "cost", value: (s) => s.cost },
  { key: "title", label: "title", value: (s) => s.title ?? s.sessionId ?? "" },
];

/** Fewest session rows worth showing under the text that explains them. */
const MIN_LIST_ROWS = 3;
/** Filter line, margin and range line of a list, which its `pageSize` leaves out. */
const LIST_CHROME_ROWS = 3;

interface Props {
  db: Database;
  findings: PortfolioDiagnostic[];
  /** Every indexed project, so a name held by two roots is told apart. */
  known: readonly KnownLabel[];
  costBasis: CostBasis;
  columns: number;
  /** Rows a list may show, excluding its own chrome. */
  pageSize: number;
  isActive: boolean;
  onOpenSession: (path: string) => void;
  /** Says which keys work now, for the key bar. */
  onHints?: (hints: string) => void;
  onBack: () => void;
}

const findingKey = (d: PortfolioDiagnostic): string => `${d.code}:${d.projectId ?? ""}`;

const sessionsTarget = (d: PortfolioDiagnostic): SessionsEvidence | undefined =>
  d.evidenceTargets?.find((t): t is SessionsEvidence => t.kind === "sessions");

/** What a ranked list says above its rows: the total, and the mandatory notes. */
function reportLines(report: SignalReport, costBasis: CostBasis, width: number): string[] {
  const { signal } = report;
  const framing = SIGNAL_INFO[signal].money ? costFramingNote(costBasis) : undefined;
  const caveat = signal === "corrections" ? signalCaveat(signal) : undefined;
  return [signalSummary(report, costBasis), framing, caveat].flatMap((text) =>
    text ? wrapText(text, width) : [],
  );
}

/**
 * Every finding with its evidence, and behind each one the sessions it rests on,
 * ranked by the signal it cites. The other end of "retried 1,232 times": which
 * sessions, and open one.
 *
 * The text of a finding must be readable whole at any size. Where the pane beside
 * the list cannot hold it (or there is no pane), ↵ opens it as a scrolling page
 * first, and ↵ there goes on to the sessions.
 */
export function FindingsView({
  db,
  findings,
  known,
  costBasis,
  columns,
  pageSize,
  isActive,
  onOpenSession,
  onHints,
  onBack,
}: Props) {
  const [highlighted, setHighlighted] = useState<PortfolioDiagnostic | undefined>(findings[0]);
  const [opened, setOpen] = useState<{ finding: PortfolioDiagnostic; step: "text" | "sessions" }>();
  // A reindex words the findings again. One that no longer holds stays as it was
  // read, rather than closing under the reader.
  const open = useMemo(() => {
    if (!opened) return undefined;
    const key = findingKey(opened.finding);
    return { ...opened, finding: findings.find((d) => findingKey(d) === key) ?? opened.finding };
  }, [opened, findings]);

  const width = shellBodyWidth(columns);
  const narrow = layoutMode(columns) === "narrow";
  // The pane's own width: the body less the list, its border and margins.
  const paneWidth = Math.max(20, width - masterWidth(columns) - 2);
  const paneRows = pageSize + LIST_CHROME_ROWS;
  const titleWidth = masterRowWidth(columns) - 4;

  const { label } = useMemo(
    () =>
      labelProjects(
        findings.filter((d) => d.projectId),
        (d) => projectDisplayName(d.projectPath, d.projectId ?? "", d.projectAlias),
        (d) => d.claudeDir ?? "",
        known,
      ),
    [findings, known],
  );
  const target = open && sessionsTarget(open.finding);
  // `findings` changes identity only when the index is read again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  const report = useMemo(() => {
    if (!target) return undefined;
    const { kind: _kind, signal, ...scope } = target;
    return sessionsBySignal(db, signal, scope);
  }, [db, target, findings]);

  const text = (d: PortfolioDiagnostic, at: number): string[] => {
    const section = d.evidenceTargets?.find((t) => t.kind === "section");
    return [
      ...wrapText(d.title, at),
      "",
      ...wrapText(d.evidence, at),
      ...(d.projectId ? wrapText(`Project: ${label(d)}`, at) : []),
      "",
      ...wrapText(`Next: ${d.action}`, at),
      ...(section && !sessionsTarget(d)
        ? ["", ...wrapText(`See "${SECTION_LABEL[section.section]}" in cc-analyzer serve`, at)]
        : []),
    ];
  };
  const pane = (d: PortfolioDiagnostic) => {
    const lines = text(d, paneWidth);
    const next = sessionsTarget(d) ? ["", "↵ the sessions behind this"] : [];
    if (lines.length + next.length <= paneRows) return { lines: [...lines, ...next], cut: false };
    return { lines: [...lines.slice(0, Math.max(0, paneRows - 1)), "… ↵ reads it all"], cut: true };
  };
  const opens = (d: PortfolioDiagnostic) =>
    narrow || pane(d).cut || sessionsTarget(d) !== undefined;
  const [scrolls, setScrolls] = useState(false);
  const list = useActiveList();
  useHints(
    onHints,
    open?.step === "text"
      ? hints(scrolls && "↑↓ scroll", report && "↵ sessions", "esc back", "/ search")
      : listHints(list, {
          esc: "back",
          sort: open !== undefined,
          opens: open !== undefined || (highlighted !== undefined && opens(highlighted)),
        }),
  );
  const shown = narrow || !highlighted ? undefined : pane(highlighted);

  // Room for the list's own explanation above it, once the heading has its row.
  const summary = report ? reportLines(report, costBasis, width) : [];
  const fits = pageSize - 1 - summary.length >= MIN_LIST_ROWS;

  return (
    <Box flexDirection="column">
      {/* Hidden, not unmounted, while a finding is open: esc returns to its row. */}
      <Box flexDirection="column" display={open ? "none" : "flex"}>
        <MasterDetail
          columns={columns}
          master={
            <FilterableList
              items={findings}
              itemKey={findingKey}
              isActive={isActive && !open}
              pageSize={pageSize}
              filterText={(d) => `${d.title} ${d.projectId ? label(d) : ""} ${d.projectPath ?? ""}`}
              onSelect={(finding) => {
                if (narrow || pane(finding).cut) setOpen({ finding, step: "text" });
                else if (sessionsTarget(finding)) setOpen({ finding, step: "sessions" });
              }}
              onBack={onBack}
              onHighlight={setHighlighted}
              renderItem={(d, sel) => (
                <Text
                  wrap="truncate-end"
                  color={d.severity === "warning" ? role.accent : role.muted}
                  {...selection(sel)}
                >
                  {gutter(sel)}
                  {d.severity === "warning" ? "!" : "·"} {truncate(d.title, titleWidth)}
                </Text>
              )}
            />
          }
          detail={shown && <Lines lines={shown.lines} />}
        />
      </Box>
      {open?.step === "text" && (
        <FindingText
          lines={[...text(open.finding, width), ...(summary.length > 0 ? ["", ...summary] : [])]}
          sessions={report?.sessions}
          rows={paneRows}
          isActive={isActive}
          onOverflow={setScrolls}
          onOpen={() => setOpen({ ...open, step: "sessions" })}
          onBack={() => setOpen(undefined)}
        />
      )}
      {open?.step === "sessions" && report && (
        <EvidenceSessions
          report={report}
          // Too short for both: the rows win, and the text is one esc away.
          lines={
            fits ? summary : [truncate(summary.join(" "), width), "… esc shows this text whole"]
          }
          columns={columns}
          pageSize={pageSize}
          isActive={isActive}
          onOpenSession={onOpenSession}
          onBack={() =>
            setOpen(
              !fits || narrow || pane(open.finding).cut ? { ...open, step: "text" } : undefined,
            )
          }
        />
      )}
    </Box>
  );
}

/** One finding in full. The way on stays below the text, however far it scrolls. */
function FindingText({
  lines,
  sessions,
  rows,
  isActive,
  onOverflow,
  onOpen,
  onBack,
}: {
  lines: string[];
  /** How many sessions ↵ lists; undefined when the finding has no list. */
  sessions: number | undefined;
  rows: number;
  isActive: boolean;
  onOverflow: (overflows: boolean) => void;
  onOpen: () => void;
  onBack: () => void;
}) {
  useInput(
    (_input, key) => {
      if (key.escape) onBack();
      else if (key.return && sessions !== undefined) onOpen();
    },
    { isActive },
  );
  return (
    <Box flexDirection="column">
      <ScrollView
        height={sessions === undefined ? rows : rows - 1}
        isActive={isActive}
        onOverflow={onOverflow}
      >
        <Lines lines={lines} />
      </ScrollView>
      {sessions !== undefined && (
        <Text color={role.accent} wrap="truncate-end">
          ↵ the {plural(sessions, "session")} behind this
        </Text>
      )}
    </Box>
  );
}

function EvidenceSessions({
  report,
  lines,
  columns,
  pageSize,
  isActive,
  onOpenSession,
  onBack,
}: Pick<Props, "columns" | "pageSize" | "isActive" | "onOpenSession" | "onBack"> & {
  report: SignalReport;
  lines: string[];
}) {
  const { signal } = report;
  const sort = useSort(SESSION_SORT);
  const rows = sort.sorted(report.rows);
  const [highlighted, setHighlighted] = useState<SignalSession | undefined>(rows[0]);

  const scope = scopeLabel(report.scope);
  const info = SIGNAL_INFO[signal];
  const heading = `${info.title}${scope ? ` (${scope})` : ""}`;
  const listSize = Math.max(1, pageSize - 1 - lines.length);
  const titleWidth = Math.max(8, masterRowWidth(columns) - 12);

  return (
    <Box flexDirection="column">
      <Text color={role.heading} wrap="truncate-end">
        {heading}
      </Text>
      <Lines lines={lines} />
      <MasterDetail
        columns={columns}
        master={
          <FilterableList
            items={rows}
            itemKey={(s) => s.path}
            isActive={isActive}
            pageSize={listSize}
            filterText={(s) =>
              `${s.title ?? ""} ${s.sessionId ?? ""} ${s.projectAlias ?? ""} ${s.projectPath ?? ""}`
            }
            onSelect={(s) => onOpenSession(s.path)}
            onBack={onBack}
            onHighlight={setHighlighted}
            sortLabel={sort.label}
            onCycleSort={sort.cycle}
            onReverseSort={sort.reverse}
            renderItem={(s, sel) => (
              <Text wrap="truncate-end" {...selection(sel)}>
                {gutter(sel)}
                {formatSignalNumber(signal, s.value).padStart(8)}{" "}
                {truncate(s.title ?? s.sessionId ?? "(untitled)", titleWidth)}
              </Text>
            )}
          />
        }
        detail={
          highlighted && (
            <Box flexDirection="column">
              <Text color={role.body} wrap="truncate-end">
                {info.column}: {formatSignalNumber(signal, highlighted.value)}
                {signalDetail(signal, highlighted) && ` · ${signalDetail(signal, highlighted)}`}
              </Text>
              <SessionPreview session={highlighted} />
            </Box>
          )
        }
      />
    </Box>
  );
}
