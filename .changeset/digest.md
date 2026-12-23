---
"cc-analyzer": minor
---

A weekly digest you can walk through, and what-if answers that agree:

- The weekly digest lists the top projects of both weeks, so a project that fell is no longer missing, and sums the others in one line. The table now adds up to the headline.
- The Dashboard's digest card has **Previous week** and **Next week** buttons, and **Copy as markdown** copies the week shown and says which one it copied.
- See the sessions behind a figure: the digest, the peak spend day, and pinned calendar days and points of the burn and model-mix charts link to the Sessions page for those days, with the same total. The API takes `active-from` and `active-to` on `/api/session-signals`.
- A week that is not over says so, a week that has not started is refused, and a week without sessions names the newest one that has some. A change from nothing reads "none the week before" instead of "new".
- What-if repricing always compares with the current Opus, Sonnet and Haiku, so sessions and the portfolio name the same cheapest model. The model you already run is never offered under another name, for example to Bedrock and Vertex users. A model whose context window is too small for the prompts you sent is left out, with the reason. In `--json`, `whatIf` gains `models`, `excluded` and `unknownWindow`.
- The digest no longer prints "tool calls - (- errors" when a tool is named like `constructor`.
- Parse coverage and small dollar amounts read the same in the CLI, the TUI and the web app.
- The web setup audit no longer calls everything unused while no session is indexed.
