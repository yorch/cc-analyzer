import type { Database } from "bun:sqlite";
import { useMemo, useState } from "react";
import { formatUSD } from "../../cli/format.ts";
import { knownLabelPairs } from "../../cli/known-labels.ts";
import type { PortfolioDiagnostic } from "../../core/portfolio-diagnostics.ts";
import { labelProjects, projectDisplayName } from "../../core/project-labels.ts";
import type { IndexedProject } from "../../core/queries.ts";
import { type ProjectCacheRow, projectPreviewStats } from "../../core/stats.ts";
import { FilterableList } from "../components/FilterableList.tsx";
import { ProjectPreview } from "../components/previews.tsx";
import { Text } from "../components/Text.tsx";
import { MasterDetail, masterRowWidth } from "../shell/MasterDetail.tsx";
import { truncateLabel } from "../text.ts";
import { gutter, selection } from "../theme.ts";
import { type SortField, useSort } from "../useSort.ts";

/** Sort/filter fields; `name` is built per-render against the qualified label
 * (see `labelProjects` below) so a `[root]`-suffixed name sorts and filters
 * exactly as displayed rather than by its unqualified path. */
function sortFields(label: (p: IndexedProject) => string): SortField<IndexedProject>[] {
  return [
    { key: "recent", label: "recent", value: (p) => p.lastActivityMs },
    { key: "cost", label: "cost", value: (p) => p.cost },
    { key: "tokens", label: "tokens", value: (p) => p.ioTokens + p.cacheTokens },
    { key: "sessions", label: "sessions", value: (p) => p.sessions },
    { key: "name", label: "name", value: label },
  ];
}

interface Props {
  projects: IndexedProject[];
  db: Database;
  /** Cache-efficiency rows keyed by project id (absent = no cache activity),
   * computed once at the App boundary so switching views doesn't re-scan. */
  wasteByProject: ReadonlyMap<string, ProjectCacheRow>;
  /** Project-scoped portfolio findings keyed by project id (most are empty). */
  findingsByProject: ReadonlyMap<string, PortfolioDiagnostic[]>;
  columns: number;
  pageSize?: number;
  isActive: boolean;
  onOpen: (project: IndexedProject) => void;
  onBack: () => void;
}

/** Projects list (master) driving a live project preview (detail). */
export function ProjectsView({
  projects,
  db,
  wasteByProject,
  findingsByProject,
  columns,
  pageSize,
  isActive,
  onOpen,
  onBack,
}: Props) {
  // Two Claude roots can each hold a project for the same working directory, so
  // the labels would be byte-identical. The shared labeller qualifies only the
  // ones that actually collide.
  const { label } = useMemo(
    () =>
      labelProjects(
        projects,
        (p) => projectDisplayName(p.projectPath, p.projectId, p.projectAlias),
        (p) => p.claudeDir,
        knownLabelPairs(projects),
      ),
    [projects],
  );
  const sort = useSort(useMemo(() => sortFields(label), [label]));
  const rows = sort.sorted(projects);
  const [highlighted, setHighlighted] = useState<IndexedProject | undefined>(rows[0]);
  // Data acquisition stays at the screen boundary: the preview receives plain
  // props. Keyed on the stable projectId string (not the row object) so a
  // future parent that recreates project rows can't defeat the memo.
  const highlightedId = highlighted?.projectId;
  // `projects` changes identity only when the index is read again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  const previewStats = useMemo(
    () => (highlightedId ? projectPreviewStats(db, highlightedId) : undefined),
    [db, highlightedId, projects],
  );
  // Master rows are a lean index (cost + name); full stats live in the preview.
  const nameW = Math.max(10, masterRowWidth(columns) - 12);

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
          itemKey={(p) => p.projectId}
          sortLabel={sort.label}
          onCycleSort={sort.cycle}
          onReverseSort={sort.reverse}
          filterText={label}
          renderItem={(p, sel) => (
            <Text wrap="truncate-end" {...selection(sel)}>
              {gutter(sel)}
              {formatUSD(p.cost).padStart(9)} {truncateLabel(label(p), nameW)}
            </Text>
          )}
        />
      }
      detail={
        <ProjectPreview
          project={highlighted}
          stats={previewStats}
          cache={highlightedId ? wasteByProject.get(highlightedId) : undefined}
          findings={highlightedId ? findingsByProject.get(highlightedId) : undefined}
          // The detail pane sits beside the list: its line budget is the list's
          // page size plus the list's own header and scroll-indicator rows.
          maxRows={pageSize !== undefined ? pageSize + 2 : undefined}
        />
      }
    />
  );
}
