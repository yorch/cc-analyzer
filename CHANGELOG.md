# cc-analyzer

## 0.29.0

### Minor Changes

- [#156](https://github.com/yorch/cc-analyzer/pull/156) [`8d9e38c`](https://github.com/yorch/cc-analyzer/commit/8d9e38c3a94ddfe7f32030de51ca15cfdc540a19) Thanks [@yorch](https://github.com/yorch)! - Archived sessions stay with their project, and a missing archive is never replaced by an empty one:
  
  - When Claude Code deletes old transcripts, their archived copies stay in the same project on the computer they came from, instead of splitting off into a second project with the same path. Totals do not change. The next `cc-analyzer index` moves existing sessions.
  - Projects from another computer's archive are named after that computer, for example `Work laptop: .claude`, in the CLI, TUI, and web app. The name appears once that computer has run `cc-analyzer archive run` with this version.
  - A path or bare project id now finds archived projects in `sessions`, `export --project`, and the web app. If several projects hold it, all of them are listed to choose from.
  - `archive run` and `archive alias set`, `current`, and `remove` now stop with an error when an archive you used before is missing or empty, for example on an unplugged drive. To start a new, empty one there on purpose, use the new `cc-analyzer archive run --new`.
  - A stray file such as `.DS_Store` or `lost+found` where an unplugged drive is usually mounted no longer drops the archived sessions from the index. When archived sessions do leave the index, `index` says how many and why.
  - `projects --json` adds `rootName` for archived projects of other computers. `claudeDir` of this computer's archived projects is now its live Claude directory.
  
  The index is rebuilt once after the update.

- [#156](https://github.com/yorch/cc-analyzer/pull/156) [`8d9e38c`](https://github.com/yorch/cc-analyzer/commit/8d9e38c3a94ddfe7f32030de51ca15cfdc540a19) Thanks [@yorch](https://github.com/yorch)! - Every insight now leads to its evidence, and long transcripts open instantly.
  
  - Each portfolio finding lists the sessions behind it, worst first, with the value the rule looked at. The CLI prints a `cc-analyzer analyze` command for each, the TUI opens them (`→` on Insights), and the web links to a new **Sessions** page that ranks sessions by retries, failing test streaks, redundant reads, corrections, compactions, cache waste, first-call tokens, cost and more. Tools, Trends and project pages link there too. `insights --json` gains `evidenceTargets`.
  - With `cost-basis subscription`, findings no longer promise saved money. The same numbers read as usage and API-equivalent value.
  - "Read in transcript" opens at the turn right away, however long the session, and shows the whole turn. "Show earlier" and "Show more" load what is around it.
  - Pasting a transcript path in the web app opens exactly that file. When a bare id matches several copies, the web lists them, and `analyze` and `doctor` name the others.
  - The Tools page, the project pages and the ranked session list now agree on compactions: a copied session file no longer counts them again.

- [#156](https://github.com/yorch/cc-analyzer/pull/156) [`8d9e38c`](https://github.com/yorch/cc-analyzer/commit/8d9e38c3a94ddfe7f32030de51ca15cfdc540a19) Thanks [@yorch](https://github.com/yorch)! - Safer sharing of reports and of the web app.
  
  - `report --redact` prints a weekly digest you can send to others, in the terminal, as Markdown or as JSON: project, skill, tool, MCP server and file names are replaced (`Project 1`, `skill-1`), while spend, counts, dates and public model names stay. The Dashboard's Weekly digest card has the same choice, Full or Redacted, next to its copy button. The full digest now says that it includes project names and paths.
  - Redacted exports (`analyze --redact`, `export --redact` and `--split`, the web and TUI exports) now also hide custom tool names, MCP tool names and private model ids, such as a Bedrock ARN with your AWS account number. They become `tool-1` and `model-1`, in every format. Built-in tools and public model names stay, and the export menu says what is kept. Redacted files you shared before may contain such names.
  - Session reports show prompts, file names and commands exactly as written. A `|`, a backslash, a backtick or HTML in a prompt no longer breaks a table in the Markdown or HTML report.
  - `serve --read-only` turns off saving settings, Claude runs and bulk export for every request. Use it behind a reverse proxy.
  - `serve` now also recognizes requests that come through a proxy which rewrites the host name, and treats them as read-only. A proxy that adds no header of its own cannot be recognized, so use `--read-only` there.
  - In read-only mode the web app disables the controls that do not work and says how to get full access, instead of failing after a click.

- [#156](https://github.com/yorch/cc-analyzer/pull/156) [`8d9e38c`](https://github.com/yorch/cc-analyzer/commit/8d9e38c3a94ddfe7f32030de51ca15cfdc540a19) Thanks [@yorch](https://github.com/yorch)! - Spend now counts on the day it was spent, and cache waste counts the rewrites you actually paid for.
  
  - **Spend by day.** Burn charts, the calendar, peak day, spend by month, model mix, subagent share, project trends and the weekly report date every dollar and token by its API call. A session that ran past midnight is split between the days instead of landing whole on the day it started, so days add up to weeks and to the total. Session counts mean sessions active in the period, and the average under the sessions chart is the average of its bars. Active time, turns, tools, corrections and skills still go by the day a session started, and the report, Dashboard and Trends say so.
  - **Cache waste.** Waste used to be judged from a whole session's reads and writes, so a session that kept rewriting its cache could show $0.00 and "efficient". It now adds up each rewrite of an already cached prompt, subagents included, plus writes nothing read back. Compactions, the first call on another model and new content, also after a rewind, do not count. Insights, the weekly report, the TUI and the session page use the same figures, and the efficient / ok / leaky verdict takes them into account.
  - **New session finding.** A session that rewrites its cache over and over without an idle gap is named, with the turn, the number of calls and the dollars.
  - **Model switches are named.** Going back to a model whose cache expired while you worked on another one is now its own session finding, instead of being reported as an idle gap.
  - **One corrupt session file no longer matters to the rest.** Impossible token counts count as 0, and a session the index cannot store is named and skipped instead of failing the whole run.
  
  The index is rebuilt once after the update.

### Patch Changes

- [#156](https://github.com/yorch/cc-analyzer/pull/156) [`8d9e38c`](https://github.com/yorch/cc-analyzer/commit/8d9e38c3a94ddfe7f32030de51ca15cfdc540a19) Thanks [@yorch](https://github.com/yorch)! - Web accessibility fixes: keyboard focus is no longer hidden under the sticky section tabs or table column (including at 200% and 400% zoom); Windows contrast themes keep selected options, tabs, heat cells, legend swatches and bars visible; and tapping a chart on a phone now always shows and pins the tapped point. A second click or tap elsewhere moves the pin instead of releasing it, the context and cache charts can be pinned too, and tapping a scatter dot shows its values with an "open session" link instead of leaving the page.

## 0.28.0

### Minor Changes

- [#150](https://github.com/yorch/cc-analyzer/pull/150) [`aeec0d1`](https://github.com/yorch/cc-analyzer/commit/aeec0d18af5e80db21c3b84ac8a447e640cae150) Thanks [@yorch](https://github.com/yorch)! - Safer exports and a stricter, more useful command line.
  
  - `export` no longer mixes with older files: a non-empty output folder or an existing `.zip` is refused, and the new `--force` replaces an earlier export. It only removes files that export wrote: if anything else is in the way, or an exported file was edited, it names the files and changes nothing. The manifest now lists every exported file with its hash. Default names get a number when taken. A missing `zip` command is now an error, and exported files are readable only by you.
  - A redacted export no longer leaks MCP server names through the transcript, and `redact=true` in the web API redacts (unknown values are refused).
  - Sessions that share an id each keep their own file in an export (`<id>`, `<id>-2`, …), and `analyze` and `export` accept the `<id>~<tag>` references the web app shows for them.
  - Exports say when a transcript was cut, and `project.json` includes the project's own totals.
  - `projects` shows real paths and the id to use; `sessions` accepts that id or a path and shows title and cost. Both support `--json`.
  - Unknown flags and extra arguments exit 2 on every command. `analyze` on a file that is not a session is an error instead of a $0 report.
  - Text from a session can no longer send control sequences to your terminal, `--json` output included, and tables with wide characters line up.
  - Parse coverage no longer rounds up to 100%.

- [#150](https://github.com/yorch/cc-analyzer/pull/150) [`aeec0d1`](https://github.com/yorch/cc-analyzer/commit/aeec0d18af5e80db21c3b84ac8a447e640cae150) Thanks [@yorch](https://github.com/yorch)! - Safer index, archive, and settings files.
  
  - **Archive:** an interrupted or failed `archive run` no longer blocks every later run and index refresh; the next run commits what it left behind. One file that cannot be copied no longer costs the rest of the batch its backup. Skipped files (including those behind a symbolic link in the archive) are listed, and `archive run` then exits 1. The user's commit signing, hooks, line-ending conversion, and inherited `GIT_DIR`-style variables no longer affect archive commits.
  - **New `archive unset`** stops using the archive. A missing archive (an unplugged drive) no longer breaks `stats`, `index`, `projects`, or `serve`: the sessions and aliases already indexed from it are kept, with a warning. When there is nothing to keep because an upgrade emptied the index, the warning says that they are missing until the archive is back. Indexing never starts a second archive in place of one that is not connected, including on the first run after this upgrade.
  - **Index:** two processes indexing at once can no longer double-count calls or fail with "database is locked"; the second waits. A damaged index is set aside and replaced by `index` wherever the damage is, and other commands name the file and what to run. Calls that a session's other copy must take over are picked up when an unplugged archive or drive returns, also after `--rebuild`, and `index --check` no longer reports work that cannot be done until then. An unreadable project folder keeps its sessions in the index. Sessions that fail to index are named, with the reason.
  - **Settings:** `prefs.json` is written atomically, a setting that cannot be saved is an error instead of a false success, and a damaged file stops `index` instead of silently dropping the configured directories. A damaged `telemetry.json` reads as opted out.
  - **Privacy:** cc-analyzer's state directory, index, and new archives are readable only by you.
  - Archived sessions show when they were last active, not when they were copied. The same Claude directory listed twice through a symlink is read once.
  - When no sessions are found, `index`, `stats`, `audit`, `insights`, and `report` say where they looked and how to change it, and `claude-dir set` warns about a directory without `projects/`.

- [#150](https://github.com/yorch/cc-analyzer/pull/150) [`aeec0d1`](https://github.com/yorch/cc-analyzer/commit/aeec0d18af5e80db21c3b84ac8a447e640cae150) Thanks [@yorch](https://github.com/yorch)! - More accurate prices, and no more silent $0. Costs of past sessions change once, when the index rebuilds after this update.
  
  - Haiku 5.5 calls with prompts above 100K tokens are priced at the published higher rates (they were counted at a fifth of their cost).
  - Fast-mode calls are priced at the model's fast-mode multiple (2x for current models) instead of the standard rate.
  - Older models keep their own list prices: Claude 3.5 Haiku and Sonnet, Opus 4, and ids written with a date, a Bedrock or Vertex suffix, or `[1m]` no longer borrow the newest model's price. A model with no published price borrows the nearest version, marked as estimated.
  - Usage on a model with no known price is now reported in `stats`, `analyze`, `insights`, the TUI, the web app, and exports, instead of quietly counting as $0.
  - When a price is published for a model that was estimated or unpriced, the next `cc-analyzer index` re-prices just those sessions, and `index --check` reports them. Sessions that were priced exactly keep their price until `index --rebuild`.
  - "N% estimated" counts the dollars that were estimated, not every dollar of a session with one estimated call.
  - What-if repricing compares against the current models and applies long-prompt prices.
  - Being offline no longer delays every command: a failed price refresh is retried after an hour, or right away with `cc-analyzer pricing update`.

- [#150](https://github.com/yorch/cc-analyzer/pull/150) [`aeec0d1`](https://github.com/yorch/cc-analyzer/commit/aeec0d18af5e80db21c3b84ac8a447e640cae150) Thanks [@yorch](https://github.com/yorch)! - A safer web server, installers and Claude handoff, and session links that open the right session.
  
  - `serve` checks the host name of every request on every bind address, so a website cannot reach your transcripts through its own domain name. On a network bind, open the UI by IP address or by the machine's hostname. The new `--allow-host=<name>` (repeatable) accepts another name, such as a reverse proxy's.
  - The web UI can no longer be framed by other sites, runs only its own scripts, and refuses API requests triggered by other sites.
  - The install scripts stop without installing when the download cannot be verified. Before, any failure to fetch the checksums skipped the check, and the Windows script probably never ran it. `install.sh` also stops when it finds no `sha256sum`, `shasum` or `openssl` to check with. Only releases older than v0.3.0, which have no checksums, are exempt.
  - Analyze with Claude Code gives the run the `Read` tool and nothing else. A Claude Code too old to support this is refused with a request to update it.
  - Web API: sessions can be opened by a pasted `.jsonl` path, sessions that share an id each have their own reference, search reports how many sessions matched in total, errors always carry a readable message, and a rejected preferences change saves nothing.
  - A `HEAD` request to `/api/export` no longer blocks later exports or leaves a temporary copy behind.
  - `stats --json` includes the transcript `path` of each top session.
  - Updated hono, zod and other dependencies with published security advisories.

- [#150](https://github.com/yorch/cc-analyzer/pull/150) [`aeec0d1`](https://github.com/yorch/cc-analyzer/commit/aeec0d18af5e80db21c3b84ac8a447e640cae150) Thanks [@yorch](https://github.com/yorch)! - Web session page, charts and exports:
  
  - An "Analyze with Claude Code" result now survives switching tabs, and a run can be stopped and its result copied.
  - One **Export** button in the header of the dashboard, project and session pages replaces the export forms. It says plainly when an export includes your prompts and paths, and shows the matching CLI command.
  - Burn, model mix, concurrency and monthly spend charts (web, and burn in the terminal) count periods without sessions as zero, so averages are per calendar day and gaps are visible. Weeks with nothing to measure show as a gap in the error-rate and subagent-share lines.
  - Very long sessions open quickly: chart marks, data tables and the calls of an expanded turn no longer all render at once.
  - Chart labels stay readable on a phone, the session timeline numbers its turns, and Escape closes a chart tooltip.
  - Jumping to a turn moves keyboard focus to it, and a session whose main transcript was deleted explains why it has a cost but no turns.

### Patch Changes

- [#150](https://github.com/yorch/cc-analyzer/pull/150) [`aeec0d1`](https://github.com/yorch/cc-analyzer/commit/aeec0d18af5e80db21c3b84ac8a447e640cae150) Thanks [@yorch](https://github.com/yorch)! - Setup audit and portfolio findings are more accurate:
  
  - A plugin's MCP servers now count as used when Claude calls them, so plugins are no longer wrongly reported as unused.
  - Plugins you disabled are no longer reported as unused.
  - Subagents are matched by the `name:` in their front matter, including those in subfolders of `agents/`.
  - The heavy-context finding is no longer hidden when many one-off projects exist.
  - Cache advice names the cache lifetime your sessions actually use.
  - Claude Code versions last seen on the same day are listed newest first.
  
  The web app now says "just now" for activity under a minute old.

- [#150](https://github.com/yorch/cc-analyzer/pull/150) [`aeec0d1`](https://github.com/yorch/cc-analyzer/commit/aeec0d18af5e80db21c3b84ac8a447e640cae150) Thanks [@yorch](https://github.com/yorch)! - More accurate session analysis. The index rebuilds itself once after this update.
  
  - Only prompts you send count as turns. `/exit` and other local commands, their output, and background-task notifications no longer add turns, so cost per turn, correction share, and turn depth are higher and `doctor` no longer reports an unanswered prompt after `/exit`. The transcript still shows them, labeled.
  - `doctor`, `index --check`, and `insights` no longer report format drift because of Claude Code's own bookkeeping records; only records that could hold missing data count.
  - Shell command stats ignore heredoc bodies, comments, shell keywords, and variable assignments, so script lines (and values such as `API_TOKEN=…`) no longer show up as commands.
  - Test runs behind `npx`, `uv run`, `python -m`, `timeout`, and similar wrappers are detected.
  - API-error stubs no longer distort the context chart, context growth, context warnings, or the context-tax baseline, and a continued session reports its real first call as the baseline.
  - `audit` treats a skill you run as `/name` as used.
  - Notebook edits count as files touched, a `/rename` title is shown, sessions with a thousand subagents are read completely, and files with very long paths are named in the repeated-reads warning.
  - One corrupt timestamp or malformed message block no longer breaks a session or every portfolio command.

- [#147](https://github.com/yorch/cc-analyzer/pull/147) [`dcfadfb`](https://github.com/yorch/cc-analyzer/commit/dcfadfb1f155d30d599900b5c18e83c70c95502e) Thanks [@yorch](https://github.com/yorch)! - Small fixes found by a real-browser pass and a review of the multi-root labelling work.
  
  - Web: the Tools tab (and any other hash-param control) now follows in-page hash changes and Back/Forward; the Dashboard digest card tags its top project with its root; the Projects filter matches path and alias like the other lists; the Session page and Tools > setup no longer overflow horizontally at phone width.
  - `report --json` and `/api/report` no longer carry the render-only `knownLabels` list.
  - The telemetry poster's stdin read is bounded (2s), so it can never hang on a pipe whose writer died.

- [#150](https://github.com/yorch/cc-analyzer/pull/150) [`aeec0d1`](https://github.com/yorch/cc-analyzer/commit/aeec0d18af5e80db21c3b84ac8a447e640cae150) Thanks [@yorch](https://github.com/yorch)! - Terminal UI fixes:
  
  - Closing a session no longer leaves a blank screen, and the session keys (`esc`, `t`, `o`, the export toggles) act on what is on screen instead of on the state from when the session opened.
  - Going back from a session, a project, the help or the search box keeps the cursor, sort, filter and scroll position.
  - At 80x24 and smaller nothing is overprinted or cut off without a way to reach it: summary, charts, Claude output, reliability and trend models scroll, long expanded steps and transcript items can be read to the end, and an open session shows its turns and its steps one pane at a time below 90 columns.
  - Project names use the full width on narrow terminals, long paths keep their last part, and wide characters (CJK, emoji) or older dates no longer break rows onto a second line.
  - Opening a session from Insights opens the row you picked, also when a continued or copied session repeats another one's ID.
  - Fast key repeat, a mouse wheel or a slow SSH connection no longer loses arrow keys.
  - On very short terminals the Trends heatmap and calendar, the Tools skill cost note and the export tab scroll instead of being cut off, and `g`/`G` jump to the ends of the Tools lists.
  - Expanding a very long single-line result (base64, minified code) no longer freezes the screen.
  - Text from a session can no longer send control sequences to your terminal.
  - A session with unreadable lines says so, sessions without turns explain why, and an empty index names the directories that were scanned and can be closed with `q`.
  - The help lists every panel and key correctly, and `?` can be typed in the search box.

- [#150](https://github.com/yorch/cc-analyzer/pull/150) [`aeec0d1`](https://github.com/yorch/cc-analyzer/commit/aeec0d18af5e80db21c3b84ac8a447e640cae150) Thanks [@yorch](https://github.com/yorch)! - Web UI: navigation, search and list fixes.
  
  - Search and the project filter now work on the URL `serve` opens; before, typed text was swallowed until you clicked a nav link.
  - Back undoes a tab change and returns to where you were on the page, including in a list you had extended with "Show more".
  - Error messages say what went wrong and what to do (for example that the `claude` CLI is missing) instead of "404 /api/…". A link to an unknown session or project offers a way out.
  - "Open session by ID or path" accepts a path.
  - Search shows how many sessions matched, says when only the first 100 are listed, and tells same-named projects in different Claude directories apart.
  - Project, session and file names come first in every table and stay visible on a phone while the numbers scroll. Long names wrap instead of being cut or widening the page.
  - The theme control is no longer clipped on tablets, selected buttons have enough contrast in the light theme, and small controls are larger.
  - Name columns sort A to Z on the first click, findings are labelled "Warning" or "Note", and empty sections no longer blame a filter you did not set.
  - `serve` lists the directories it searched when it finds no sessions.

## 0.27.0

### Minor Changes

- [#143](https://github.com/yorch/cc-analyzer/pull/143) [`78744c4`](https://github.com/yorch/cc-analyzer/commit/78744c4fbc6d18a222947424cd8aed4623782d0d) Thanks [@yorch](https://github.com/yorch)! - Review-driven fixes and hardening. Schema v23 triggers a one-time automatic reindex.
  
  **Security**
  
  - `serve` on a non-loopback `--host` is now read-only for writes: `PUT`/`POST /api/prefs`, `POST /api/sessions/:id/analyze` and `GET /api/export` return `403`. Write routes require `Content-Type: application/json` and, when an `Origin` header is sent, a same-origin one. Responses carry `X-Content-Type-Options: nosniff`.
  - `--redact` is now allowlist-based: one shared redactor (`src/core/redact.ts`) feeds the CLI, TUI, web, and export payloads, so string fields not known to be safe are redacted by default. Shareable export bundles carry aggregates only, and the HTML report has no script and a restrictive Content-Security-Policy.
  - Analyze-with-Claude-Code also denies `Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,mcp__*`, fences the session title and project path as untrusted data, and kills the `claude` child on abort, client disconnect, or early stop.
  - `archive` refuses a path inside another Git repository and never writes through symlinked destinations (reported as refused).
  - The telemetry poster payload is passed over stdin instead of argv.
  
  **Fixes**
  
  - `index --rebuild` is atomic: an interrupted rebuild no longer leaves an empty usage ledger, and a failed analysis releases its claims and leaves a re-analysis debt.
  - Bundled prices are layered under the remote/cached LiteLLM table, so ids LiteLLM dropped keep pricing.
  - Analyzer hardening for drifted events, replayed tool blocks, late test results, and turn depth for cross-file refused calls.
  - Diagnostics: idle-cache rewrites respect the previous call's cache TTL and require write > read; repeated-file-reads triggers per chain; cache-churn needs at least two writes; error-rate-rising zero-fills gap weeks and drops only the current week.
  - Web: data stays visible while refetching and requests abort; error boundary, not-found route, per-route title and focus, and better light-theme text contrast.
  
  **Behavior changes**
  
  - Schema v23: the index rebuilds once on first run.
  - Non-loopback `serve` can no longer change prefs, run Analyze-with-Claude, or export.
  - CLI is stricter: `--help`/`-h` after a subcommand never runs it; unknown flags and valueless flag values exit 2; `serve --port N` / `--host x` space forms work; unknown commands print to stderr and exit 2; `doctor` exits 0 healthy, 1 warning/damaged, 2 usage; `FORCE_COLOR` is honored; valueless `--project`/`--session` are errors.

### Patch Changes

- [#145](https://github.com/yorch/cc-analyzer/pull/145) [`7f45dfc`](https://github.com/yorch/cc-analyzer/commit/7f45dfc938daf67620b21404d0038beebac5e8f7) Thanks [@yorch](https://github.com/yorch)! - Follow-ups to the review hardening release.
  
  - Web: prefs, insights and analytics are fetched once and shared across views (60s cache, invalidated when prefs change); one shared mini-bar component; 44px touch targets for interactive controls; heatmap and calendar charts expose a visible "show data table" path for touch and keyboard users.
  - TUI: opening session search or help no longer discards the session screen; session search expands `~`, strips pasted quotes, finds bare ids across roots (including archives) and says why a lookup failed; Insights shows a loading frame instead of freezing the first render.
  - Setup audit: installed plugins are read from `installed_plugins.json` when present (so plugin names are never invented from record fields and merely-cloned marketplaces are not reported as installed), and `plugins/cache` is no longer skipped.
  - Per-root project labels now work for the compaction, web-tools, estimated-share and sidechain rollups, and the compaction-pressure rule can see small projects with a high compaction share.
  - Chart markers no longer land after untimed points that precede them.

- [#146](https://github.com/yorch/cc-analyzer/pull/146) [`962bfc3`](https://github.com/yorch/cc-analyzer/commit/962bfc320203bb3c097ca9862e90bddfcaf0bbd9) Thanks [@yorch](https://github.com/yorch)! - Tell same-named projects from different Claude roots apart everywhere they are listed.
  
  - The web Dashboard (heuristically priced spend), Tools (compactions, sidechain, web search/fetch) and Insights tables, plus the `insights` command's and the web's finding lines, now show `name [root]` when two roots hold a project of the same name — even when the other copy was cut from a limited list.
  - A project group merged by an alias that spans several roots is no longer tagged with an arbitrary one of them.
  - Web project filters also match the root tag; a project with no recorded path shows its decoded name instead of the raw stored id.

## 0.26.0

### Minor Changes

- [#141](https://github.com/yorch/cc-analyzer/pull/141) [`2e730e5`](https://github.com/yorch/cc-analyzer/commit/2e730e58ac808a340e3a0b65f84347ca02df56ac) Thanks [@yorch](https://github.com/yorch)! - Store project aliases per computer so editing them can never cause a Git merge conflict. Each computer now writes its alias edits only under its own `machines/<id>/` (in `project-aliases.json`), and the effective alias for a path is the most recent edit across all computers (removals are recorded so they win too). Computers that edit aliases at different times merge with a plain `git pull`; there is no shared JSON file to hand-merge.
  
  The old shared `project-aliases.json` is still read, as the lowest-priority source, and is never rewritten, so existing aliases keep working. An older cc-analyzer on another computer will not see aliases written by this version, so update every computer before editing aliases from more than one.
  
  `archive alias set`, `current`, and `remove` now need this computer to have a recorded identity (`archive machine keep`, `archive machine adopt <id>`, or a first `archive run`). Each edit commits this computer's `machine.json` in the same commit as its alias file. Commands that read aliases now report an unreadable alias file as a clean error that names the computer that wrote it and how to recover, instead of a stack trace.

### Patch Changes

- [#137](https://github.com/yorch/cc-analyzer/pull/137) [`224608e`](https://github.com/yorch/cc-analyzer/commit/224608e30c586e0ce11694c9b3df1b2af70c1aa0) Thanks [@yorch](https://github.com/yorch)! - Make multi-computer archives trustworthy, and stop alias edits re-reading the whole portfolio.
  
  A computer's archive identity used to be a random id recorded only in local state. Losing it (a cleared state directory, a fresh install, a restored home) made the computer's own archived copy look like a *different* computer, so its sessions were counted twice, inflating session counts and activity metrics while the de-duplicated portfolio cost stayed correct. Identity is now recorded in the archive itself as `machines/<id>/machine.json`, and resolution never guesses:
  
  - A computer with no recorded identity is not assigned one silently. `archive machine` lists the archived machines until the user acts, and `archive run` refuses to write into the archive's permanent history while identity is unresolved, naming both remedies.
  - A matching hostname is only a **suggestion**. Recovery is always explicit: `cc-analyzer archive machine adopt <id>`, or `cc-analyzer archive machine keep` for a genuinely new computer. Auto-adopting on a hostname match could make two computers archive into one machine directory, mixing their raw transcripts in Git history.
  - `adopt` refuses an identity whose recorded hostnames exclude this computer unless `--force` is given.
  - `archive show` lists every machine directory it recognises with its full id, marks which one is this computer, and marks ones that predate `machine.json` as unidentified instead of hiding them.
  
  Changing a project alias now re-analyzes only the sessions whose project label actually changed, instead of the entire portfolio. The selection compares each indexed row's own recorded alias against the current map, so it cannot be thrown off by a partially failed scan or an unreadable root, and `index --check` reports exactly the work `index` will do. Archiving also compares file contents by streaming instead of hashing every session twice per run.

- [#140](https://github.com/yorch/cc-analyzer/pull/140) [`1e70869`](https://github.com/yorch/cc-analyzer/commit/1e70869dd85b67d3495ac8d45bf7022afb064117) Thanks [@yorch](https://github.com/yorch)! - Match archived sessions to live sessions one session at a time, not by hiding a whole computer's archive.
  
  Before, a computer's archived copy of its own sessions was hidden from the index whenever its live Claude data directory was readable, and that decision depended on which archived machine was "this computer". Sessions disappeared from reports after emptying `~/.claude/projects`, after a parent transcript was deleted, or when two computers shared a hostname. Now every archived copy is matched to its live session by project and session id. A copy is left out only when another copy already holds everything in it, so a session's cost is never counted twice, and a session that is only in the archive is kept. Copies that differ, for example because a session was continued on another computer, are both kept, so no activity is lost. Their cost is still counted once.
  
  - `archive run` no longer overwrites a complete archived transcript with a shorter live copy. It keeps the archived file and reports the session as not updated.
  - When archive-during-index cannot copy because this computer's archive identity is unresolved, `index`, the TUI, and `serve` all print a warning saying so. A skipped backup is otherwise lost for good once Claude Code deletes the live transcript.
  - `index --rebuild` no longer double-counts a session for good when one of its transcripts cannot be read during the rebuild. The total corrects itself on the next run that can read the file.
  - `cc-analyzer sessions <project>` points you to another project only when that project really holds the sessions.
  - The index schema is now 22, so an existing index is dropped and rebuilt on the next index refresh.

- [#139](https://github.com/yorch/cc-analyzer/pull/139) [`f115593`](https://github.com/yorch/cc-analyzer/commit/f1155935e9b7b8318a706f75348b7ce4aa3f2551) Thanks [@yorch](https://github.com/yorch)! - Build the docs site in CI on every pull request, so a broken docs link or anchor fails the PR instead of the post-merge site deploy. The CLI telemetry test now asserts that the event is delivered by a process that outlives the command, instead of comparing arrival times, which a busy machine could reorder and fail about a third of the time.

## 0.25.1

### Patch Changes

- [#135](https://github.com/yorch/cc-analyzer/pull/135) [`ca0f761`](https://github.com/yorch/cc-analyzer/commit/ca0f7613990e043d26d29878540b98c5544a80de) Thanks [@yorch](https://github.com/yorch)! - Preserve a shell's logical working-directory path when creating a current-directory archive alias.

## 0.25.0

### Minor Changes

- [#132](https://github.com/yorch/cc-analyzer/pull/132) [`464c17c`](https://github.com/yorch/cc-analyzer/commit/464c17c9b955eb17b56853a641428bb3385c96d1) Thanks [@yorch](https://github.com/yorch)! - Add shared project aliases to Git-backed session archives so reports can merge project activity across computers.

### Patch Changes

- [#134](https://github.com/yorch/cc-analyzer/pull/134) [`3e195cd`](https://github.com/yorch/cc-analyzer/commit/3e195cddd0d742245c406b456da51ffd7206971f) Thanks [@yorch](https://github.com/yorch)! - Add a current-directory project-alias shortcut and publish a multi-computer archive setup guide.

## 0.24.0

### Minor Changes

- [#131](https://github.com/yorch/cc-analyzer/pull/131) [`0430f37`](https://github.com/yorch/cc-analyzer/commit/0430f37e19ae3321f5e63e95ee1d670b8bbc49f0) Thanks [@yorch](https://github.com/yorch)! - Add `fable` to the one-click model choices for "Analyze with Claude Code" in the TUI and web dashboard, and document index schema versions v17 through v20 in the wiki.

### Patch Changes

- [#124](https://github.com/yorch/cc-analyzer/pull/124) [`c20a206`](https://github.com/yorch/cc-analyzer/commit/c20a2062ada249f51481121809f52ba0cc1c35c1) Thanks [@yorch](https://github.com/yorch)! - Document the contributor workflow for AI agents in AGENTS.md: work in a git worktree, commit in logical groups, and use Conventional Commits.

- [#129](https://github.com/yorch/cc-analyzer/pull/129) [`a459771`](https://github.com/yorch/cc-analyzer/commit/a459771a61279c2ba18af94b21a1cdc1d8d3e716) Thanks [@yorch](https://github.com/yorch)! - Improve landing-page accessibility and load: add a `<main>` landmark, raise the contrast of the terminal mock's rule lines in both themes, and stop preloading the unused Inter font.

- [#130](https://github.com/yorch/cc-analyzer/pull/130) [`695e542`](https://github.com/yorch/cc-analyzer/commit/695e54232143a9658c7ffa08bd8f1090778e909f) Thanks [@yorch](https://github.com/yorch)! - Speed up the landing page's first paint: inline its critical CSS at build time and load the rest of the stylesheet without blocking rendering.

- [#127](https://github.com/yorch/cc-analyzer/pull/127) [`2305caa`](https://github.com/yorch/cc-analyzer/commit/2305caadc0715ff4feb8e5623e4316989c2bc254) Thanks [@yorch](https://github.com/yorch)! - Improve SEO across the docs site: unique, length-appropriate meta descriptions and keyword-bearing titles on every docs, guide, and install page, `TechArticle` + `BreadcrumbList` structured data, sitemap `lastmod` for every page, a `Content-Signal` preference in `robots.txt`, an `llms.txt` page index, and short intros on the Workflows and Troubleshooting guides.

- [#126](https://github.com/yorch/cc-analyzer/pull/126) [`27d9bb4`](https://github.com/yorch/cc-analyzer/commit/27d9bb43402f9ec9f8d3735b2fb2b829dd2b6ba9) Thanks [@yorch](https://github.com/yorch)! - Improve landing-page SEO on the docs site: a dedicated 1200×630 social card image, `SoftwareApplication` structured data, `robots.txt` advertising the sitemap, a keyword-bearing page title, and a descriptive (screen-reader) H1 suffix.

- [#128](https://github.com/yorch/cc-analyzer/pull/128) [`ebe3ec1`](https://github.com/yorch/cc-analyzer/commit/ebe3ec18b914eaf73f293db0a78cfec76ad3fd98) Thanks [@yorch](https://github.com/yorch)! - Fix the landing page's `SoftwareApplication` JSON-LD: replace the unrecognized `codeRepository` property with `sameAs` so the schema validator reports no warnings.

## 0.23.1

### Patch Changes

- [#122](https://github.com/yorch/cc-analyzer/pull/122) [`2ce60d0`](https://github.com/yorch/cc-analyzer/commit/2ce60d0cbeb8bde3ac1f7676030add2c9ef41621) Thanks [@yorch](https://github.com/yorch)! - Retire the `claude-sonnet-5` price correction and refresh the bundled pricing snapshot.
  
  Claude Code 2.1.288 now bills `claude-sonnet-5` at the $2/$10 rate LiteLLM
  publishes — its embedded catalog reads `tier_2_10`, and a controlled `claude -p`
  probe (`total_cost_usd` $0.0586304 for 2 in / 4 out / 14,130 1h cache writes /
  10,332 cache reads) matches that rate exactly. The standing `PRICE_CORRECTIONS`
  entry forced $3/$15 and so overstated every Sonnet 5 session by 1.5x; it is
  removed. **Schema v20** forces the rebuild that recomputes the affected indexed
  rows.
  
  `bundled-pricing.json` is refreshed from live LiteLLM: it gains the current
  models (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-1`,
  `claude-mythos-5`, `claude-mythos-5-1`, `claude-mythos-preview`) and fixes a
  stale `maxInputTokens` (200K → 1M) on `claude-sonnet-4-5`. The what-if fallback
  ladder moves to the newest model of each family (`claude-opus-5-5`,
  `claude-sonnet-5-5`, `claude-haiku-4-5`).

## 0.23.0

### Minor Changes

- [#121](https://github.com/yorch/cc-analyzer/pull/121) [`cf6eb70`](https://github.com/yorch/cc-analyzer/commit/cf6eb70af4869d912fbbef7c9c3b1dda41db86c7) Thanks [@yorch](https://github.com/yorch)! - Add an opt-in Git-backed raw session archive. Configure a dedicated repository, archive and commit complete session trees locally, and include archived sessions in the ordinary index and portfolio reports. Remote pushes remain manual; archive data is unencrypted and the CLI documents its sensitivity.

### Patch Changes

- [#118](https://github.com/yorch/cc-analyzer/pull/118) [`1aeb243`](https://github.com/yorch/cc-analyzer/commit/1aeb2430450f2208083f40c1d3965fa30b0c964c) Thanks [@yorch](https://github.com/yorch)! - Document why a session's cost reads below Claude Code's own `total_cost_usd`.
  
  Claude Code bills 33 internal query sources (session titling, away recaps,
  compaction, auto mode, subagent naming, tool-result summaries, hook prompts)
  plus credited stream retries to a session, and writes none of them into the
  transcript. A transcript-derived session cost is therefore a floor, measured
  7-9% below `total_cost_usd` on long, hook-heavy, auto-mode sessions.
  
  The README previously claimed a single session matched Claude Code's accounting
  "exact to the cent"; that holds only for short controlled sessions and is now
  scoped accordingly. The Cost & Pricing reference gains a full write-up with the
  checks that rule out a pricing or token-counting cause, and the commands to
  re-verify against a future Claude Code release. No behavior changes.

## 0.22.1

### Patch Changes

- [#115](https://github.com/yorch/cc-analyzer/pull/115) [`99ad3c7`](https://github.com/yorch/cc-analyzer/commit/99ad3c78a399189338f5db16ee575fcf75d69720) Thanks [@yorch](https://github.com/yorch)! - Automate reviewed version PRs and hardened GitHub binary releases.
