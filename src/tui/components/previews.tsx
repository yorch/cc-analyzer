import { Box } from "ink";
import { formatCount, formatRelativeTime, formatTokens, formatUSD } from "../../cli/format.ts";
import type { PortfolioDiagnostic } from "../../core/portfolio-diagnostics.ts";
import { projectDisplayName } from "../../core/project-labels.ts";
import type { IndexedProject, IndexedSession, SessionWithProject } from "../../core/queries.ts";
import {
  type CacheMetrics,
  cacheVerdict,
  type ProjectCacheRow,
  type ProjectPreviewStats,
} from "../../core/stats.ts";
import { sparkline } from "../charts.ts";
import { plural, truncate, truncateLabel } from "../text.ts";
import { palette, role, VERDICT_COLOR } from "../theme.ts";
import { Text } from "./Text.tsx";

/** A padded `label   value` line, shared by the preview panes. */
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Text wrap="truncate-end">
      <Text color={role.muted}>{label.padEnd(12)}</Text>
      {children}
    </Text>
  );
}

function cacheShare(io: number, cache: number): string {
  const total = io + cache;
  if (total === 0) return "—";
  return `${Math.round((cache / total) * 100)}%`;
}

const SPARK_WEEKS = 26;

/** Detail-pane summary for a selected project, with per-project chart lines
 * (weekly burn sparkline + distribution ramps). `stats`/`cache`/`findings`
 * arrive as plain props from the screen boundary — this component never
 * touches the db. `cache` is absent (not zero) for a project with no
 * cache-write activity; `findings` are the portfolio diagnostics scoped to
 * this project, usually empty. `maxRows` is the pane's line budget: the shell
 * pins itself to the terminal height and clips nothing gracefully, so on a
 * short terminal the preview drops its lowest-priority blocks (hot files
 * first, then the chart lines) instead of overflowing the frame. */
