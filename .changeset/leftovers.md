---
"cc-analyzer": patch
---

`analyze --with-claude | head` stops the Claude run when `head` is done, instead of paying for the rest and printing a stack trace. Quitting the terminal UI while Claude ignores the request to stop now says what it waits for, and ctrl-c ends the wait. A redacted report no longer lists hidden session ids as "[redacted], [redacted]".
