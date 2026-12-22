---
"cc-analyzer": minor
---

Safer sharing of reports and of the web app.

- `report --redact` prints a weekly digest you can send to others, in the terminal, as Markdown or as JSON: project, skill, tool, MCP server and file names are replaced (`Project 1`, `skill-1`), while spend, counts, dates and public model names stay. The Dashboard's Weekly digest card has the same choice, Full or Redacted, next to its copy button. The full digest now says that it includes project names and paths.
- Redacted exports (`analyze --redact`, `export --redact` and `--split`, the web and TUI exports) now also hide custom tool names, MCP tool names and private model ids, such as a Bedrock ARN with your AWS account number. They become `tool-1` and `model-1`, in every format. Built-in tools and public model names stay, and the export menu says what is kept. Redacted files you shared before may contain such names.
- Session reports show prompts, file names and commands exactly as written. A `|`, a backslash, a backtick or HTML in a prompt no longer breaks a table in the Markdown or HTML report.
- `serve --read-only` turns off saving settings, Claude runs and bulk export for every request. Use it behind a reverse proxy.
- `serve` now also recognizes requests that come through a proxy which rewrites the host name, and treats them as read-only. A proxy that adds no header of its own cannot be recognized, so use `--read-only` there.
- In read-only mode the web app disables the controls that do not work and says how to get full access, instead of failing after a click.
