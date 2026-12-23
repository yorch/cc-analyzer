---
"cc-analyzer": patch
---

- Closing the terminal, or ending cc-analyzer from outside, now also stops an analysis that Claude Code is running for it. Before, it went on and cost tokens unseen.
- With `cost-basis subscription`, `analyze` and the session summary in the TUI say once that dollar figures are API-equivalent value, not a bill.
- An open session page no longer loads the whole session again when only the index was refreshed.
- New prices reach an open page without restarting `serve` or reloading, and a page that could not reach the server recovers when it is back.
- A session or project that leaves the index while its page is open stays readable, with a notice that it is gone.
