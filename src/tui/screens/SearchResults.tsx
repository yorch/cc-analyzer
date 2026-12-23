import { formatRelativeTime, formatUSD } from "../../cli/format.ts";
import type { SessionWithProject } from "../../core/queries.ts";
import { FilterableList } from "../components/FilterableList.tsx";
import { Text } from "../components/Text.tsx";
import { truncate } from "../text.ts";
import { gutter, role, selection } from "../theme.ts";

const projectName = (s: SessionWithProject): string =>
  s.projectPath?.split(/[\\/]/).filter(Boolean).pop() ?? "";

/** The sessions a search matched, newest first, to pick one from. */
export function SearchResults({
  sessions,
  width,
  pageSize,
  isActive,
  onOpen,
  onBack,
}: {
  sessions: SessionWithProject[];
  width: number;
  pageSize: number;
  isActive: boolean;
  onOpen: (session: SessionWithProject) => void;
  onBack: () => void;
}) {
  // marker, cost, date and the spaces between them.
  const rest = Math.max(12, width - (2 + 9 + 1 + 10 + 1));
  const projectW = Math.min(24, Math.floor(rest / 3));
  return (
    <FilterableList
      items={sessions}
      isActive={isActive}
      pageSize={pageSize}
      onSelect={onOpen}
      onBack={onBack}
      filterText={(s) => `${s.title ?? ""} ${s.sessionId ?? ""} ${s.projectPath ?? ""}`}
      renderItem={(s, sel) => (
        <Text wrap="truncate-end" {...selection(sel)}>
          {gutter(sel)}
          {formatUSD(s.cost).padStart(9)} {formatRelativeTime(s.mtimeMs).padEnd(10)}{" "}
          {truncate(s.title ?? s.sessionId ?? "(untitled)", rest - projectW - 1)}
          <Text color={sel ? undefined : role.muted}> {truncate(projectName(s), projectW)}</Text>
        </Text>
      )}
    />
  );
}
