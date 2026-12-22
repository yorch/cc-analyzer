---
"cc-analyzer": patch
---

Setup audit and portfolio findings are more accurate:

- A plugin's MCP servers now count as used when Claude calls them, so plugins are no longer wrongly reported as unused.
- Plugins you disabled are no longer reported as unused.
- Subagents are matched by the `name:` in their front matter, including those in subfolders of `agents/`.
- The heavy-context finding is no longer hidden when many one-off projects exist.
- Cache advice names the cache lifetime your sessions actually use.
- Claude Code versions last seen on the same day are listed newest first.

The web app now says "just now" for activity under a minute old.
