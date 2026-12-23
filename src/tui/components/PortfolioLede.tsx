import { Box } from "ink";
import {
  formatCount,
  formatDuration,
  formatTokens,
  formatUSD,
  pctEstimated,
} from "../../cli/format.ts";
import type { CostBasis } from "../../core/cost-framing.ts";
import { costFramingNote, costWords, unpricedNote } from "../../core/cost-framing.ts";
import type {
  CostDistribution,
  DurationSummary,
  MonthRow,
  PortfolioSummary,
  StreakSummary,
} from "../../core/stats.ts";
import { fillMonthGaps, INDEXED_COST_CAVEAT } from "../../core/stats-types.ts";
import { sparkline } from "../charts.ts";
import { wrapText } from "../text.ts";
import { palette, role } from "../theme.ts";
import { Text } from "./Text.tsx";
import { Lines } from "./ui.tsx";

// theme.ts's old sparkline emitted one char per month with no downsampling —
// fine for a normal portfolio, but months only grow, so it would eventually
// wrap the lede line. Bound it like every other sparkline caller.
const LEDE_SPARK_WIDTH = 24;

interface LedeProps {
  summary: PortfolioSummary;
  months: MonthRow[];
  duration: DurationSummary;
  distribution: CostDistribution;
  streaks: StreakSummary;
  /** Display-only cost framing preference (`getCostBasis()`), computed at the
   *  App boundary — TUI presentation components never touch the state dir. */
  costBasis: CostBasis;
}

/** The lines below the two headline rows, broken to `width`: the vitals, then
 *  the notes the total must not appear without. */
function ledeLines(
  { summary, duration, distribution, streaks, costBasis }: LedeProps,
  width: number,
) {
  const mandatory = [
    unpricedNote(summary.unpriced),
    costFramingNote(costBasis),
    INDEXED_COST_CAVEAT,
  ];
  return {
    vitals: wrapText(
      `${formatDuration(duration.totalMs)} with claude (${(duration.activeShare * 100).toFixed(0)}% ` +
        `active) · median ${formatUSD(distribution.p50)} / p90 ${formatUSD(distribution.p90)} per ` +
        `session${
          distribution.topDecileShare !== null
            ? ` · top 10% = ${(distribution.topDecileShare * 100).toFixed(0)}% of ${costWords(costBasis).spend}`
            : ""
        } · streak ${streaks.currentStreak}d (best ${streaks.longestStreak}d)`,
      width,
    ),
    notes: mandatory.flatMap((note) => (note ? wrapText(note, width) : [])),
  };
}

/** How much of the lede there is room for. `compact` keeps the total and the
 *  mandatory notes. `count` is one line with no money in it, because the total
 *  must not appear without those notes. */
export type LedeDensity = "full" | "compact" | "count";

/** Rows the lede takes, so the App can budget the list under it exactly. */
export function ledeRows(props: LedeProps, width: number, density: LedeDensity): number {
  if (density === "count") return 1;
  const { vitals, notes } = ledeLines(props, width);
  return 1 + (density === "compact" ? 0 : 1 + vitals.length) + notes.length;
}

/** The full-width portfolio band under the title bar: big total + a months
 * spend sparkline, plus the time/percentile/streak vitals. Rendered in the
 * shell's `lede` slot on the portfolio view. */
export function PortfolioLede({
  width,
  density,
  ...props
}: LedeProps & { width: number; density: LedeDensity }) {
  const { summary } = props;
  if (density === "count")
    return (
      <Text color={role.muted} wrap="truncate-end">
        {formatCount(summary.sessions)} sessions / {summary.projects} projects · totals need a
        taller terminal
      </Text>
    );
  const compact = density === "compact";
  const months = fillMonthGaps(props.months);
  const { vitals, notes } = ledeLines(props, width);
  const io = summary.inputTokens + summary.outputTokens;
  const cache = summary.cacheWriteTokens + summary.cacheReadTokens;
  const range =
    summary.firstDay && summary.lastDay ? `${summary.firstDay} → ${summary.lastDay}` : "—";
  // Nothing to say when every call was priced exactly.
  const est =
    summary.estimatedShare > 0 ? ` · ${pctEstimated(summary.estimatedShare)} estimated` : "";
  // ascending by month → L=old, R=new
  const spark = sparkline(
    months.map((m) => m.cost),
    LEDE_SPARK_WIDTH,
  );

  return (
    <Box flexDirection="column">
      <Text bold color={role.heading} wrap="truncate-end">
        {formatUSD(summary.cost)} total{" "}
        <Text color={role.muted}>· {formatTokens(io, cache)} · </Text>
        {formatCount(summary.sessions)} sessions / {summary.projects} projects
      </Text>
      {!compact && (
        <Text color={role.muted} wrap="truncate-end">
          {range}
          {est}
          {spark ? (
            <Text>
              {" · "}
              <Text color={palette.amberDim}>{spark}</Text> {months.length}mo
            </Text>
          ) : null}
        </Text>
      )}
      {!compact && <Lines lines={vitals} />}
      <Lines lines={notes} />
    </Box>
  );
}
