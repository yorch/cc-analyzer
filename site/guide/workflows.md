---
title: "Claude Code session analysis workflows"
description: "Task-oriented cc-analyzer workflows: analyze one Claude Code session, explore your portfolio, use the local web dashboard, and manage data directories."
---

# Workflows

These are the common ways to work with cc-analyzer once it is installed:
inspecting a single Claude Code session, reviewing spend across every project,
browsing in the local web dashboard, and pointing it at the right data
directory. Each section is self-contained, so jump to the task you have.

## Understand one session

Use `cc-analyzer analyze <id|path>` for a complete session report. Add
`--json` for automation, `--md` or `--html` for a shareable artifact, and
`--redact` before sharing outside your machine. `doctor <id|path>` is the
read-only structural health check when you are investigating missing parents,
tool results, interruptions, or parse coverage.

See [Export and share](/guide/export-share) for transcript and redaction
choices, and [Recipes](/docs/10-recipes) for post-mortem examples.

## Explore the portfolio

```sh
cc-analyzer index
cc-analyzer stats
cc-analyzer insights
cc-analyzer report
```

Portfolio commands read the SQLite index. If the index is empty or stale, run
`cc-analyzer index` first. `report` summarizes the last complete ISO week by
default; pass `--week YYYY-MM-DD` for another week. In the web app, the digest's
week, a pinned calendar day or a pinned chart point links to the sessions behind it. `insights` lists the sessions
behind each finding with a command to open each one; the web app's Sessions page
shows the full ranking.

## Use the local web app

```sh
cc-analyzer serve --open
```

The server binds to loopback by default and serves the dashboard from the
binary. Use `cc-analyzer serve --refresh` when you want to refresh the index
before opening it. The dashboard covers projects, trends, tools, insights,
session charts, transcript views, and export actions.

Only expose a non-loopback host when you understand the trust boundary:
there is no authentication, and the server serves transcripts. Writes
(preferences, ZIP export, Claude handoff) are refused with `403` off loopback.
Behind a reverse proxy, add `--read-only`; see
[Privacy and security](/guide/privacy#behind-a-reverse-proxy).

## Keep data directories straight

The default is `~/.claude`. For a one-off direct-file inspection, use
`--claude-dir=<path>` with `projects`, `sessions`, `analyze`, or `doctor`.
For indexed reports over multiple roots, configure them with
`cc-analyzer claude-dir set|add` and reindex. See the [installation and data
directory guide](/install#claude-data-directories).

## What should I read next?

- [Archive sessions across computers](/guide/archive)
- [Export and share](/guide/export-share)
- [Troubleshooting](/guide/troubleshooting)
- [Privacy and security](/guide/privacy)
- [Implementation reference](/docs/)
