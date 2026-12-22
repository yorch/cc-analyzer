---
"cc-analyzer": minor
---

Every insight now leads to its evidence, and long transcripts open instantly.

- Each portfolio finding lists the sessions behind it, worst first, with the value the rule looked at. The CLI prints a `cc-analyzer analyze` command for each, the TUI opens them (`→` on Insights), and the web links to a new **Sessions** page that ranks sessions by retries, failing test streaks, redundant reads, corrections, compactions, cache waste, first-call tokens, cost and more. Tools, Trends and project pages link there too. `insights --json` gains `evidenceTargets`.
- With `cost-basis subscription`, findings no longer promise saved money. The same numbers read as usage and API-equivalent value.
- "Read in transcript" opens at the turn right away, however long the session, and shows the whole turn. "Show earlier" and "Show more" load what is around it.
- Pasting a transcript path in the web app opens exactly that file. When a bare id matches several copies, the web lists them, and `analyze` and `doctor` name the others.
- The Tools page, the project pages and the ranked session list now agree on compactions: a copied session file no longer counts them again.
