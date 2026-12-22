---
"cc-analyzer": patch
---

More accurate session analysis. The index rebuilds itself once after this update.

- Only prompts you send count as turns. `/exit` and other local commands, their output, and background-task notifications no longer add turns, so cost per turn, correction share, and turn depth are higher and `doctor` no longer reports an unanswered prompt after `/exit`. The transcript still shows them, labeled.
- `doctor`, `index --check`, and `insights` no longer report format drift because of Claude Code's own bookkeeping records; only records that could hold missing data count.
- Shell command stats ignore heredoc bodies, comments, shell keywords, and variable assignments, so script lines (and values such as `API_TOKEN=…`) no longer show up as commands.
- Test runs behind `npx`, `uv run`, `python -m`, `timeout`, and similar wrappers are detected.
- API-error stubs no longer distort the context chart, context growth, context warnings, or the context-tax baseline, and a continued session reports its real first call as the baseline.
- `audit` treats a skill you run as `/name` as used.
- Notebook edits count as files touched, a `/rename` title is shown, sessions with a thousand subagents are read completely, and files with very long paths are named in the repeated-reads warning.
- One corrupt timestamp or malformed message block no longer breaks a session or every portfolio command.
