---
title: "Troubleshooting Claude Code session analysis"
description: "Fix empty portfolios, stale indexes, missing sessions, TUI startup issues, cost gaps against /cost, and export or Claude-handoff failures."
---

# Troubleshooting

Most problems come down to a stale index, the wrong Claude data directory, or a
missing optional dependency. Find the symptom below; each fix is a short
command. Everything here is read-only against your Claude data.

## The portfolio is empty or stale

Run:

```sh
cc-analyzer claude-dir
cc-analyzer index --check
cc-analyzer index
```

The first command shows every configured Claude root and its source, and marks
any without a `projects/` directory. The index only includes the configured
roots, so reindex after changing them.

## "Cannot use prefs.json" or "Refusing to index"

The settings file `~/.config/cc-analyzer/prefs.json` is damaged, so the
configured Claude directories and archive are unknown. Fix the JSON, or start
over with `cc-analyzer claude-dir reset`, which keeps the old file as
`prefs.json.corrupt`, and then configure your directories and archive again.

## "The session index is damaged"

Run `cc-analyzer index --rebuild`. It moves the damaged file to
`index.db.corrupt` and builds a new one from your session files.

## "Another cc-analyzer process is indexing"

Only one process indexes or archives at a time, and the second waits for the
first. Reports, the TUI, and the web app never wait. There is no lock to clean
up after a crash: the operating system releases it.

## A session cannot be found

`analyze` and `doctor` accept either a session id or a `.jsonl` path. Confirm
the file exists under the configured Claude directory. For another directory,
use `--claude-dir=<path>` on those direct-file commands.

## The TUI does not start

The TUI needs an interactive terminal. In scripts, CI,
or terminals without a TTY, use `cc-analyzer stats`, `insights`, or `report`
(each takes `--json`).

## A report is missing newer sessions

Index-backed views read the cache. Run `cc-analyzer index`, on the computer that
runs `serve` if you use the web app. An open page updates by itself within half a
minute, or as soon as you return to it. `cc-analyzer serve --refresh` indexes
before it starts.

## Analyze-with-Claude is unavailable

The optional handoff needs a local `claude` executable on `PATH` (or Claude
Code's local installation). Without it, ordinary parsing and analysis still
work.

## A session's cost is lower than my statusline or `/cost`

Expected, and not a bug. Claude Code's `total_cost_usd` also covers model calls
it never writes into the transcript: session titling, away recaps, compaction,
auto mode, subagent naming, tool-result summaries, hook prompts, and retried
stream attempts. cc-analyzer can only price what the transcript records, so a
session's cost is a floor for what the conversation itself cost.

On long, hook-heavy, auto-mode sessions the gap has measured 7-9%. It is
smaller on short sessions, and it scales with prompt, tool and hook count
rather than with token volume, so no fixed correction factor would be right.
Nothing on disk records the difference, so no setting or reindex recovers it.

If the gap looks far larger than that, it is worth checking. The
[Cost & Pricing reference](/docs/2-2-cost-and-pricing) lists the checks that
rule out a pricing or token-counting cause, including how to read Claude Code's
own rate table out of its binary.

## Export or parsing problems

Use `doctor <id|path> --json` and inspect parse coverage in the report. ZIP
exports additionally require the system `zip` command. Exported artifacts can
be large when transcripts are included, so try without `--include-transcript`
first.

For implementation details, see the [CLI reference](/docs/3-cli), [Web/API
reference](/docs/5-web-server-and-api), and [Core analysis reference](/docs/2-core-analysis-engine).
