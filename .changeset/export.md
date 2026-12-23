---
"cc-analyzer": minor
---

Exports say what they hold, never overwrite a file silently, and look right in print, on a phone and in Excel.

- The Export menu, the TUI and the CLI now state what a full, redacted or combined export contains before or right after you make it. Redaction is unchanged, except that the ids of other sessions named by a health finding are now hidden too; the note now also names what it keeps: exact times, cost ranks and Claude Code versions.
- File names say what is inside. A redacted session report is `cc-analyzer-<id>-redacted.<ext>`; a full one keeps its old name. Bundles are named like `cc-analyzer-export-portfolio-redacted-2026-12-23`, with session, project or portfolio and full, redacted or both, and web downloads use the same names. If a script relies on the default folder name, pass `--out`.
- `analyze --out` refuses to replace an existing file. A script that rewrites the same report must add the new `--force`, which only replaces an earlier report.
- The HTML report prints on far fewer pages (tables with one row per API call are collapsed), repeats table headers, fits a phone without sideways scrolling, and shows one cache hit rate, the same as the charts.
- CSV files start with a UTF-8 byte order mark so Excel shows accents and emoji. Python readers should use `encoding="utf-8-sig"`. Dollars have at most six decimals, and new columns at the end give a turn number from 1, its start time and project (`turns.csv`) and the model names as text (`sessions.csv`).
- Read-only servers say in the same words everywhere that transcripts and single-session reports stay readable.