export function ProjectPreview({
  project,
  stats,
  cache,
  findings = [],
  maxRows = Number.POSITIVE_INFINITY,
}: {
  project: IndexedProject | undefined;
  stats: ProjectPreviewStats | undefined;
  cache?: ProjectCacheRow;
  findings?: PortfolioDiagnostic[];
  maxRows?: number;
}) {
  if (!project) return <Text color={role.muted}>(no selection)</Text>;
  const weekly = stats?.weeklyBurn.slice(-SPARK_WEEKS) ?? [];
  const dist = stats?.distribution;
  const depth = stats?.turnDepth;
  const allHot = stats?.hotFiles ?? [];

  // Line budget: title + blank, the vitals block, and the trailing hint are
  // always kept; the chart block and the hot-files block are included only
  // when they still fit, charts first (they summarize, hot files itemize).
  const vitalsLines =
    5 + // spend, sessions, tokens, cache, last active
    (cache ? 1 : 0) +
    (project.compactions > 0 ? 1 : 0) +
    (findings.length > 0 ? 1 : 0);
  const chartLines =
    (weekly.length > 1 ? 1 : 0) +
    (dist && dist.sessions > 0 ? 1 : 0) +
    (depth && depth.turns > 0 ? 1 : 0);
  const base = 2 + vitalsLines + 2; // title + blank … + blank + hint
  const showCharts = chartLines > 0 && base + 1 + chartLines <= maxRows;
  const afterCharts = base + (showCharts ? 1 + chartLines : 0);
  const hot = allHot.length > 0 && afterCharts + 2 + allHot.length <= maxRows ? allHot : [];
  return (
    <Box flexDirection="column">
      <Text bold color={role.heading} wrap="truncate-end">
        {truncateLabel(
          projectDisplayName(project.projectPath, project.projectId, project.projectAlias),
          48,
        )}
      </Text>
      <Box marginTop={1} flexDirection="column">
        <Field label="spend">
          <Text color={role.cost}>{formatUSD(project.cost)}</Text>
        </Field>
        <Field label="sessions">
          <Text color={role.body}>{formatCount(project.sessions)}</Text>
        </Field>
        <Field label="tokens">
          <Text color={role.body}>{formatTokens(project.ioTokens, project.cacheTokens)}</Text>
        </Field>
        <Field label="cache">
          <Text color={palette.green}>{cacheShare(project.ioTokens, project.cacheTokens)}</Text>
          <Text color={role.muted}> of tokens</Text>
        </Field>
        {cache && (
          <Field label="cache eff.">
            {/* Dot + verdict word: the word keeps it legible without color. */}
            <Text color={VERDICT_COLOR[cacheVerdict(cache)]}>● {cacheVerdict(cache)}</Text>
            <Text color={role.muted}> · {cache.ratio.toFixed(1)}× read:write · </Text>
            <Text color={role.cost}>{formatUSD(cache.waste)}</Text>
            <Text color={role.muted}> wasted</Text>
          </Field>
        )}
        <Field label="last active">
          <Text color={role.body}>{formatRelativeTime(project.lastActivityMs)}</Text>
        </Field>
        {project.compactions > 0 && (
          <Field label="compactions">
            <Text color={role.body}>{formatCount(project.compactions)}</Text>
            <Text color={role.muted}> context-window hits</Text>
          </Field>
        )}
        {findings.length > 0 && (
          <Field label="findings">
            {/* Same glyphs as the Insights header: ! warning, · info. */}
            <Text color={findings.some((d) => d.severity === "warning") ? role.accent : role.muted}>
              {findings.some((d) => d.severity === "warning") ? "!" : "·"}{" "}
              {formatCount(findings.length)}
            </Text>
            <Text color={role.muted}> · {truncate(findings[0]?.title ?? "", 34)}</Text>
          </Field>
        )}
      </Box>
      {showCharts && (
        <Box marginTop={1} flexDirection="column">
          {weekly.length > 1 && (
            <Field label="burn / week">
              <Text color={palette.amber}>{sparkline(weekly, 28)}</Text>
            </Field>
          )}
          {dist && dist.sessions > 0 && (
            <Field label="sess cost">
              <Text color={palette.amber}>
                {sparkline(
                  dist.buckets.map((b) => b.count),
                  dist.buckets.length,
                )}
              </Text>
              <Text color={role.muted}> &lt;1¢→$100+ · median {formatUSD(dist.p50)}</Text>
            </Field>
          )}
          {depth && depth.turns > 0 && (
            <Field label="turn depth">
              <Text color={palette.amber}>
                {sparkline(
                  depth.buckets.map((b) => b.turns),
                  depth.buckets.length,
                )}
              </Text>
              <Text color={role.muted}> 1→16+ · avg {depth.avgDepth.toFixed(1)} calls</Text>
            </Field>
          )}
        </Box>
      )}
      {hot.length > 0 && (
        <Box marginTop={1} flexDirection="column">
          <Text color={role.muted}>hot files · written or edited across sessions</Text>
          {hot.map((f) => (
            <Text key={f.file} wrap="truncate-end">
              <Text color={role.body}>{String(f.sessions).padStart(3)}× </Text>
              <Text color={role.muted}>
                {truncateLabel(
                  relFile(f.file, project.projectAlias ? null : project.projectPath),
                  44,
                )}
              </Text>
            </Text>
          ))}
        </Box>
      )}
      <Box marginTop={1}>
        <Text color={role.muted}>↵ browse this project's sessions</Text>
      </Box>
    </Box>
  );
}

/** A file path relative to the project root, when it lives under it. */
function relFile(file: string, projectPath: string | null): string {
  const prefix = projectPath ? `${projectPath}/` : "";
  return prefix && file.startsWith(prefix) ? file.slice(prefix.length) : file;
}

