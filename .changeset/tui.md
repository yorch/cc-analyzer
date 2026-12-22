---
"cc-analyzer": patch
---

Terminal UI fixes:

- Closing a session no longer leaves a blank screen, and the session keys (`esc`, `t`, `o`, the export toggles) act on what is on screen instead of on the state from when the session opened.
- Going back from a session, a project, the help or the search box keeps the cursor, sort, filter and scroll position.
- At 80x24 and smaller nothing is overprinted or cut off without a way to reach it: summary, charts, Claude output, reliability and trend models scroll, long expanded steps and transcript items can be read to the end, and an open session shows its turns and its steps one pane at a time below 90 columns.
- Project names use the full width on narrow terminals, long paths keep their last part, and wide characters (CJK, emoji) or older dates no longer break rows onto a second line.
- Text from a session can no longer send control sequences to your terminal.
- A session with unreadable lines says so, sessions without turns explain why, and an empty index names the directories that were scanned and can be closed with `q`.
- The help lists every panel and key correctly, and `?` can be typed in the search box.
