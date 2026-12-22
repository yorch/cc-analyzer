import type { Database } from "bun:sqlite";
import { Box } from "ink";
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
  type SignalSession,
  scopeLabel,
  signalCaveat,
  signalDetail,
  signalSummary,
} from "../../core/session-signals.ts";
import { FilterableList } from "../components/FilterableList.tsx";
import { SessionPreview } from "../components/previews.tsx";
import { Text } from "../components/Text.tsx";
import { Lines } from "../components/ui.tsx";
import { shellBodyWidth } from "../shell/AppShell.tsx";
import { MasterDetail, masterRowWidth, masterWidth } from "../shell/MasterDetail.tsx";
import { truncate, wrapText } from "../text.ts";
import { gutter, role, selection } from "../theme.ts";
import { type SortField, useSort } from "../useSort.ts";
import { layoutMode } from "../useTermSize.ts";

const SESSION_SORT: SortField<SignalSession>[] = [
  { key: "value", label: "signal", value: (s) => s.value },
  { key: "recent", label: "recent", value: (s) => s.mtimeMs },
  { key: "cost", label: "cost", value: (s) => s.cost },
  { key: "title", label: "title", value: (s) => s.title ?? s.sessionId ?? "" },
];

/** Fewest finding rows worth showing above their text on a narrow terminal. */
const MIN_LIST_ROWS = 5;
/** Filter line, margin and range line of the list beside a detail pane. */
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
  onBack: () => void;
}

const sessionsTarget = (d: PortfolioDiagnostic): SessionsEvidence | undefined =>
  d.evidenceTargets?.find((t): t is SessionsEvidence => t.kind === "sessions");

/**
 * Every finding with its evidence, and behind each one the sessions it rests on,
 * ranked by the signal it cites. The other end of "retried 1,232 times": which
 * sessions, and open one.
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
  onBack,
}: Props) {
  const [highlighted, setHighlighted] = useState<PortfolioDiagnostic | undefined>(findings[0]);
  const [open, setOpen] = useState<SessionsEvidence>();
  const titleWidth = masterRowWidth(columns) - 4;
  // A narrow terminal has no detail pane, so the text goes under the list.
  const narrow = layoutMode(columns) === "narrow";
  // The pane's own width: the body less the list, its border and margins.
  const detailWidth = narrow
    ? shellBodyWidth(columns)
    : Math.max(20, shellBodyWidth(columns) - masterWidth(columns) - 2);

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
  const detail = (d: PortfolioDiagnostic) => {
    const section = d.evidenceTargets?.find((t) => t.kind === "section");
    const next = sessionsTarget(d)
      ? "↵ the sessions behind this"
      : section
        ? `see "${SECTION_LABEL[section.section]}" in cc-analyzer serve`
        : "";
    return [
      ...wrapText(d.title, detailWidth),
      "",
      ...wrapText(d.evidence, detailWidth),
      ...(d.projectId ? wrapText(`Project: ${label(d)}`, detailWidth) : []),
      "",
      ...wrapText(`Next: ${d.action}`, detailWidth),
      "",
      next,
    ];
  };
  // Under the list, every finding gets the same rows, so moving the cursor does
  // not resize the list.
  const detailRows = narrow
    ? Math.min(
        Math.max(0, ...findings.map((d) => detail(d).length)),
        Math.max(0, pageSize - 1 - Math.min(findings.length, MIN_LIST_ROWS)),
      )
    : pageSize + LIST_CHROME_ROWS;
  const listSize = narrow ? Math.max(1, pageSize - detailRows - 1) : pageSize;
  const detailText = highlighted && <Lines lines={detail(highlighted).slice(0, detailRows)} />;

  return (
    <Box flexDirection="column">
      {/* Hidden, not unmounted, while a finding is open: esc returns to its row. */}
      <Box flexDirection="column" display={open ? "none" : "flex"}>
        <MasterDetail
          columns={columns}
          master={
            <FilterableList
              items={findings}
              isActive={isActive && !open}
              pageSize={listSize}
              filterText={(d) => `${d.title} ${d.projectPath ?? ""}`}
              onSelect={(finding) => {
                const target = sessionsTarget(finding);
                if (target) setOpen(target);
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
          detail={detailText}
        />
        {narrow && <Box marginTop={1}>{detailText}</Box>}
      </Box>
      {open && (
        <EvidenceSessions
          db={db}
          target={open}
          costBasis={costBasis}
          columns={columns}
          pageSize={pageSize}
          isActive={isActive}
          onOpenSession={onOpenSession}
          onBack={() => setOpen(undefined)}
        />
      )}
    </Box>
  );
}

function EvidenceSessions({
  db,
  target,
  costBasis,
  columns,
  pageSize,
  isActive,
  onOpenSession,
  onBack,
}: Omit<Props, "findings" | "known"> & { target: SessionsEvidence }) {
  const report = useMemo(() => {
    const { kind: _kind, signal, ...scope } = target;
    return sessionsBySignal(db, signal, scope);
  }, [db, target]);
  const { signal } = report;
  const sort = useSort(SESSION_SORT);
  const rows = sort.sorted(report.rows);
  const [highlighted, setHighlighted] = useState<SignalSession | undefined>(rows[0]);

  const width = shellBodyWidth(columns);
  const scope = scopeLabel(report.scope);
  const info = SIGNAL_INFO[signal];
  const heading = `${info.title}${scope ? ` (${scope})` : ""}`;
  const summary = wrapText(signalSummary(report, costBasis), width);
  const caveat = signal === "corrections" ? signalCaveat(signal) : undefined;
  const framing = info.money ? costFramingNote(costBasis) : undefined;
  const lines = [
    ...summary,
    ...(framing ? wrapText(framing, width) : []),
    ...(caveat ? wrapText(caveat, width) : []),
  ];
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
            isActive={isActive}
            pageSize={listSize}
            filterText={(s) => `${s.title ?? ""} ${s.sessionId ?? ""} ${s.projectPath ?? ""}`}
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
