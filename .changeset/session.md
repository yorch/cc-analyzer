---
"cc-analyzer": minor
---

The session page explains itself better:

- It shows corrections, interruptions, the longest run of failing tests and redundant file reads when a session has any, on the Summary tab and on each turn, and the cache waste and first-call tokens the Sessions page ranks by.
- It says when lines of the session could not be read, and why the lists count a different cost for it (for example a copy whose API calls count once).
- Each API call tells tokens read from the cache from tokens written to it, and a new list names the calls that added the most to the context.
- The projection of the remaining context counts down to the level where the session was compacted automatically before, not to a full window it never reaches.

Each note on the Summary tab stands once, beside the rows it explains. A turn names a failing test run once, not also as a tool error.

Failing tests that were run again without an edit are no longer called an edit-test loop, and are no longer reported a second time as retries. The cache figure at the top of a session in the terminal UI is now the cache hit rate the charts show. Tools, skills and models with names like `constructor` are counted correctly, and characters that reverse text can no longer disguise a title in the terminal or the browser.
