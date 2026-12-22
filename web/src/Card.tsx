import type { ReactNode } from "react";

/** A stat card: big value, small label, optional context line. The context
 *  line takes nodes so a card can colour a delta without a second component.
 *  `text` marks a value that is a name rather than a number: smaller, and free
 *  to wrap anywhere instead of being clipped. */
export function Card({
  label,
  value,
  sub,
  text = false,
}: {
  label: string;
  value: string;
  sub?: ReactNode;
  text?: boolean;
}) {
  return (
    <div className="card">
      <div className="label">{label}</div>
      <div className={text ? "value value-text" : "value"}>{value}</div>
      {sub && <div className="sub">{sub}</div>}
    </div>
  );
}
