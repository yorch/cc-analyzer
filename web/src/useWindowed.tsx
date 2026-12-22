import { type ReactNode, useState } from "react";
import { count } from "./format.ts";

/** Reveal a long list in `step`-sized chunks; returns the current slice length
 *  and a "Show more" control (or null when everything fits). `atLeast` lets a
 *  caller demand a minimum window — how a deep link to turn #480 reveals it
 *  without the reader clicking "Show more" five times. */
export function useWindowed(
  total: number,
  step: number,
  atLeast = 0,
): { limit: number; more: ReactNode } {
  const [visible, setVisible] = useState(step);
  const limit = Math.min(Math.max(visible, atLeast), total);
  const more =
    total > limit ? (
      <div className="loadmore">
        <button type="button" onClick={() => setVisible((v) => Math.max(v, atLeast) + step)}>
          Show more
        </button>
        <span className="muted">{count(total - limit)} remaining</span>
      </div>
    ) : null;
  return { limit, more };
}