/** Detail-pane summary for a selected session. */
export function SessionPreview({
  session,
}: {
  session: IndexedSession | SessionWithProject | undefined;
}) {
  if (!session) return <Text color={role.muted}>(no selection)</Text>;
  const projectPath = "projectPath" in session ? session.projectPath : null;
  return (
    <Box flexDirection="column">
      <Text bold color={role.heading} wrap="truncate-end">
        {truncate(session.title ?? session.sessionId ?? "(untitled)", 48)}
      </Text>
      <Box marginTop={1} flexDirection="column">
        {projectPath ? (
          <Field label="project">
            <Text color={role.body}>{truncateLabel(projectPath, 40)}</Text>
          </Field>
        ) : null}
        <Field label="cost">
          <Text color={role.cost}>{formatUSD(session.cost)}</Text>
          {session.costEstimated ? <Text color={role.muted}> (est)</Text> : null}
        </Field>
        <Field label="tokens">
          <Text color={role.body}>{formatTokens(session.ioTokens, session.cacheTokens)}</Text>
        </Field>
        <Field label="cache">
          <Text color={palette.green}>{cacheShare(session.ioTokens, session.cacheTokens)}</Text>
          <Text color={role.muted}> of tokens</Text>
        </Field>
        <Field label="turns">
          <Text color={role.body}>
            {session.turns} · {plural(session.apiCalls, "call")} ·{" "}
            {plural(session.toolCalls, "tool")}
          </Text>
        </Field>
        {session.startTime ? (
          <Field label="started">
            <Text color={role.body}>{session.startTime.slice(0, 16).replace("T", " ")}</Text>
          </Field>
        ) : null}
        <Field label="modified">
          <Text color={role.body}>{formatRelativeTime(session.mtimeMs)}</Text>
        </Field>
      </Box>
      <Box marginTop={1}>
        <Text color={role.muted}>↵ open full session</Text>
      </Box>
    </Box>
  );
}

/** Detail-pane cache breakdown for a selected project or session. */
export function CachePreview({
  title,
  row,
  hint,
}: {
  title: string;
  row: CacheMetrics | undefined;
  hint: string;
}) {
  if (!row) return <Text color={role.muted}>(no selection)</Text>;
  const verdict = cacheVerdict(row);
  const pct = (c: number) =>
    row.totalCost > 0 ? `${Math.round((c / row.totalCost) * 100)}%` : "—";
  const money = (label: string, cost: number, extra: string) => (
    <Field label={label}>
      <Text color={role.body}>{formatUSD(cost).padStart(9)}</Text>
      <Text color={role.muted}>
        {"  "}
        {pct(cost).padStart(4)} {extra}
      </Text>
    </Field>
  );
  return (
    <Box flexDirection="column">
      <Text bold color={role.heading} wrap="truncate-end">
        {truncateLabel(title, 48)}
      </Text>
      <Box marginTop={1} flexDirection="column">
        <Field label="verdict">
          <Text color={VERDICT_COLOR[verdict]}>● {verdict}</Text>
          <Text color={role.muted}> · {row.ratio.toFixed(1)}× read:write</Text>
        </Field>
        <Field label="waste">
          <Text color={role.cost}>{formatUSD(row.waste)}</Text>
          <Text color={role.muted}>
            {" "}
            est.
            {row.rewrites > 0 &&
              ` · ${formatCount(row.rewrites)} rewrite${row.rewrites === 1 ? "" : "s"} cost ${formatUSD(row.rewriteCost)}`}
          </Text>
        </Field>
        <Box marginTop={1} flexDirection="column">
          {money("cache-write", row.writeCost, `${formatCount(row.writeTokens)} tok`)}
          {money("cache-read", row.readCost, `${formatCount(row.readTokens)} tok`)}
          {money("input", row.inputCost, "")}
          {money("output", row.outputCost, "")}
        </Box>
      </Box>
      <Box marginTop={1}>
        <Text color={role.muted}>{hint}</Text>
      </Box>
    </Box>
  );
}
