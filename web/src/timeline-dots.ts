/** One API call placed on a timeline lane. */
export interface LaneCall {
  /** Drawing position, in viewBox units. */
  x: number;
  cost: number;
  model?: string;
  stopReason?: string;
  sidechain: boolean;
  error: boolean;
}

/** One drawn dot: a call, or several that would have printed over each other. */
export interface LaneDot extends LaneCall {
  calls: number;
}

/**
 * Merge the calls of a lane that fall within `gap` units of each other and look
 * the same (subagent / tool error), so a lane never draws more dots than the
 * eye can separate: a single autonomous turn can hold thousands of calls.
 * Calls that look different stay apart, or an error could vanish into a merge.
 * Assumes ascending `x`.
 */
export function mergeLaneDots(calls: LaneCall[], gap: number): LaneDot[] {
  const out: LaneDot[] = [];
  const last = new Map<string, LaneDot>();
  for (const call of calls) {
    const look = `${call.sidechain}|${call.error}`;
    const dot = last.get(look);
    if (dot && call.x - dot.x < gap) {
      dot.calls += 1;
      dot.cost += call.cost;
      continue;
    }
    const next = { ...call, calls: 1 };
    last.set(look, next);
    out.push(next);
  }
  return out;
}
