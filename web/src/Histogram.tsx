import type { CSSProperties } from "react";
import { maxOf } from "./extent.ts";
import { count } from "./format.ts";
import { MiniBar } from "./MiniBar.tsx";

export interface HistogramRow {
  label: string;
  count: number;
}

/** Horizontal bar histogram normalized to the fullest bucket. */
export function Histogram({ rows }: { rows: HistogramRow[] }) {
  const max = maxOf(
    rows.map((r) => r.count),
    1,
  );
  // The label column fits the longest label, up to a cap; past it (or on a
  // narrow screen, see .hist-row) a label is cut with an ellipsis, and the
  // title carries the whole name.
  const labelWidth = Math.min(maxOf(rows.map((r) => r.label.length)), 26);
  return (
    <div className="hist" style={{ "--hist-label": `${labelWidth}ch` } as CSSProperties}>
      {rows.map((r) => (
        <div className="hist-row" key={r.label}>
          <span className="hist-label" title={r.label}>
            {r.label}
          </span>
          <MiniBar value={r.count} max={max} />
          <span className="hist-count">{count(r.count)}</span>
        </div>
      ))}
    </div>
  );
}
