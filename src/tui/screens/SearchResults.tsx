import type { Database } from "bun:sqlite";
import { Box } from "ink";
import { useCallback, useMemo } from "react";
import { formatRelativeTime, formatUSD } from "../../cli/format.ts";
import { type SessionWithProject, searchSessions } from "../../core/queries.ts";
import { useActiveList } from "../activeList.ts";
import { FilterableList } from "../components/FilterableList.tsx";
import { Text } from "../components/Text.tsx";
import { hints } from "../hints.ts";
import { plural, truncate } from "../text.ts";
import { gutter, role, selection } from "../theme.ts";

const projectName = (s: SessionWithProject): string =>
  s.projectAlias ?? s.projectPath?.split(/[\\/]/).filter(Boolean).pop() ?? "";

/**
 * The sessions a search matched, newest first, to pick one from. The list holds
 * the first of them only, so narrowing asks the index again, by the same rule.
 */
export function SearchResults({
  db,
  query,
  revision,
  width,
  pageSize,
  isActive,
  onOpen,
  onBack,
}: {
  db: Database;
  query: string;
  /** Changes when the index does. */
  revision: string;
  width: number;
  pageSize: number;
  isActive: boolean;
  onOpen: (session: SessionWithProject) => void;
  onBack: () => void;
}) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` says the tables changed
  const search = useCallback(
    (narrow: string) => {
      const { sessions, total } = searchSessions(db, query, { narrow });
      return { items: sessions, total };
    },
    [db, query, revision],
  );
  const all = useMemo(() => search(""), [search]);
  const list = useActiveList();
  // marker, cost, date and the spaces between them.
  const rest = Math.max(12, width - (2 + 9 + 1 + 10 + 1));
  const projectW = Math.min(24, Math.floor(rest / 3));
  return (
    <Box flexDirection="column">
      <Text bold color="cyan" wrap="truncate-end">
        {plural(all.total, "session")} matching "{query}"
      </Text>
      <FilterableList
        items={all.items}
        total={all.total}
        search={search}
        itemKey={(s) => s.path}
        isActive={isActive}
        pageSize={pageSize}
        onSelect={onOpen}
        onBack={onBack}
        renderItem={(s, sel) => (
          <Text wrap="truncate-end" {...selection(sel)}>
            {gutter(sel)}
            {formatUSD(s.cost).padStart(9)} {formatRelativeTime(s.mtimeMs).padEnd(10)}{" "}
            {truncate(s.title ?? s.sessionId ?? "(untitled)", rest - projectW - 1)}
            <Text color={sel ? undefined : role.muted}> {truncate(projectName(s), projectW)}</Text>
          </Text>
        )}
      />
      <Text color={role.muted} wrap="truncate-end">
        {hints(
          "type to narrow",
          list?.rows !== 0 && list?.rows !== 1 && "↑↓ move",
          list?.rows !== 0 && "↵ open",
          list?.typing ? "esc clear" : "esc back",
        )}
      </Text>
    </Box>
  );
}
