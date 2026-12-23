---
title: "Export & share Claude Code session reports"
description: "Export Claude Code session and portfolio reports from cc-analyzer safely as Markdown, HTML, JSON, CSV, or ZIP, with redaction for sharing."
---

# Export and share

cc-analyzer can export one session or a portfolio. Treat the default output as
private: it may include prompts, file paths, and transcript content when you
opt into transcripts.

## One session

```sh
cc-analyzer analyze <session-id> --md --out ./session.md
cc-analyzer analyze <session-id> --html --redact --out ./share.html
cc-analyzer analyze <session-id> --json --redact --out ./session.json
```

Use `--include-transcript` only when the transcript is needed. Every included
transcript is capped at 600 items, and the report says how many were left out.

If `--out` names a folder, the file is called `cc-analyzer-<id>.html`, or
`cc-analyzer-<id>-redacted.html` with `--redact`: a name without `-redacted` is a
full report. A file that already exists is not replaced. Pass `--force` to replace
an earlier report; any other file is refused even then.

The HTML report is one file without scripts. It prints on A4 and fits a phone. The
tables with one row per API call start collapsed; open one before printing to
include it.

## What redaction hides and keeps

| | Redacted | Full |
| --- | --- | --- |
| Prompts, titles, project and file paths, branches, commands | hidden | shown |
| Transcript text (only with `--include-transcript`) | hidden | shown |
| Names of skills, custom tools, MCP servers, custom subagents, private models | numbered | shown |
| Costs, tokens, counts, session ids, Claude Code versions | kept | shown |
| Dates and exact times, so also your working hours | kept | shown |
| Cost rank (`p66 of 92 sessions`), so also how many sessions you have | kept | shown |
| Names of public models and Claude Code's built-in tools and subagents | kept | shown |

A numbered name looks like `tool-1`, `mcp-server-1` or `skill-1`. A model id counts
as private when it is neither a published Claude id nor in the public price list (a
Bedrock inference profile's ARN holds your account number). In a bundle, `model-1`
is the same model in every file; the other numbers hold within one file.

## Portfolio or project export

```sh
cc-analyzer export --format all --out ./export
cc-analyzer export --project ~/code/my-app --format json,csv --out ./project
cc-analyzer export --session <session-id> --format md --redact --out ./share
cc-analyzer export --format all --split --out ./export
```

`--split` creates private and shareable trees. Send only the `shareable/` folder:
the whole export, and a ZIP of it, holds the full version too. Add `--zip` when you
need an archive; ZIP export requires the system `zip` command.

Without `--out`, the name says what is inside, for example
`cc-analyzer-export-portfolio-redacted-2026-12-23` or
`cc-analyzer-export-project-my-app-full-2026-12-23`. A redacted export never has the
project's name in its own. Downloads from the web app are named the same way.

An export never mixes with older files. If the `--out` folder is not empty, or
the `.zip` already exists, the command stops. Pass `--force` to replace an earlier
export: cc-analyzer removes the files that export wrote and nothing else. If it
finds other files where an export goes (your own page in `html/`, or an exported
file you edited), it names them and stops without changing anything. Choose
another `--out`, or move those files first. Exported files are readable only by you.

The local web dashboard exposes the same export builders through the **Export**
button in the header of the dashboard, each project and each session. It defaults
to full content (prompts and paths included), so choose **Redacted (for
sharing)** before sending a file to someone; the panel says what each choice
contains. Its ZIP endpoint is `GET /api/export`; a session report is
`GET /api/sessions/:id/report?format=md|html|json`.

On a [read-only server](/guide/privacy#web-exposure) ZIP export is off, but anyone
who reaches it can still download single-session reports, full ones included.

### CSV files

`csv/sessions.csv`, `csv/turns.csv` and `csv/models.csv` are UTF-8 with a byte order
mark, so Excel shows accents and emoji correctly. In Python, open them with
`encoding="utf-8-sig"`. Dollars have at most six decimals. In `turns.csv`,
`turn_index` counts from 0 and `turn` from 1, like the reports. In `sessions.csv`,
the `models` and `tools` columns hold JSON; `model_names` is the readable list, and
`models.csv` has one row per session and model.

## Share the weekly digest

```sh
cc-analyzer report --md --redact
```

The plain digest includes project names and paths, skill names, and file and
server names. `--redact` replaces them (`Project 1`, `skill-1`) and keeps spend,
counts, dates and public model names; it works for the terminal report, `--md` and
`--json`. In the web app, choose **Full** or **Redacted** beside **Copy as
markdown** in the Weekly digest card; it copies the week shown, and the buttons
above it step to another. The numbering holds within one
document only: `Project 1` can be another project next week.

`stats`, `insights` and `audit` have no redacted form, and neither do their `--json`
outputs: they name projects, paths, skills and session titles. To share portfolio numbers, use
`cc-analyzer export --redact` or the redacted digest.

## Before sharing

- Prefer `--redact` or the shareable tree.
- Inspect the generated files before uploading them.
- Do not include a transcript unless the recipient needs it.
- Remember that optional Analyze-with-Claude processing is different from
  local parsing; see [Privacy and security](/guide/privacy).

More examples are in [Recipes & Use Cases](/docs/10-recipes).
