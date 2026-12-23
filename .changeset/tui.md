---
"cc-analyzer": patch
---

Terminal UI:

- `/` now finds sessions by words from a title, project path or alias and lists the matches; an exact id or path still opens directly.
- A Claude run keeps going while you read other tabs (esc on its tab, leaving the session or quitting still cancels it), and a failed run no longer says "done".
- The header, lists and previews pick up a reindex made while the TUI is open.
- `NO_COLOR` is honoured, with the selection still visible.
- On a 62x15 terminal the portfolio list shows five projects instead of one, the export tab shows the write key and its result first, and the Claude tab shows the answer.
- The chart legend says that flagged turns include tool errors.
