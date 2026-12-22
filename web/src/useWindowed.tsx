import { type ReactNode, useState } from "react";
import { count } from "./format.ts";
import { scrollHistory } from "./router.ts";

/** Reveal a long list in `step`-sized chunks; returns the current slice length
 *  and a "Show more" control (or null when everything fits). `atLeast` lets a
 *  caller demand a minimum window — how a deep link to turn #480 reveals it
 *  without the reader clicking "Show more" five times. `name` identifies the list
 *  on its page: the rows opened are kept in the history entry, so Back finds the
 *  list as long as it was. */
export function useWindowed(
  name: string,
  total: number,
  step: number,
  atLeast = 0,
): { limit: number; more: ReactNode } {
  const [visible, setVisible] = useState(() => Math.max(step, scrollHistory.shown(name)));
  const limit = Math.min(Math.max(visible, atLeast), total);
  const more =
    total > limit ? (
      <div className="loadmore">
        <button
          type="button"
          onClick={() => {
            const next = Math.max(visible, atLeast) + step;
            setVisible(next);
            scrollHistory.setShown(name, next);
          }}
        >
          Show more
        </button>
        <span className="muted">{count(total - limit)} remaining</span>
      </div>
    ) : null;
  return { limit, more };
}
