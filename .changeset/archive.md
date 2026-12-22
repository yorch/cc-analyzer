---
"cc-analyzer": minor
---

Archived sessions stay with their project, and a missing archive is never replaced by an empty one:

- When Claude Code deletes old transcripts, their archived copies stay in the same project on the computer they came from, instead of splitting off into a second project with the same path. Totals do not change. The next `cc-analyzer index` moves existing sessions.
- Projects from another computer's archive are named after that computer, for example `Work laptop: .claude`, in the CLI, TUI, and web app. The name appears once that computer has run `cc-analyzer archive run` with this version.
- A path or bare project id now finds archived projects in `sessions`, `export --project`, and the web app. If several projects hold it, all of them are listed to choose from.
- `archive run` and `archive alias set`, `current`, and `remove` now stop with an error when an archive you used before is missing or empty, for example on an unplugged drive. To start a new, empty one there on purpose, use the new `cc-analyzer archive run --new`.
- A stray file such as `.DS_Store` or `lost+found` where an unplugged drive is usually mounted no longer drops the archived sessions from the index. When archived sessions do leave the index, `index` says how many and why.
- `projects --json` adds `rootName` for archived projects of other computers. `claudeDir` of this computer's archived projects is now its live Claude directory.

The index is rebuilt once after the update.
