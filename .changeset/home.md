---
"cc-analyzer": minor
---

The web app stays current and reads correctly for both ways of paying:

- An open page notices when the index was refreshed or the cost basis was changed on the command line, and updates every view by itself. The "new sessions" banner says what to run and where, and can be hidden.
- With `cost-basis subscription`, headings and labels in the web app, the TUI and `stats` say "usage" instead of "spend". The numbers are the same.
- Browser tabs are named after the session, project or tab they show.
- With very little data, cache efficiency reads "unrated" (under $0.50 of cache writes) instead of "leaky" or "efficient", a chart with one point shows it clearly, and an empty index explains what to do next.
- The Dashboard's first screen uses plainer words, and the estimated share appears only when something was estimated.
- When the server has stopped, pages say so instead of showing "Failed to fetch". Pages opened from another computer no longer call it "this machine".
