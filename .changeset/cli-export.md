---
"cc-analyzer": minor
---

Safer exports and a stricter, more useful command line.

- `export` no longer mixes with older files: a non-empty output folder or an existing `.zip` is refused, and the new `--force` replaces an earlier export. It only removes files that export wrote: if anything else is in the way, or an exported file was edited, it names the files and changes nothing. The manifest now lists every exported file with its hash. Default names get a number when taken. A missing `zip` command is now an error, and exported files are readable only by you.
- A redacted export no longer leaks MCP server names through the transcript, and `redact=true` in the web API redacts (unknown values are refused).
- Sessions that share an id each keep their own file in an export (`<id>`, `<id>-2`, …), and `analyze` and `export` accept the `<id>~<tag>` references the web app shows for them.
- Exports say when a transcript was cut, and `project.json` includes the project's own totals.
- `projects` shows real paths and the id to use; `sessions` accepts that id or a path and shows title and cost. Both support `--json`.
- Unknown flags and extra arguments exit 2 on every command. `analyze` on a file that is not a session is an error instead of a $0 report.
- Text from a session can no longer send control sequences to your terminal, `--json` output included, and tables with wide characters line up.
- Parse coverage no longer rounds up to 100%.
