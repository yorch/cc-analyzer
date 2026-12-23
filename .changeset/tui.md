---
"cc-analyzer": patch
---

Terminal UI:

- `/` now finds sessions by words from a title, project path or alias, in any order, and lists the matches; typing there narrows all of them. An exact id or path still opens directly. The web search matches the same way.
- A Claude run keeps going while you read other tabs (esc on its tab, leaving the session or quitting still cancels it), and the search box warns before opening another session ends it. A failed run no longer says "done", and shows what it cost, as the web app and `analyze --with-claude` do. A long error can be scrolled.
- Every view picks up a reindex made while the TUI is open.
- `NO_COLOR` is honoured, with the selection still visible.
- On a 62x15 terminal the portfolio list shows five projects instead of one, the export tab shows the write key and its result first, also after scrolling, and the Claude tab shows the answer.
- The chart legend says that flagged turns include tool errors.
- The key bar no longer names keys that do nothing in the current view.
