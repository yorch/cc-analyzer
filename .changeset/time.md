---
"cc-analyzer": minor
---

Spend now counts on the day it was spent, and cache waste counts the rewrites you actually paid for.

- **Spend by day.** Burn charts, the calendar, peak day, spend by month, model mix, subagent share, project trends and the weekly report date every dollar and token by its API call. A session that ran past midnight is split between the days instead of landing whole on the day it started, so days add up to weeks and to the total. Session counts mean sessions active in the period, and the average under the sessions chart is the average of its bars. Active time, turns, tools, corrections and skills still go by the day a session started, and the report, Dashboard and Trends say so.
- **Cache waste.** Waste used to be judged from a whole session's reads and writes, so a session that kept rewriting its cache could show $0.00 and "efficient". It now adds up each rewrite of an already cached prompt, subagents included, plus writes nothing read back. Compactions, the first call on another model and new content, also after a rewind, do not count. Insights, the weekly report, the TUI and the session page use the same figures, and the efficient / ok / leaky verdict takes them into account.
- **New session finding.** A session that rewrites its cache over and over without an idle gap is named, with the turn, the number of calls and the dollars.
- **Model switches are named.** Going back to a model whose cache expired while you worked on another one is now its own session finding, instead of being reported as an idle gap.
- **One corrupt session file no longer matters to the rest.** Impossible token counts count as 0, and a session the index cannot store is named and skipped instead of failing the whole run.

The index is rebuilt once after the update.
