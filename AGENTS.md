# Project Guidelines

This file provides guidance to AI Agents when working with code in this repository.

> The file `CLAUDE.md` is a symlink to `AGENTS.md`, so any changes in either file are reflected in the other.

`cc-analyzer` is a **read-only** CLI that browses and analyzes Claude Code sessions
stored in `~/.claude` (or any other configured Claude data directory, several at
once). It never writes to them; its own state (pricing cache,
SQLite index) lives under `~/.config/cc-analyzer/`. Runtime is **Bun ≥ 1.3**;
it ships as a single compiled binary. The one deliberate carve-out is the
opt-in **Analyze-with-Claude-Code** handoff (`claude-handoff.ts`), which spawns
a local `claude` subprocess to *read* a session — still never writing to
`~/.claude` (see that subsystem note below).

## Commands

```bash
bun install
bun start <command>          # run the CLI (alias for: bun run src/cli/index.ts)

bun test                     # full test suite (bun's built-in runner)
bun test test/core/analyze.test.ts   # a single test file
bun test -t "computeCost"    # tests matching a name

bun run lint                 # Biome check (no writes)
bun run check                # Biome lint + format, autofix
bun run typecheck            # tsc for core/CLI/TUI/server (root tsconfig)
bun run typecheck:web        # tsc for the web SPA (web/tsconfig.json)

bun run dev:web              # Vite dev server for the SPA
bun run build:web            # Vite build → web/dist/index.html
bun run build                # build:web, disposable embed, compile → dist/cc-analyzer
bun run smoke                # run the built binary: version, index, stats, serve
```

There are **two separate typecheck commands** because there are two tsconfigs with
incompatible settings (see below). CI runs both; run both before claiming types pass.

The index, settings, telemetry state, machine id, pricing cache (with its `pricing-retry` stamp), and
update-check cache are written only through `state-files.ts`: private (`0700`/`0600`; an existing dir is
tightened only at its default location), atomic (temp + rename), and locked across processes with an
exclusive SQLite file lock the OS drops when its holder dies, so there is nothing stale to clean up.
Setters in `prefs.ts` throw when they cannot save; a damaged `prefs.json` reads as defaults with one
warning, is kept as `prefs.json.corrupt` by the next setter, and makes `reindex()` refuse
(`prefsProblem()`), because unknown roots would prune every configured row. A damaged
`telemetry.json` reads as opted out.

Env overrides (used in tests): `CC_ANALYZER_CLAUDE_DIR` (Claude data dir; a
`PATH`-style list is accepted), `CC_ANALYZER_STATE_DIR` (cc-analyzer state dir).
`CLAUDE_CONFIG_DIR` is read too — see the Claude-roots note below.

## Architecture: one core, three frontends

All parsing, analysis, pricing, and indexing lives in `src/core/`. The three
frontends are thin presentation layers that consume it:

- `src/cli/` — scriptable commands (`index.ts` is the entrypoint + arg router).
- `src/tui/` — interactive terminal UI (Ink + React), launched when the CLI is run
  with no command. Reads from the SQLite index.
- `src/web/` — `cc-analyzer serve`: a Hono API (`api.ts`) plus an embedded React SPA.

The core pipeline for a single session:

```
.jsonl file → parser.ts → SessionEvent[] → analyzeSession() → SessionAnalysis
                                          → buildTranscript() → TranscriptItem[]
```

`SessionAnalysis` is the central data structure (per-turn + aggregate metrics). It
feeds the CLI/web renderers directly, and `indexer.ts` flattens it into a SQLite row.

There is also a **streaming path** for consumers that don't need the full array in
memory: `parser.ts` exposes `streamSessionEvents(path)` (an `AsyncGenerator`), and
`analyzeSession` is a thin wrapper over a shared `SessionAnalyzer` accumulator that
`analyzeSessionStream(iterable, pricing, { detail })` also drives. The **indexer**
uses `analyzeSessionStream(streamSessionTree(sessionTree(info)), …, { detail: false })`
so a multi-hundred-MB session indexes without ever materializing the event array or the
per-turn timeline (it stores only aggregates). The interactive consumers
(CLI `analyze`/`doctor`, web, TUI) keep the array path via `parseSessionTree` — they
render the full output and reuse the events for `buildTranscript`. Every one of
them reads the **whole session tree** (parent + subagents), never a lone file —
see the session-tree note below.

## Concepts that span multiple files (read before editing)

**Turn segmentation.** A *turn* is one genuine user prompt plus every assistant
API call and tool loop until the next prompt. The discriminator `isRealPrompt()`
lives in `events.ts` (a user event that is not a sidechain, not `isMeta`, not a
machine-written compaction summary (`isCompactSummary`), not a record
`machineRecordLabel()` recognizes, and carries something other than
`tool_result` blocks) and is shared by both
`analyze.ts` and `transcript.ts`, so turn boundaries can't drift between them —
change the rule in one place. **Only human turns count**: Claude Code also writes
user records nobody addressed to the model, with no `isMeta`: the echo of a
local-only command (`/exit`, `!ls`; built-ins are the `LOCAL_COMMANDS` list),
`<local-command-stdout>`/`<bash-stdout>` output, and `<task-notification>`s
(also `origin.kind` `task-notification`/`peer`). None opens a turn, so work a
notification triggers belongs to the turn before it; the transcript still shows
them as labeled `system` items. Prompt-type slash commands (`/review`, skills)
do open one, told apart by tag order (`<command-message>` first) and by not being
in the list; an unknown name or origin opens a turn, because swallowing a real
prompt is the worse error. A `/name` run leaves no `Skill` tool_use, so its name
goes to `SessionAnalysis.slashCommands` (`slash_commands_json`, schema v24),
which only the setup audit reads, as usedness. All block access goes through
`contentBlocks()`/`textOf()` in `events.ts`, so drifted content (a `null` block,
a numeric `text`) is skipped rather than dereferenced.

**Streamed responses are de-duplicated — in the file and across files.** A
single API response is logged as one `assistant` line per content block, each
repeating the same `message.id` / `requestId` and full `usage`.
`analyzeSession` keys an `ApiCall` by that id and merges continuation lines
into it, counting `usage` exactly once — so token and cost totals aren't
inflated by the streaming block count. `seenUsage` holds the bare `message.id`
too: message ids are unique per API response, so the same response re-logged
under a *different* requestId (sidechain logs replay parent messages that way)
is also a repeat, never a second call. **Across files** the same problem
reappears as continuation/copied session files repeating the parent's entries
verbatim; `AnalyzeOptions.claimUsage` is the seam the indexer plugs to solve
it (see the index section below) — a refused claim skips the call's usage,
cost, and API-call count exactly like a continuation line (steps and tool
activity still count, and structural checks like inherited-compaction
detection read `seenApiCalls`, which counts refused calls too). Only the
indexer passes it: single-session surfaces always show the full transcript's
cost, so a continuation session's indexed (portfolio) cost can legitimately
read lower than its standalone `analyze` view.

**Derived activity metrics are heuristics — keep them honest.** `analyze.ts` also
computes: *active time* (timestamps sorted, then gaps ≤ `ACTIVE_GAP_MS` (5 min)
summed — longer gaps are idle, and sorting keeps it ≤ duration under sidechain
interleaving); the *sidechain split* (API calls with `isSidechain`, i.e. subagent
spend); *turn depth* (main-chain calls per turn — a subagent burst is one step;
`Turn.mainApiCalls` in detail mode, and the `turnDepths` aggregate carries the
same series through the indexer's aggregate mode); *retries* (a tool call
identical to the immediately
preceding one on the same chain — chain identity resolves through `parentUuid`,
so parallel subagents get independent cursors, and every cursor resets at each
new turn); and the two **thrash** signals (schema v12) — *test-fail streak*
(`testFailStreak`: the longest run of consecutive failing test runs on one
chain; a pass resets it, non-test calls in between don't, new turn resets.
`testStreakEdits` counts the file edits between those runs, and only with one is
it called an edit-test loop; `testRetries` is the part of `retries` that ran the
same test again, so `retry-churn` and `turnFlags()` do not report it a second time
(both schema v26); unlike command heads this bakes `isTestCommand()` into the
index and needs a reindex to evolve, the trade-off `testRuns` already makes)
and *redundant reads* (`redundantReads`/`rereadFiles`: per chain, `Read`s of
the same `file_path` beyond the second — the third read is the first redundant
one; different offset/limit still counts, chains stay isolated, turns don't
reset). Both feed the `edit-test-thrash`/`repeated-file-reads` session
diagnostics and the `test-thrash-pattern`/`reread-heavy` insight rules. The two
**correction** signals (schema v13) measure prompts redoing the previous turn:
*interruption turns* (`interruptionTurns`: turns whose events carry the literal
machine-written `[Request interrupted by user…]` marker, centralized by
`isInterruptionEvent()` / `isInterruptionMarker()` in `events.ts` — once per
turn, main chain only; it rides on the message text or inside a `tool_result`
block's content (string or nested blocks) when the
interrupt cancelled a pending tool call, and that carrier is *not* a real prompt
so it marks the turn already open; a plain marker message IS a real prompt, so
turn segmentation is unchanged and it usually opens its own short turn) and
*correction turns* (`correctionTurns`: real prompts opening with a correction
marker per `isCorrectionPrompt()` in `events.ts` — a conservative
**English-only keyword heuristic** over the first ~120 chars in **two tiers**:
outcome/miscommunication phrases ("that's not what i", "still broken", "same
error") match anywhere in that window, imperative/ambiguous ones ("no, …",
"undo that", "go back to", "try again", "not working") must open the prompt,
because each is also ordinary product language mid-sentence ("add a back button
so users can go back to the list view"); never matching `<`/`/`/`[`-leading
prompts; false negatives are fine, false positives are the failure mode; like
`testFailStreak` the phrase list is baked into the index and needs a reindex to
evolve — a pinning test over the exported `CORRECTION_PATTERN_SOURCE` fails on
any edit and says to bump `SCHEMA_VERSION`). The two counters are independent — an interrupted turn followed by a
"no, …" prompt counts once in each. In **detail mode** each `Turn` additionally
carries its own signal positions — `retries`, `redundantReads`, `testFailures`
(attributed to the *issuing* turn through the pending-tool map, since a test's
result can land after the next prompt already opened a new turn), and the
`interrupted`/`correction` flags — which is what lets the session charts mark
*where* the churn happened; the session counters, aggregate mode, and the index
columns are unchanged. Share = `correctionTurns / totals.turns`
(turns counts exactly the real prompts); every render site prints the shared
`CORRECTION_CAVEAT` from `stats-types.ts`. They feed the `correction-loop`
session diagnostic and the `correction-heavy` insight rule, and roll up (with a
weekly trend) as `AnalyticsRollup.corrections`. For
shell commands the index stores a **raw signal, not a
classification**: normalized per-segment command heads (`commandHead()`, schema
v6). `shellSegments()` is a small tokenizer that splits only outside quotes and
`$(…)` and drops heredoc bodies, comments, shell keywords, bare assignments, and
transparent wrappers (`timeout 60`, `time`); an assignment argument keeps only its
name (`export TOKEN=`), because heads are printed and the value may be a secret.
`isTestCommand()` judges `commandHead()` output, so the live and the query-time
answer cannot differ. Command families and test-run detection (`isTestCommand()`) classify those
heads **at query time** in `stats.ts`, so the heuristics can evolve without a
reindex; `analyze.ts` still classifies live for single-session views. All of
these flatten into index columns and roll up in `stats.ts` — the per-session
JSON blobs fold in **one table scan** via `analyticsRollup()` (used by the web
`/api/analytics`, the TUI tools view, and CLI stats), the portfolio overview
shared by `cc-analyzer stats` and `/api/stats` is assembled only by
`buildPortfolioStats()`, and `serve` memoizes aggregate responses against an
index fingerprint (row count + newest `indexed_at`). The pure shapes and date
helpers live in `stats-types.ts`, a bun-free module the web SPA imports directly
so client and server types cannot drift (the `serve` response envelopes and
listing rows live beside it in `api-types.ts`, and the routes check their
bodies with `satisfies`). Several rollups are **session-scoped
and correlational** (permission-mode cost, branch cost, idle-vs-cache
buckets): a session counts its full cost toward each label it carries. Keep the
"correlational, not causal" caveat wherever they're rendered.

**Skill cost is turn-scoped first.** The session-scoped number was too weak to
act on, so `analyze.ts` attributes each skill the cost of the *turns* that
invoked it: the `SessionAnalyzer` accumulates the open turn's total cost (every
API call in it — sidechains included, since a subagent burst belongs to the turn
that spawned it) plus the set of skills invoked in it, and folds them into
`SessionAnalysis.skillTurnCosts` (`{ turns, cost }` per skill) at the *same*
turn boundary `turnDepths` uses — so it works in aggregate mode, with no
materialized turns. Attribution keys off the `Skill` tool_use, not its
later-arriving tool_result, and pre-first-prompt events belong to no turn. It
flattens to the `skill_turn_costs_json` column (**schema v10** forces the
rebuild — the incremental indexer would otherwise leave v9 rows unattributed
forever) and sums in `analyticsRollup()` into `SkillUsageRow.attributedTurns` /
`attributedCost`, the **primary** cost columns everywhere (CLI `stats` and the
single-session report, TUI skills panel, web Tools). Session-scoped
`totalCost`/`avgCostPerSession` stay beside them as the whole-session upper
bound. Turn scope is tighter but still **not causal** — a turn invoking N
skills counts its full cost toward each — so every render site prints the
shared `SKILL_COST_CAVEAT` from `stats-types.ts` verbatim.

**Compactions and session charts.** `analyze.ts` records context compactions
(`SessionAnalysis.compactions`) from `system`/`compact_boundary` events (trigger +
`preTokens`), falling back to `isCompactSummary` user prompts for older Claude Code
files; a boundary and its immediately-following summary prompt count as one
compaction. The per-session charts — TUI `SessionDetailScreen` charts mode and the
web session Charts tab — render series built in `chart-series.ts`, a **bun-free**
module (like `stats-types.ts`) the SPA imports directly, so both frontends chart
identical numbers: context-window fill per main-chain API call (sidechains run in
their own context windows and are excluded), cumulative burn (main + sidechain),
per-turn cost/tokens/calls, and compaction markers mapped onto the call axis.
Around that spine sit the derived series, all in the same module: the **cache
series** (`buildCacheSeries`, cached vs fresh prompt-side split + token-weighted
hit rate + cold-call count, derived from the context series' points so the two
charts describe the same calls), **idle-gap markers** on the burn series
(`buildGapMarkers` places the analyzer's `totals.idlePeriods` — the exact gaps
`activeMs` excluded, over ALL event timestamps — onto the call axis, so a
chart's "idle" total is `durationMs − activeMs` and a long-running tool whose
result lands mid-gap is active, never phantom idle), the **headroom
projection** (`projectHeadroom`: linear context growth over the calls since the
last compaction, up to the median level this session's own automatic compactions
happened at, else up to the window (`headroomTarget()` words it); ≥ 3 points and a
known window required, flat/shrinking → undefined — a projection, not a promise), a per-marker `reclaimed` token count
(`preTokens` minus the first post-compaction call's context, clamped at 0,
absent when either side is unknown), the in-session **model mix**
(`modelMixRows`), and the widened `TurnPoint` (the four cost categories which
sum to `cost`, `wallMs`, operation-step `kindCounts` + `toolErrors`, and the
per-turn signal flags below). `turnFlags()` is the ONE "is this turn worth
flagging" predicate (interrupted / correction / retries / test failures /
redundant reads / tool errors, a failing test run being one flag and not also a
tool error) — the web tooltips and marks and the TUI ▲ row both render exactly its output; the web timeline's red lanes are deliberately
the narrower user-intervention subset (interrupted/correction only).
**Context growth is attributed, never priced.** `buildContextGrowth()`
(bun-free, beside the other series) answers "what filled the window": main-chain
call N+1's prompt side is call N's prompt side plus call N's output plus
whatever tool results landed between them, so `delta = promptTokens(N+1) −
promptTokens(N) − outputTokens(N)` is the payload that entered the context, and
it belongs to the steps call N issued — the sentence a reader actually wants
("this `Read` added 47k tokens to the context"). It reuses the existing
`promptTokens()` (pricing.ts) rather than re-deriving the sum. Three limits are
deliberate: **main chain only** (sidechains have their own windows, the rule
`buildContextSeries` already follows); **compactions break the chain** (a
boundary between two calls resets the window, so the pair is skipped and
counted in `skippedAcrossCompactions` rather than reported as a huge negative
or clamped to a meaningless zero); and **no dollar figure** — `Δtokens ×
remaining calls × cache-read rate` looks like the obvious next step and is not,
because cache TTL expiry and later compactions both break the multiplication. A
token delta is an observation; a carried-cost dollar would be a fragile model.
Non-positive deltas produce no entry at all (nothing entered is not an
observation), and `isLargeGrowth()` (a tenth of the growth, or 20K tokens) is the
one predicate render sites use to mark a large contributor. A call stamped in a
compaction's own millisecond came before it. `CONTEXT_GROWTH_CAVEAT` (stats-types)
prints **verbatim** at every render site: the web expanded Turns view (a
`+47.0k ctx` tag per call, flagged when big) and its Summary list of the largest
additions (`largestGrowth()`), the CLI `analyze` **Context
growth** table (top 10 by delta, with the attributed total and the
skipped-pair count), and the TUI turns detail line. In the TUI those lines come
out of the step list's own page size — the screen is a pinned-height frame with
`overflow: hidden`, so a caveat that wraps must shrink the list rather than
push the footer off the bottom.

`turnCostShape()` is its cost-composition sibling and follows the same
one-predicate/many-render-sites rule: a pure function of `TurnPoint` naming
**why** a turn was expensive — `subagent` (≥60% of the turn's cost ran on
sidechains — a clear majority, not a bare one, since the four token categories
already split the bill four ways), `cache-churn` (≥50% cache write: a healthy
turn writes the prefix once and reads it back, so a write-dominated bill means
the prefix kept changing, and the message counts the actual rewrites — so it
also needs one, by `ApiCall.cacheRewrite`; writing new content is the healthy shape),
`generation` (≥35% output: output is the priciest category per token but
normally a thin slice), and `long-context` (≥50% cache read **and** ≥6 calls —
cache-read dominance alone is the healthy shape and says nothing; it is the
repetition over one big context that costs). Rules are checked
most-specific-first, so a subagent burst is named as one rather than as the
cache churn it also is, and a turn with no dominant component returns
`undefined` rather than a "mixed" bucket — inventing a label for the ordinary
majority would bury the turns that have something to say. Its two inputs are
the `TurnPoint` fields `costSidechain` (the same bill split by *who* spent it
rather than by token type) and `cacheRewrites`. Render sites: web Turns rows
and the per-turn bar tooltip, the CLI turns-table `shape` column (with a legend
line carrying the evidence sentences a fixed-width column cannot), and the TUI
turns detail pane. The
analyzer also groups sidechain calls into
**`SessionAnalysis.sidechainBursts`** — one entry per chain, so "which subagent
burst cost $3" is answerable. How a burst is *named* depends on which of the
two subagent layouts the session used (see the session-tree note below). Under
the newer per-session `subagents/` layout every event carries an `agentId`, so
the chain is exact and `subagentType`/`spawnDepth` are read from that agent's
`.meta.json` (threaded in as `AnalyzeOptions.agentMeta`); a nested agent gets
its **own** burst, because the layout writes it as its own file. Under the
older inline layout the chain resolves by `parentUuid` (nested spawns fold into
their spawner) and `subagentType` is **best-effort**: a burst's root sidechain
user event repeats the Task prompt verbatim, so bursts join to main-chain
`Task`/`Agent` spawns by normalized prompt (each spawn consumed once, in
order), falling back to an order-zip only when nothing matched and the counts
align exactly; anything else stays unnamed rather than guessed — which is why
render sites keep the accurate `subagents` type list alongside the burst table
instead of replacing it. Exactly-attributed bursts are excluded from the
prompt-matching pass *and its counts*, so a session holding both layouts cannot
trip the order-zip and overwrite exact types with guesses.
`groupSidechainBursts()` is the one per-type rollup (label, fold, ordering) over
them, and `burstAttributionNote()` is the one predicate deciding which caveat a
render site prints — the answer is a property of the data, so claiming
"best-effort" over metadata-named rows would misdescribe them. Bursts are
**detail-mode only** (always empty in aggregate mode — the indexer's streaming
path never reads them and must not pay for the per-chain accumulators) and are
not flattened into the index.
Pricing's `maxInputTokens` (LiteLLM `max_input_tokens`, also in the bundled
snapshot; the pricing cache is format-versioned so pre-upgrade caches refresh)
flows through `resolveModel` into `ModelUsage.contextLimit` →
`ContextSeries.contextLimit` (suppressed when the peak exceeds it — a
bigger-window variant priced by the family heuristic), so both context charts
scale to the window and label "% of window" via the shared `pctOfLimit` (the
web draws the dashed limit line; the TUI braille chart takes the limit as its
ceiling). Compaction records carry the boundary event's `uuid`;
`compactionUsage()` filters every category through `dedupeCompactions()`
portfolio-wide, so a copied session file (or continuation edge case) never
counts one compaction twice — the `compactions` INT column stays a per-row
convenience that counts copies (schema v8 forces the rebuild that backfills uuids).
`ownCompactions()` (`compactions.ts`) decides which row a shared record counts for, and every
portfolio count reads it: the rollup and its project rows, the project list, and the ranked session
list. A record a continuation inherited gives way to the session it happened in.
Subagents compact too (`compact_boundary` with `isSidechain`): those compactions
are captured and counted but never marked on the main-chain context chart —
they compacted the subagent's own window. Continuation files copy the parent
session's final boundary at their start; the analyzer flags those `inherited`
(boundary before any API call). Schema v7 flattens compactions into the index:
the `compactions` INT column counts only a session's *own main-chain*
compactions (sidechain + inherited excluded, so one compaction never counts in
two rows), with full detail in `compactions_json`; `compactionUsage()` rolls up
portfolio pressure for `/api/analytics` and the web Tools view.

**Context tax and what-if repricing are the two cost-optimization rollups.**
*Context tax* is what a session pays before the user types: `analyze.ts`
records `SessionAnalysis.firstPromptTokens` — the prompt-side tokens (input +
cache-read + both cache-write TTLs) of the **first main-chain** API call, read
off the de-duplicated call so streamed continuation lines can't shift it, read **before** the `claimUsage`
check so a continuation file reports its real first call, never from a zero-token
error stub (`isEmptyCall()` in `pricing.ts`, which the context series and context
growth skip too), and
populated in aggregate mode like `promptChars`/`turnDepths`. Sidechains are
skipped (subagents have their own context window). It flattens to the
`first_prompt_tokens` INT column — NULL, not 0, when the session made no
main-chain call, since absent ≠ zero — and **schema v9** forces the rebuild
that fills it (the incremental indexer skips unchanged files, so v8 rows would
stay NULL forever). `contextTax()` groups by project and takes median / p90 /
mean through the same `percentile` helper as `costDistribution`; it is a
heuristic baseline, so keep the "continuation sessions and big opening pastes
inflate it — read the median" caveat at every render site.
*What-if repricing* (`whatIfRepricing()`) replays each model's actual token mix
at the current models' rates. The fold itself — alternative selection, all four
categories, both cache-write TTLs — is `repriceModelMixes()` in the **bun-free**
`session-insights.ts`; `whatIfRepricing()` only feeds it `modelTotals()` (the
same accumulator `spendByModel()` uses, so the two can't disagree), and prices
through the existing `computeCost`. The alternatives are always `WHATIF_MODELS`
(the current model of each family), on every surface: the user's own models once
made a session and the portfolio name different "cheapest" models. Both callers
also pass the mix per session and hour (`ModelMix.groups`): a group's average
prompt picks the long-prompt tier, a model already run is never offered to itself under
another spelling (`isSameModel()`: Bedrock, Vertex, dated, `[1m]`), and a model whose context window is smaller than
its largest single prompt (`maxPrompt`, stored as `session_usage.max_prompt`; no sum
or average can show it) is left out (`excluded`). A model with no known window is
kept and named (`unknownWindow`). `whatIfNotes()` words both and prints beside the caveat.
It is a **rate comparison only**: a different model would produce
different tokens, and quality is not priced in — that caveat is the exported
`WHATIF_CAVEAT` in `stats-types.ts`, mandatory wherever it renders. Both ride
on `/api/analytics` (memoized on the same fingerprint), both are sections of
`cc-analyzer stats` (and its `--json`), the web Insights view renders both as
tables, and the TUI Insights header carries them as two summary lines computed
at the screen boundary.

**Session-scoped insights share the portfolio's folds.** `session-insights.ts`
(bun-free) is the per-session half of the cost-optimization story:
`sessionWhatIf(analysis, pricing)` runs the *same* `repriceModelMixes`
fold as the portfolio, and `sessionOutcomes(analysis)` derives the
cost-per-outcome ratios (per turn / per file touched / per test run / per
active hour — a ratio is **absent, not $0**, when its denominator is zero) with
the exported `OUTCOME_CAVEAT` ("activity, not value") printed verbatim at every
render site; `outcomeRows()` is the one label/order/skip-undefined row
derivation all three renderers print, and signed dollar deltas go through
`formatSignedUSD` (format-shared) so "saving vs overspend" reads identically
everywhere. `sessionCostRank(db, id)` in `stats.ts` places one session's cost
among the indexed sessions: the percentile is the share costing **strictly
less** (NULL costs read as $0), so a tied-cheapest session is p0, never p100;
portfolio + same-project cohorts fold in ONE table scan; ids resolve through
`sessionRowById` in `queries.ts` — the same rule the web routes use, so
the session route and its rank can never resolve different rows — and
un-indexed sessions return undefined. `insights.indexed` carries what lists count for
the session, and `indexedCostNote()` says on the page why that differs from its own
cost. Cohort sizes ride along and render
sites hide the rank below `MIN_RANK_COHORT` (stats-types) sessions — "p50 of
2 sessions" is noise. Surfaces: `cc-analyzer analyze`
appends "Cost per outcome", "What-if repricing" (the what-if is computed in
`cmdAnalyze` and passed in — the renderer never sees the pricing table), and a
"Subagent bursts" table (plus the accurate `Subagents:` type list, which the
best-effort burst join must never replace); `GET /api/sessions/:id` returns
the analysis plus an `insights` sibling (`{ whatIf, rank }` — computed
server-side because pricing and the index live there, in the same handler so a
huge session parses once; the rank memoizes per session id on the index
fingerprint); the SPA derives outcomes client-side from the same payload
(`sessionOutcomes` is bun-free) and renders rank/what-if from `insights`,
guarding `insights === undefined`; the TUI computes its what-if at the screen
boundary from its `pricing` prop. TUI caveat lines render verbatim and wrap —
never `truncate()` a mandatory caveat.

**Setup audit is the one surface that reads config, not transcripts.**
`inventory.ts` (`node:fs`, read-only, never throws) scans **each** configured
Claude root — `scanInventory(root)` per root, folded by `scanInventories()`
(see the Claude-roots note below) — for `settings.json` (permission rule counts, hook events, a pinned
`model`, any `mcpServers`), `skills/<name>/SKILL.md`, `agents/<name>.md`, and a
best-effort walk of `plugins/` (plugins that `settings.json` `enabledPlugins` switches off are marked `disabled` and draw no findings; subagents are named by their front-matter `name:`, subfolders included) — a dir counts as a plugin when it declares
`.claude-plugin/plugin.json` or ships `skills`/`agents`/`commands`, and its own
skills/agents/MCP servers are recorded against it (servers from the plugin's own
`.mcp.json` or a manifest `mcpServers` field, inline or by path; they stay on
`PluginEntry` and are never merged into `SetupInventory.mcpServers`, which
describes what the *user* configured; when `plugins/installed_plugins.json` carries a `plugins` map it is the sole authority for what is installed — each `name@marketplace` record's `installPath` is scanned and merely-cloned `marketplaces/*` are ignored, while the directory walk, which now descends into `cache/`, is only the fallback for an absent or malformed file) — plus that root's `.claude.json`, read
from **both** the sibling `<root>.json` of a default install and
`<root>/.claude.json` where Claude Code keeps it once the dir has been
relocated: its top-level `mcpServers` are global, `projects.<path>.mcpServers`
are project-scoped. Every read is wrapped; a missing dir or malformed JSON
shrinks the inventory instead of throwing, because this is user-editable config
whose shape moves between Claude Code releases. `setup-audit.ts` is the
**bun-free** half (the SPA imports its types): `buildSetupAudit(inventory,
usage, today)` — `today` is a parameter, never `Date.now()` — folds
`analyticsRollup`'s `skills`/`subagents`/`tools` against the inventory and
emits `session-diagnostics`-shaped findings: `unused-mcp-server` and
`error-prone-skill` (≥25% errors over ≥5 invocations) as warnings,
`unused-skill`, `unused-agent`, `unused-plugin`, `stale-skill` (≥30 days), and
`missing-but-used` as info. A skill the user ran as `/name` (`rollup.slashCommands`)
counts as *used* and never as an invocation with cost. **One classifier answers every name question**:
`attribute(observed, item, owners, userNames)` in `setup-audit.ts` — findings
ask it loosely (anything but `"none"` counts as used, because a loose match is
a false negative, which beats accusing a daily-driver skill of being unused),
the per-plugin numbers ask it strictly (`"owned"` only). A plugin skill may be
invoked qualified (`plugin:skill`) or bare, so either form counts as used, but
an observed **bare** row is owned by the user's own same-named skill when there
is one: the plugin's copy is shadowed, so one erroring `deploy` row reports one
`error-prone-skill` finding (the user's), not one per installed copy. **Usage also rolls up per plugin**:
`buildPluginUsage(inventory, usage)` folds one level higher into a
`PluginUsageRow` per plugin (skills/agents/MCP servers used of shipped,
invocations, subagent sessions — an upper bound, since the rollup only has
per-name counts — turn-scoped `attributedTurns`/`attributedCost` summed over its
skills, and the latest last-used day), sorted by cost then invocations. Here
**usedness stays loose but the numbers are attributed strictly**, because a
loose match on a number is not silence but invention: a qualified row
(`toolkit:fmt`) counts for the plugin it names; a bare row (`fmt`) counts only
when unambiguous — no user-installed skill of that name AND exactly one plugin
shipping it — which is what still sums one skill's two index rows (bare `fmt` +
qualified `toolkit:fmt`) into one plugin row; a bare name shared by two plugins
counts as *used* for each (one of them did run it) but is summed into neither;
and a bare name that is also a user skill is shadowed, counting for no plugin at
all, so that plugin stays eligible for `unused-plugin`. `deadPlugins` keys off
the loose usedness side. The cost is the per-skill turn-scoped attribution, so
`SKILL_COST_CAVEAT` prints at every render site. It rides on
`SetupAudit.plugins`, which is why the CLI `--json` and `/api/audit` carry it for
free. `unused-plugin` fires when *nothing* a plugin ships was used, and it
**replaces** its components' `unused-skill`/`unused-agent` findings (one finding
per dead plugin, not N — the skill/agent loops skip items whose source plugin is
dead); a plugin with nothing discoverable never fires it, since "all zero
components unused" is vacuously true. The audit is machine-local and historical
(sessions can predate the setup; project-scoped items live outside the config
dir) — that caveat ships as the exported `SETUP_AUDIT_CAVEAT` so every render
site prints the same words. Surfaces: `cc-analyzer audit` (+`--json`,
`renderSetupAudit`), `GET /api/audit` (memoized on the index fingerprint plus
the local day; the inventory rescans with the payload), and the web Tools
view's Setup section. **No TUI screen** — the CLI and web cover it.

**Portfolio insights: one bun-free rules engine, one signal assembler.**
`portfolio-diagnostics.ts` generalizes the `session-diagnostics.ts` pattern
portfolio-wide: `buildPortfolioDiagnostics(signals)` folds a single plain-data
`PortfolioSignals` object (stats, rollup, cache summary/TTL/idle-buckets/
per-project waste, compactions, weekly error rate, context tax, what-if,
optional setup audit, parse coverage, thrash, corrections) into ranked `PortfolioDiagnostic[]`
findings — 17 named rules (codes in `PORTFOLIO_DIAGNOSTIC_CODES`), each with a
threshold-rationale comment, warnings before infos and dollar-backed findings first within a
severity; **not a score**. The module is **bun-free and pure** (no db/fs/
`Date.now()` — "today" lives inside the data); the bun-side
`assemblePortfolioSignals(db, pricing, opts?)` in `portfolio-signals.ts`
assembles the signals (including the audit's filesystem inventory scan unless
`{ audit: false }`, and reusing a caller's `{ rollup }` instead of re-scanning
when it has one) so the CLI `insights` command (`renderPortfolioInsights`,
explicit "healthy by every rule" line when nothing fires), `GET /api/insights`
(`diagnostics` field, memoized on fingerprint + local day like `/api/audit`),
and the TUI Insights header (compact glyph+title list, computed at the screen
boundary) all feed the rules identical inputs. The signals object is the
**whole** surface: `serve` memoizes one per `fingerprint():today` and serves
`/api/audit` out of its `audit` field while `/api/insights` reads its cache
summary/TTL/idle buckets, and the TUI Insights screen assembles one and reads
its cache summary, context tax, and what-if off it rather than recomputing
them — with **one carve-out both frontends share**: the ranked project
hit-list is re-queried at full width (`cacheWasteByProject(db,
MAX_PROJECT_ROWS)` — the constant lives in `stats-types.ts`), because the
signals' list is the rules' default top-50 slice while the screen filters
client-side, and a top-N slice would make a low-waste project unreachable by
the filter box. The TUI `App` additionally assembles a second, `audit:
false` signal set at startup to scope diagnostics per project for the
projects-list preview (no project-scoped rule *fires* on the audit — it only
enriches one action string), and joins the same full-width waste query by
project id so the preview can show cache verdict/waste for any project, not
just the top slice. Both that App-level set and the Insights screen's signals assemble after the first paint (a loading frame, then a `setTimeout(0)` effect), since the audit's inventory scan would otherwise freeze the first render. None of the rules use the
correlational cost rollups (skill / permission-mode / branch cost); the idle-cache rule carries its
"correlational, not causal" caveat in the finding text. Two rule details are
easy to regress: `error-rate-rising` **zero-fills gap weeks** (a quiet week is a
real week of zero calls, so "last 4 weeks" never spans a longer period) and
drops the newest week **only when it is the current one** — `PortfolioSignals.today`
(falling back to `audit.today`, then to dropping the newest) says which. And the
per-session `idle-cache-rewrite`, `model-switch-cache-rewrite` and `sustained-cache-rewrite` read
`SessionAnalysis.cacheWaste`, the figures the index stores, so a session page and
Insights cannot disagree (see *Cache waste is per call* below); `repeated-file-reads` is triggered by per-chain redundant
reads (`rereadFiles`), never by session-wide counts alone, which are evidence
only. Turn depth counts main-chain calls refused by `claimUsage` too.

**Cache waste is per call, and spend is dated per call.** A session-wide read:write
ratio cannot see a rewrite, because later reads hide it. `cache-rewrites.ts`
(bun-free) keeps, per chain and per model + speed, what the last call left cached
(`read + written`, exact on real transcripts); a call that reads less and writes it
again is a *rewrite*, costing the write minus a read. Its cause is *idle* only when the
chain itself paused for the TTL the prefix was written with, and *switched* when that
time went to another model or speed. A call is compared with the call it continues from
(`parentUuid`, through a bounded map of recent events, so streaming stays constant-memory):
after a rewind that is the branch point, and an unknown parent is never taken for a
branch. A chain's first write, new tokens, the write after a
compaction (or `microcompact_boundary`), a first write on another model and new
content after a rewind are not rewrites; keep it that way, or healthy sessions raise alarms. Waste =
rewrites + the *other* writes nothing read back, never both for one token.
`cacheVerdict()` takes the row, not the ratio, so nothing with a rewrite per session
reads "efficient", and under `CACHE_VERDICT_MIN_WRITE_COST` ($0.50 of cache writes) the answer is
"unrated": one short session proves nothing. `CACHE_WASTE_NOTE` calls it an estimate; keep it so.
The analyzer also splits usage by local hour and model (`usageByHour`), after the
claim check, into `session_usage` (schema v25; v26 adds `max_prompt`). **Every** series or period figure for
spend, tokens, cache, models or session counts reads it through `USAGE` in `stats.ts`,
never `sessions.day`: its sums equal the row's totals (undated calls take the event
before them, then the session's first dated one, then the file's mtime). A session
counts as active on every day it has a row, plus its start day; use
`COUNT(DISTINCT path)`, `DayRow.repeat` and `seriesTotal()` so a wider bucket counts it
once. Its rows are keyed by transcript `path` alone, and `USAGE` joins `sessions` for
the project and the root columns, so re-grouping a row never touches them; a row and its
days are written and deleted in one transaction (`usageMismatches()` in
`test/helpers/sessions.ts` checks this after every archive and ledger-fuzz run). Activity (turns, tools, corrections, skills, active time) stays on the start day,
and `ATTRIBUTION_NOTE` prints wherever the two meet.

**The weekly digest is the one period-scoped surface.** Same two-layer split as
the insights engine: bun-free `digest.ts` (shapes, period math on the shared
`weekOf`/`shiftDay`, `digestDelta`, and `buildDigestMarkdown`) plus bun-side
`digest-signals.ts` (`buildWeeklyDigest(db, pricing, { week?, today?, audit? })`).
The default period is the **last complete ISO week** — a half-finished current
week would always read as a decline — and `--week YYYY-MM-DD` / `?week=` picks
the week containing any day (`isDayString` guards both). Spend, tokens, cache,
models, projects and session counts are dated by API call, activity by the session's
start day; `ATTRIBUTION_NOTE` ships in the rendered footer, not just the docs. The digest owns **no query of its own** beyond its headline totals: the
period-scoped rollups it needs already exist and take an optional `DayRange`
(`analyticsRollup(db, projectId?, period?)` — the same single scan;
`cacheSummary(db, period?)` — so `DigestCache` is literally `CacheSummary`;
`spendByProject(db, limit, period?)` — the same project ranking `stats` shows),
the model mix is `modelTotals(db, projectId?, period?)`, and the headline's
token sums reuse the exported `IO_TOKENS` / `CACHE_TOKENS` expressions. So a
digest number and an analytics number for the same span cannot disagree. Each
takes two calls per period (current + prior) by choice: a CASE-bucketed
single-pass query would save one scan and cost the reader the plain reading.
Deltas are null-safe (`share: null` against an empty prior period → render "none
the week before", never "new": the project may be old). The embedded `insights` are deliberately **not** period-scoped: they are
`buildPortfolioDiagnostics` over the whole portfolio (current state), because one
week rarely fires those conservative thresholds honestly — every render site says
so. A zero-session period is **not** an error; an empty index is (exit 1, like
`stats`/`insights`), and an empty period names the newest week with usage
(`newestDay`). `isPeriodInProgress()` puts a note on a week that is not over, and
`futureWeekError()` refuses one that has not begun (CLI exit 2, API 400). The project
table is the top five of **both** periods plus an `otherProjects` row, so its costs
and changes add up to the headline. The model table is the **union** of both periods' models
(ranked by the larger of the two costs), so a model the user stopped running —
the whole point of a weekly read — still shows, with 0 calls against its prior
cost. Surfaces: `cc-analyzer report [--week] [--md|--json] [--redact]`
(`renderWeeklyDigest`; `--md` prints `buildDigestMarkdown` to stdout — no file
writes; `--md` and `--json` are mutually exclusive and a valueless/flag-shaped
`--week` both exit 2), `GET /api/report?week=` (the period is resolved *before*
the memo, so each ISO week gets its own `report:<start>` slot keyed
`fingerprint():today` like `/api/audit` — two days of one week share an entry
and an old week can't evict the default one; the slot name is the one memo
keyspace a client can enumerate, so it is capped at the most recent
`MAX_REPORT_SLOTS` weeks. `costBasis` is read at the route boundary and passed
in through `WeeklyDigestOptions.costBasis` — the core builder never touches
`prefs.ts` — and rides in the memo *key* rather than being patched over a
cached digest, since it is baked into the framing sentence and the copied
markdown. `?insights=0` builds the digest with an empty snapshot for callers
that render none of it, on its own slot; otherwise the snapshot is injected via
`WeeklyDigestOptions.insights` from the same per-`fingerprint():today` memo
`/api/insights` reads, so the two routes assemble those signals once between
them; the CLI keeps assembling its own), and the web Dashboard's Weekly digest card, whose
"copy as markdown" button imports the same bun-free `buildDigestMarkdown`
instead of adding an endpoint (the card itself fetches `insights=0` and pays
for the full report only on the first copy per week, form (Full/Redacted) and cost basis; the
`week` hash param picks the week, and the copy is always of the week on screen; it refetches when
the cost basis flips, and prints `CORRECTION_CAVEAT` beside its correction
share).
No TUI screen — the CLI and web cover it, and TUI Trends already charts burn.
`SKILL_COST_CAVEAT`, `CORRECTION_CAVEAT`, and the cost-framing sentence print
verbatim wherever their numbers appear.

**Project-scoped charts.** `spendByDay`, `modelMixByDay`, `sessionScatter`,
`costDistribution`, `hotFiles` take an optional `projectId`;
`turnDepthStats()` is their standalone per-project counterpart, and all the
JSON-blob series are built on the same row-fold helpers `analyticsRollup` uses
(so portfolio and project surfaces cannot disagree). `projectTrends()` bundles the six chart series — hot files
stay on `/api/projects/:id/files` — for `/api/projects/:id/trends`, folding the
two JSON-blob series (tools, turn depth) in one pass over the
project's rows while the SQL aggregates stay in SQLite. The web project page
renders it via the shared chart components in `web/src/trend-charts.tsx` (also
used by the Trends page); the TUI project preview renders
`projectPreviewStats()` (weekly burn sparkline + distribution ramps), computed
at the screen boundary in `ProjectsView` and passed in as plain props — plus a
cache-efficiency line (verdict/ratio/waste) and a project-scoped findings
line, joined from App-level maps (see the portfolio-insights note) — TUI
presentation components never touch the database.

**Chart density is a shared policy, and a chart's bucketing must match where
its signal lives.** Two rules, both learned the hard way.

*Fit the bucketing to the space.* `fitGranularity(dayCount, slots)` in
`stats-types.ts` picks the finest day/week/month bucketing whose bucket count
still fits `slots`, and both frontends use it for a burn chart's **default**
(never its ceiling — an explicit choice always wins). Each converts its own
medium into slots: the TUI passes terminal columns straight in (a braille
column IS the mark), the web divides its **measured** width by
`MIN_PX_PER_POINT`. The web side must measure (`useRenderedWidth`, a
`ResizeObserver` in `trend-charts.tsx`) rather than divide `CHART_W`: viewBox
units are not pixels, every chart is `width: 100%`, and sizing off the viewBox
under-buckets worst on the narrowest screens. It also cannot ride in as
`useHashParam`'s fallback, which is captured once by `useState(read)` — the URL
carries an explicit `"auto"` instead, and the fit is derived on every render.
`MIN_PX_PER_POINT` is 8 because the line charts draw an `r={3.5}` dot per
point; a smaller value looks defensible and is not, since at 3 it admitted 265
daily points into a 795px chart with every dot overlapping the next two.

*A time axis is a calendar.* `spendByDay` and friends carry only days that had
sessions. `bucketSeries` and `fillDailyGaps` (over `calendarDays`, all in
`stats-types.ts`) fill the quiet days, weeks and months in between with zeros, so
the axis is proportional to time and "/day avg" divides by calendar days. Fill a
**quantity** with zero, never a **rate**: a week without tool calls has no error
rate, so the web line charts take `null` there and lift the pen. The density fit
counts the filled days.

*Chart text and strokes are sized in rendered pixels.* `useChartFrame` (web)
returns the measured viewBox-units-per-pixel `scale`; every `YAxis` label and
timeline lane multiplies by it, because text in fixed viewBox units shrank to
4px on a phone. Series marks are memoized apart from the hovered mark, so a
pointer move never redraws thousands of points.

*Bucket by where the signal lives.* `brailleChart`'s `bucket` parameter is
`"max"` by default, which is right for a quantity — a spend spike must survive
downsampling. It is exactly wrong for a **rate**, where the DIPS are the
signal: the best call in a downsampled column is ~100% however bad its
neighbours were, so a 98% cache-hit series painted a solid block at *every*
chart height. Height was never the fix; `"min"` is, and the render site says
so on screen ("worst call per column") rather than leaving the aggregation
implied.

**Cost is derived, not stored.** Sessions record token counts but no cost.
`pricing.ts` computes cost as tokens × per-model rates, pricing the four token
categories separately: input, output, cache-write (5m and 1h TTL), and cache-read.
Cache accounting is where most real spend hides. The deprecated pre-computed
`costUSD` field some old JSONL files carry is **deliberately never read**
(equivalent to ccusage's `--mode calculate`), so every dollar is derived one
way; and local JSONL is not a bill — other machines, claude.ai, and non-CLI
API use never appear in it. Every call goes through
`priceCall()` (model, long-prompt tier, fast mode, quality). `resolveModel()`
tries the id as written, then the same model under another spelling
(`parseClaudeId()` reduces date, `latest`, `@date`, Bedrock revision, and `[1m]`
to family + version), and only then **borrows** the nearest version of the
family that is not newer (newest only for an id newer than everything known, or
one without a version). Any family the table knows can lend a price. A borrowed
price, including Anthropic's price for a Bedrock/Vertex id with no entry of its
own, flags the cost as `estimated`, but a **zero-token call never does** —
Claude Code writes `<synthetic>`-model error stubs with empty usage, and one $0
stub must not reclassify a session's real spend as heuristic. Calls not priced
exactly are kept per model and speed as `SessionAnalysis.pricingGaps`
(`pricing_gaps_json`), with their dollars in `estimated_cost`, so
`estimatedShare` counts estimated dollars and never whole sessions (print it with
`pctEstimated()`, which never rounds a real share to "0%"). `repricing.ts`
re-analyzes a row once `pricedBetterNow()` says one of its gaps resolves better,
inside `planScan()`, so `reindex()` and `index --check` agree; exactly priced rows
keep their price until `--rebuild`. An
`unpriced` gap counts as $0, which no share of cost can show, so every headline
cost prints `unpricedNote()` (`cost-framing.ts`) and the `unpriced-model` rule
warns. Models with a long-prompt tier carry `longContext: { threshold, rates }`,
read from LiteLLM's `*_above_<N>k_tokens` fields with the threshold taken from
the field name (100K for Haiku 5.5; missing companions fall back to Anthropic's
published multipliers — output 1.5×, cache write 1.25×/2× and read 0.1× of the
tier input rate): `effectivePricing()` switches the **whole request** to those
rates when one call's prompt side (`promptTokens()` — input + cache read +
both cache writes, the same sum `firstPromptTokens` records) exceeds the
threshold. The tier is decided per de-duplicated call, never on aggregates;
what-if repricing only has aggregates, so it lets the mix's *average* prompt
decide. A call with `usage.speed === "fast"` bills every base rate times the
model's fast multiplier: LiteLLM's `provider_specific_entry.fast`, else
`DOCUMENTED_FAST_MULTIPLIERS`, else the standard rate flagged estimated. Never
guess a factor. Web searches ($10 per 1,000) and US-only inference (1.1×) are
documented as **not** priced. The pricing cache is format-versioned
(`CACHE_FORMAT_VERSION`, v4 brought `longContext` and `fastMultiplier`), so
pre-upgrade caches refresh instead of serving entries without them. A failed
refresh is not retried for an hour (`pricing-retry` in the state dir; `pricing
update` always tries). Pricing comes from LiteLLM
(remote, in `pricing-source.ts`), cached in the state dir, with `bundled-pricing.json`
layered **underneath** every source (`{...bundled, ...remote}`, applied to cached
tables too, while the cache file stores only what the source said), so ids LiteLLM
has since dropped keep their bundled prices instead of silently pricing at $0; a
failed cache write never discards a freshly fetched table. **`PRICE_CORRECTIONS` (in `pricing.ts`) is the one place the
source is overruled**: cc-analyzer exists to be reconciled against `claude
/usage`, so where a published list price and the rate Claude Code actually bills
disagree, it follows Claude Code — otherwise every comparison a user makes is
off by the spread with nothing on screen to explain it. Each correction is
**conditional on the stale value it corrects** (`when`), so it stops applying
the moment the source catches up or the price moves again — a correction that
fired unconditionally would pin a rate that outlived its own reason and nobody
would notice. `correctPricing()` runs at the single `loadPricing()` boundary
every source path passes through (remote, cache, bundled alike) and *after* the
cache write, so the cache stores what the source said and edits to the list take
effect without invalidating anyone's cache; it is pure and idempotent, and takes
an optional corrections list so the mechanism stays covered while the live list
is empty. That list is **currently empty**: its one entry (`claude-sonnet-5`,
forced to $3/$15 while LiteLLM published the $2/$10 introductory rate) was
removed on 2026-10-03, when Claude Code 2.1.288's embedded catalog
(`tier_2_10`) and a controlled `claude -p` probe agreed on $2/$10 — the source
and the bill had converged, so the correction could only overstate Sonnet 5 by
1.5×. **Schema v20** forces the rebuild that recomputes the rows indexed under
the forced rate. `bundled-pricing.json` is refreshed against live LiteLLM (every
bare `anthropic`-provider `claude-*` entry, plus the historical ids LiteLLM has
since dropped, so offline pricing of old sessions does not regress).

**A session's transcript cost is a floor, and the gap to `total_cost_usd` is not
ours to close.** On long real sessions Claude Code's own figure runs 7-9% higher
(measured: $790.87 vs $736.97, $450.97 vs $416.58). It is **not** a rate
difference — Claude Code's embedded catalog prices `claude-opus-5` at
`tier_5_25` (5 / 25 / 6.25 / 10 / 0.5), byte-identical to LiteLLM's, readable
with `strings` over `~/.local/share/claude/versions/<v>`. It is **not** a
long-context tier: that catalog carries **no** >200K premium even for models
marked `native_1m`, so `effectivePricing()` correctly never fires for Opus 5,
and synthesizing one would have added $646 where $54 was missing. And it is
**not** a token-count difference — de-duping by bare `message.id` across the
session tree reproduces the indexed tokens and cost exactly, and
`usage.iterations[]` sums to the top-level usage. The cause is that Claude Code
charges 33 internal `querySource`s (session titling, `away_summary`, `compact`,
`tool_use_summary_generation`, `auto_mode*`, `agent_*`, `hook_prompt`, …) plus
credited stream retries to the session ledger, and **none of them write an
assistant event** — the proof is that transcripts of sessions with hundreds of
generated titles contain zero Haiku calls. The data is not in `~/.claude`, so
never add a correction factor or a fudge multiplier; the overhead scales with
prompt/tool/hook count rather than tokens, so no single factor would be right
anyway. Full write-up, including the re-verification commands, in
`wiki/2.2-cost-and-pricing.md` (the docs site's `site/docs/` copy is generated from `wiki/` by `site/scripts/sync-wiki.ts` and git-ignored, so it is never edited or cited directly).

A dollar figure is always computed the same way regardless of
how the user pays — `computeCost()` has no notion of billing plan. `cost-framing.ts`
(bun-free, imported by the SPA) is the display-only layer on top: the `CostBasis`
preference (`"api" | "subscription"`, persisted by `prefs.ts` under `<stateDir>/prefs.json`
the same tolerant pattern as `telemetry.ts`, default `"api"`) never changes a computed
number, only its wording — `"api"` reads the number as a bill, `"subscription"` (for
flat-plan Pro/Max users) frames the identical number as API-equivalent value via one
canonical sentence, `costFramingNote()`, rendered verbatim wherever it appears. Set with
`cc-analyzer cost-basis api|subscription`, or, for web-only users, the `Seg` toggle on the
web Dashboard hero — `GET`/`PUT` (`POST` accepted too) `/api/prefs` in `src/web/api.ts`,
the API's only write route, which persists only to `<stateDir>/prefs.json` and never
touches `~/.claude`; the SPA calls it then refetches what is on screen, no reload.
Read at each surface's presentation boundary (CLI `cmdStats` and `cmdAnalyze`, the TUI `App` component, and
a `costBasis` field merged into `/api/stats` at the route level, read fresh per request
rather than memoized with the rest of the payload) so flipping it — from either surface —
never requires a reindex. **Labels follow it as well**: a heading or label that would say "spend"
takes its word from `costWords()` ("Spend by month" / "Usage by month") on every surface, while a
column of dollars is "Cost" in both bases; `test/web/money-words.test.ts` fails on a literal.
**Findings follow the basis too**: `buildPortfolioDiagnostics(signals,
costBasis)` takes it as data and words money through `costWords()` in `cost-framing.ts`, so under
`"subscription"` no title, evidence or action says saved, paid or spent (a test runs every rule
against a banned-phrase list). The payload therefore embeds the basis: `/api/insights` and
`/api/report` carry it in the memo *key*, and the SPA must not cache `insights` under a plain key.

**Every finding leads to its evidence.** `PortfolioDiagnostic.evidenceTargets` is plain data
(`session-signals.ts`, bun-free): either `{ kind: "sessions", signal, …scope }`, the sessions ranked
by the number the rule cites, or `{ kind: "section", section }`. `sessionsBySignal()` in
`session-signal-query.ts` is the one ranking. Its totals must equal the rollup the finding quotes
(`session-signals.test.ts` compares each pair), so it reuses `stats.ts` expressions such as
`IO_TOKENS` and `idleBucketOf()`, and the indexed `cache_waste` column; the row cap never changes a total. `withTopSessions()` adds
the first three sessions at the frontend boundary, never inside a rule. The CLI prints them as
`cc-analyzer analyze <ref>`, the TUI opens them (`→` on Insights, `FindingsView`, where the text of a finding is never cut without
a mark: `↵` opens it as a scrolling page when the pane cannot hold it), and the web
links to `#/sessions?by=<signal>` (`/api/session-signals`) through `web/src/evidence-link.ts`. A new
rule needs a target, and a new signal a comparison in that test. A `from`/`to` scope selects by
start day, like the weekly error rate it comes from, and its label says "started". An
`activeFrom`/`activeTo` scope selects by **call day** ("API calls …"): it is what a day, week or
month of spend links to (`callDaysHref()`), and there cost, cache waste and subagent cost count only
the calls in range, so the list total equals the figure clicked. `redactDigest()`
drops the targets. Session findings (`session-diagnostics.ts`) take no cost basis, so their wording
must fit both (never "paid" or "spend").

**Some web accessibility rules live outside the components.** Every chart
tooltip (hover, pin, release) is decided by `nextTip` in `web/src/chart-pin.ts`,
which reads only the previous state: a touch tap delivers `pointerleave` and
`click` before React renders, so never decide from a rendered `hover`. A focused
control must not sit under a sticky bar: vertically by `scroll-padding-top`
(anything new and sticky needs it, and `.view-nav` goes static on short screens),
sideways by `keep-focus-visible.ts`, which only scrolls inner containers. A new
selected state, swatch, or colored cell also needs a line in the
`forced-colors` block of `styles.css`. `ChartData` holds a column for everything
its chart and tooltip show, so a new series or tooltip row needs one too. A cell
grid is one tab stop with arrow keys (`cell-grid.ts`), never one per cell. A
`.tablewrap` is a named tab stop only while it scrolls and holds nothing focusable
(`scroll-regions.ts` does this for every one; do not set `tabIndex` by hand). A
button that is working is `aria-disabled`, not `disabled`, which drops the focus.
Filter counts are announced only through `useFilterStatus` (`announce.tsx`), the
page's single live region. Back returns the focus through `scroll-history.ts` and
`focus-mark.ts`; arrowing through tabs replaces the entry its first step pushed.

**The web color theme is token-driven and its selection is browser-local.** The
SPA's palette is a single set of CSS custom properties in `web/src/styles.css`:
dark tokens on bare `:root`, a light override under `:root[data-theme="light"]`.
Every surface (charts included) reads the tokens, so a new color is added once
and both themes get it. Selection is the opposite of `costBasis`: theme follows
the *display*, not the data (dark on a laptop, light on a projector viewing the
same `serve`), so it lives in `localStorage`, never `prefs.json`, and there is
no API route. `web/src/theme.ts` owns the preference (`system`/`light`/`dark`,
pure `normalizeThemePref`/`resolveTheme` split from the DOM like `clipboard.ts`,
browser globals reached structurally so the module compiles under the DOM-free
root typecheck); the masthead `ThemeToggle` reads/writes it and a `matchMedia`
watcher keeps a `system` choice live. An inline `<head>` script in
`web/index.html` stamps the resolved concrete theme onto `<html data-theme>`
*before first paint* (no flash), which is why "system" is resolved to a concrete
light/dark value in JS and the CSS needs no `prefers-color-scheme` query. The
`"cc-theme"` storage key is duplicated as a literal in that inline script (it
cannot import `THEME_STORAGE_KEY`) — keep the two in sync. Small text on tinted surfaces uses `--signal-text`/`--teal-text`, which are
darker in the light theme to hold contrast (the brand `--signal`/`--teal` are for
fills and marks). History has one owner: `web/src/scroll-history.ts` makes every `pushState`/`replaceState` call and restores the scroll position on Back, Forward and reload (with the row counts "Show more" opened, which `useWindowed()` keeps in the entry's state; the transcript keeps a two-ended window there, `transcript-window.ts`, so a jump mounts one page starting at the target and never everything before it), `nextHash()` builds every hash a control writes, and `paramAddsHistory()` decides that section params (`tab`, `view`) push while filters and sorts replace. Session rows link through `link.sessionRow` (unique `ref` first, then `sessionId`), and `ApiError.message` is the server's own `{ error }` text. `useHashParam` keeps its `hashchange` subscription keyed on the param name alone (fallback/allowed ride in a ref): re-subscribing per render let the app router's synchronous re-render tear a listener down mid-dispatch, so in-page hash changes never reached it. The SPA's `useAsync` **keeps the previous data while
refetching** and aborts the superseded request, so a tab or filter change never
flashes empty; the router has a not-found route, a per-route `ErrorBoundary`
(keyed by route), and moves focus on navigation. Titles name the page's own session, project or tab:
views call `usePageTitle()`, and `page-title.ts` strips control characters and caps each part, since
the text comes from transcripts. Telemetry never reads the title. **An open page follows changes made
elsewhere** (`web/src/live.ts`): it asks the cheap `/api/live` (index fingerprint, last scan, cost
basis) on focus, on navigation and every 30 seconds while visible; a change drops `cache.ts` and
raises the epoch that every `useAsync` and `useProjects` refetches on, so views cannot disagree. A
failed background refetch keeps what is on screen and leaves its reason in `staleCause`; for a definite
404 the session and project pages say so above it (`GoneNotice`). The first answer after a failed `/api/live`
raises the epoch once, so a page with an error recovers when the server is back. The session page sends the
`version` it holds (`?have=`), so unchanged files are not parsed again: only rank, indexed figures and basis
come back. **Prices are part of both**: `serve` follows the cached price list (`watchCachedPricing()`, one
`stat` per request, never the network), and a hash of the table in use is in the session `version`, in the
live revision and in every memo key, so new prices reach an open page from a running or a restarted server,
while a refetched but equal list costs nothing.
The full `/api/index-status` comparison runs only
when the index was refreshed or its last answer is old. `useAsync` also takes an optional cache key (`web/src/cache.ts`: 60s TTL, one shared in-flight request, per-key invalidation) used for `analytics`; `prefs` is deliberately uncached because the cost basis can be flipped from the CLI while `serve` is open, and payloads that embed the cost basis or its framing sentence (`/api/stats`, `/api/report`, `/api/insights`) must never use a plain key. The TUI keeps its shell and `SessionDetailScreen` mounted (hidden, input inactive) under whatever covers them, so Esc returns to the same tab, cursor, sort, filter and finished Claude result. Four Ink traps there, all covered by `test/tui/app-flows.test.tsx` (which drives the whole `App`, not one screen): a box that is ever hidden must always state `display` as `"flex"` or `"none"`, because Ink treats a *removed* `display` as `none` and blanks the app; and a component that calls `useInput` must never be wrapped in `memo()`, which freezes its key handler at the first render; and a key handler that steps a cursor or an offset must read it through `useLive()` (`src/tui/useLive.ts`), because Ink delivers every key of one stdin read before React renders again, so stepping from the rendered value loses keys. Ink 8 draws a frame before it runs `useEffect` and before it measures content, so an effect that moves a cursor or an offset is a `useLayoutEffect`, and a jump to the end is stored as `"end"`, never as the length measured so far. The TUI opens a session by its transcript `path`, never by `session_id`, which a continuation or a copy repeats. Rows are truncated by terminal cell width (`src/tui/text.ts`), never by string length. The TUI's search resolves through `src/tui/sessionLookup.ts`: an exact id or path (`~`, pasted quotes, bare ids across roots) opens directly, other text lists `searchSessions` matches (title, id, project path or alias), and a failure states its reason. **What a search matches is decided once**, in `searchSessions()`: every word (`search-words.ts`, bun-free) must occur somewhere in the title, id, project path or alias, in any order, without the invisible joiners, and the web's own list filters read the same module (`matchesQuery()`), and `total` counts all matches while the rows are capped. It folds in JS, so `%`, `_` and quotes are ordinary characters, and a typed path that a project has, spaces included, is one word. A list that shows a capped answer narrows through the query again (`FilterableList`'s `search`), never through the rows it holds, or it would deny a match it was not given. The TUI polls `indexRevision()` (`useIndexRevision`), the same value `/api/live` and every memo key also build on, and reads its lists again when the rows changed; a scan that found nothing new only restates the freshness notice. Insights, Trends and Tools read again on `revision` and keep the old figures on screen until the new ones are there. **The key bar names only keys that do something now**: each view reports its own hints (`hints.ts`), from the same state its key handler reads, and a list reports through `activeList.ts` whether its filter takes `/` and `?`. Under `NO_COLOR`/`FORCE_COLOR=0` (`plain()` in `theme.ts`) `Text` drops colours and `tint()` border colours, so a new selected state needs `selection()` or a marker.

**Raw transcript archives are opt-in and Git-backed.** `archive.ts` copies each configured source root's complete session trees into a dedicated repository under `machines/<machine-id>/roots/<source-root-slug>/projects/...`; machine IDs are generated once under cc-analyzer's state directory. Each `archive run` also writes `machines/<id>/machine.json` (`{version, id, label, hostnames, roots}`; the optional `roots` maps each root slug to its original path, read tolerantly because older versions neither write nor keep it), and so does each `alias set|current|remove`, in the same commit as its alias file. Identity matters for **writing** the archive and for which project this computer's archived rows join, never for a total, and it is never guessed: `resolveArchiveMachine()` is **read-only** and returns `local` (valid state file) or `unidentified` (a throwaway id minted in memory, every archived machine as `candidates`, and a `suggestion` when exactly one records this hostname). It must never persist or auto-adopt: it runs on every identity-aware path, so persisting would make the first reader mint silently, and a hostname match is not identity (two computers can share a hostname and `rootSlug`, and a wrong adopt would file this computer's transcripts under another computer's id in permanent Git history). Only `archive machine adopt <id>` (refused when the entry's hostnames exclude this host, unless `--force`; unidentified entries stay adoptable) and `archive machine keep` (needs `--force` when a candidate records this host) write the id, plus a first `archive run` into a repository with no commits. `archive run` throws `ArchiveIdentityError` when unresolved and the repository has history (`archiveHasHistory()`: `git rev-parse HEAD`; "first run" is decided from the repo, never from the parsed machine list). `archive machine` warns through `warnIfUnresolvedMachine()` when candidates exist. Archive-during-index does not throw, whatever fails: it sets `ReindexResult.archiveSkipped` (or `archiveIncomplete` for skipped files), which `reindexWarnings()` prints from `index`, the TUI, and `serve`, because a skipped backup is lost for good once Claude Code's cleanup deletes the live file. **No total depends on identity**: `listArchiveRoots()` returns every machine's every root, and `dedupeSessions()` drops redundant copies per session (see the index section), so an unresolved identity changes no total. It does decide **project grouping**: a root under this computer's *recorded* id (a read-only lookup, never persisted) whose slug equals a configured live root's takes that live root's slug, so its rows carry the live project id and a project survives Claude Code's cleanup in one piece (`ClaudeRoot.projectRoot`, `archiveSlug`). Other computers' roots, and this one's while unidentified, keep `archive-<id>-<slug>` ids; `resolveArchivedProjectId()` and `findProject()` still accept such an id after a merge. `ClaudeRoot.name` (`<label>: <root tag>`) is what a person sees for an archived root. The remaining harm of a wrong identity is two computers writing into one machine directory. `listArchiveRoots()` and `listArchiveMachineEntries()` both filter `machines/` by `ARCHIVE_MACHINE_ID_PATTERN`: they must stay in sync, or a directory invisible to identity becomes a silent second set of rows. `writeMachineRecord()` never adds this host to a record naming only others. `copyIfChanged()` never replaces an archived file with a smaller live file that is a prefix of it (`fileCoveredBy`), and `archive run` reports such sessions as `notUpdated`; a diverged or grown source is still copied. Print full ids wherever a user may copy one. The label lives in prefs and is recorded on the next run. It initializes Git only in the explicitly configured archive path, commits changed snapshots locally, never pushes, and refuses to run when the repository has pre-existing uncommitted changes (untracked files included). The exception is what an interrupted run of its own leaves: additions and rewrites under `machines/<own id>/` are adopted and committed (`requireCleanRepository()`), but never a deletion, and never the own alias file, which may be a hand edit. One archive writer runs at a time per computer (`archive.lock` in the state dir). Machine commits ignore the user's signing and hooks, every git child goes through `runGit()`, which strips inherited `GIT_DIR`-style variables, and a `.gitattributes` (`* -text -filter ...`) keeps bytes exact under `core.autocrlf`, or a clone's copies would stop matching. A file that cannot be copied is reported in `ArchiveResult.failed` and the batch goes on. **An unavailable archive is an unreadable root, not an error** (`unavailableArchive()`: missing, empty, unlistable, or holding neither a machine directory nor a Git repository in which `machines/` was never committed, so a stray `.DS_Store` or `lost+found` on an unmounted drive's mount point, or a clone not checked out yet, never prunes a row; a damaged `.git` beside `machines/` still reads, only writes refuse it): `listArchiveRoots()` yields nothing, rows under `<repo>/machines/` are retained, aliases are rebuilt from the rows (`indexedAliases()`), and archive-during-index does not start a second repository where one was used before (`archivePathWasUsed()` over the `archiveUsedPaths` pref, which survives `unset` and is recorded by every successful run and every index that read the archive; where nothing is recorded, as after an upgrade, a stored machine id counts as "used before"). `archive run` and alias edits refuse there with `ArchiveMissingError` in `ensureRepository()`, before writing anything; only `archive run --new` (`startNew`) creates a new one, and only in an absent or empty folder: it never writes beside files that are not ours. `missingArchive()` classifies what is at the path (`gone`, `strays`, `incomplete`) and every message takes its advice from there, so none names a command that fails in that state. When rows of an archive do go and no other copy is left, `ReindexResult.archivedSessionsDropped` makes `reindexWarnings()` say so. `unavailableArchiveWarning()` says "kept" only when `holdsArchiveRows()` finds something to keep (`archiveRowsKept` on `ReindexResult`/`IndexStatus`): a schema bump empties the index. `archive unset` is the deliberate removal. Aliases are per computer, so they cannot conflict in Git: every write, alias edits included, lands only under the writer's own `machines/<id>/`. `alias set|current|remove` need a recorded identity (checked before `ensureRepository`, so a failed edit on a fresh path leaves no repository behind), refuse a dirty repository, and write nothing and commit nothing when the effective alias is unchanged. Each file is `machines/<id>/project-aliases.json` (version 2, sorted, entries `{label, updatedAt}` or `{removed: true, updatedAt}`; a removal is a tombstone so it wins over older labels). `readAliasSources()` is strict: an invalid file, an entry with both or neither form, or an `updatedAt` above `MAX_ALIAS_UPDATED_AT` (2200-01-01, a fixed constant so every computer applies the same rule) throws, naming the owning machine id and the recovery (`git checkout --` for a local uncommitted edit, otherwise fix or revert on the writing computer, commit, pull), because reading around a bad file would silently move sessions between projects. The legacy root `project-aliases.json` (version 1) is read as `updatedAt: 0` and is never rewritten or deleted. `mergeAliasSources()` is a pure, order-independent fold per normalized path: greatest `updatedAt` wins, ties go to the greater machine id, the legacy file loses every tie, and a winning tombstone means no alias; `effectiveAliasMap()` drops tombstones and `readProjectAliases()` still returns `{ byPath }`. A new stamp is `max(Date.now(), highest known updatedAt for the path + 1)`, so an edit beats everything this computer can see even with a slow clock; the writer refuses to stamp above the ceiling, naming the file that holds the maximal entry, before writing anything, since one entry near `Number.MAX_SAFE_INTEGER` would make the file unreadable everywhere. Genuinely concurrent edits under skewed clocks can still resolve either way, but identically on every computer. Mixed fleets: an older cc-analyzer sees only the root file, and its rewrite of that file is out-voted by any per-machine entry for the same path, so nothing is lost but the old value stops counting; update every computer before editing aliases from more than one. Alias changes re-analyze only the rows whose project label moved: `aliasNeedsReindex()` in `project-aliases.ts` compares each row's stored `project_alias` with the current map, and both `reindex()` and `inspectIndexStatus()` call it so `index --check` never reports work the indexer skips. `archive index on` opts ordinary reindexing into copying first; otherwise archiving is explicit. Configured archive roots are included in ordinary discovery/indexing. They contain sensitive raw JSONL, are not encrypted, and Git history retains prior versions. `ensureRepository` refuses an archive path that sits inside another Git repository (`git rev-parse --show-toplevel` must equal the archive path), and `copyIfChanged` refuses to write through a symlinked destination component (`assertNoSymlinks`), reporting those files in `ArchiveResult.refused`; `machine.json` and alias writes refuse the same way. Never make the archive a subdirectory of `~/.claude`, sync SQLite, or imply that deleting a working-tree file removes its history.

**The index is a disposable cache.** `cc-analyzer index` scans every session, analyzes
it, and upserts a flattened row into SQLite (`bun:sqlite`) at
`~/.config/cc-analyzer/index.db`. It's **incremental** — files unchanged by (size,
mtime) are skipped, deleted files are pruned (root-scoped — see the Claude-roots
note below) — and safe to delete and rebuild. The
TUI and `serve` build an empty index automatically; `serve --refresh` requests an
incremental refresh. Every successful scan persists `last_scan_at`, while
`index --check` and the CLI/TUI/web freshness surfaces compare source (path, size,
mtime) metadata with indexed rows without parsing session content.
**Two processes may index at once.** `reindex()` holds `<index>.lock` to spare the second a wasted
analysis, but the guarantee is the `generation` value in `meta`: read before the plan (`scanOnce`),
compared and bumped inside the `BEGIN IMMEDIATE` write transaction, and a mismatch throws the pass
away and plans again. Any other code that writes `sessions` or `usage_keys` must call
`bumpGeneration()` in its transaction. `openDb()` sets `busy_timeout` first, migrates in one immediate
transaction, and moves a damaged index to `index.db.corrupt` (never on `SQLITE_BUSY`). Damage past the
first pages only shows in a query: `cmdIndex` then calls `replaceIfDamaged()` and indexes once more
(`index --rebuild` calls it up front), which moves the file only after `PRAGMA integrity_check`
confirms the damage under `<index>.lock`. A lock, disk, or permission error never counts as damage.
Every other command prints `indexErrorMessage()`, which names the file and the way out. Never open and
close a plain descriptor on a live SQLite file: that drops this process's POSIX locks on it.
`planScan()` in `index-status.ts` is the one reading of roots, rows, aliases, and plan that `reindex()`
and `inspectIndexStatus()` share. Failed sessions and unreadable paths ride on `ReindexResult`, and
every frontend prints `reindexWarnings()`.
**One bad file never stops the others.** The analyzer reads every counter through `countOf()` and every
name or id through `nameOf()` (`events.ts`): a negative, non-finite or impossible count is 0, a value of
another type is missing, and unpaired surrogates become U+FFFD as they do in SQLite, so the live and the
indexed numbers agree. Each file is written in its own savepoint; a row SQLite refuses
(`isRowRejection()`, never a full disk or a lock) goes to `failed` and is treated exactly like a failed
analysis. If it had denied another file a call, the pass is redone without it (`RowsRejectedError`).
A row covers the session's **whole tree**: `reindex()` analyzes the parent
transcript merged with its subagent transcripts, and subagent files never become
rows of their own. **Schema v17** forces the rebuild that backfills that spend
across all history — the incremental path skips unchanged files, so v16 rows
would otherwise keep reporting zero subagent cost forever (the same reasoning
behind v9 and v10).
**Indexed cost counts each real API call once, across files** (schema v16): a
continuation/copied session file repeats its parent's assistant entries, so
`reindex()` threads `claimUsage` into the analyzer — each de-duplicated call's
identity (bare `message.id`, falling back to the composite key) is claimed in
the `usage_keys` table (`key PRIMARY KEY, path`) by the file that first counted
it, and a call another file owns is skipped in this row. Prior runs' claims are
read from the table; the current run's live in an in-memory map checked
synchronously, so concurrently-streamed files can't both count one call.
Files are analyzed oldest-mtime-first so the parent, not the copy, usually
wins — *attribution* (which row carries a shared call) is best-effort under
concurrency, but *totals* are single-counted regardless. A re-analyzed file's
claims are replaced by its new run's; a failed analysis keeps its old row and
claims (on a `--rebuild` those claims were cleared first: see the unreadable-file case below). A prior claim held by a different file blocks the call **unless that
holder's row is pruned in the same run**, in which case its claims are free for
the surviving copies. A holder being re-analyzed keeps its claim while it runs,
because the re-analysis can fail (an unreadable file) and leave the old row
still counting the call; handing the call to a second row would count it twice.
A call the holder sheds on a successful re-analysis is taken up by the other
copies of its session on the next run (see *Archive copies* below), so the
ledger can be briefly short, never doubled. The one exception is a `--rebuild` while a
file cannot be read: the rebuild clears the claims of every file it re-analyzes, but the
failed file keeps its old row and its old call count, so the other copies re-claim those
calls and `SUM(api_calls)` exceeds the claims until the file reads again. The session is
owed a re-analysis (`reanalyze_keys`), so the first run that can read the file settles it
with no manual step, and `index --check` reports the index as stale in the meantime.
`test/core/archive-ledger-fuzz.test.ts` is a seeded randomized check (60 scenarios, about
one run in five of them a `--rebuild`) that the ledger single-counts cost across overlapping
copies through appends, truncation, deletions, unreadable files and unmounted roots, and
that `index --check` predicts the work `index` does.
De-dup covers the billing numbers
(tokens, cost, API-call count) — activity metrics (tools, turns, steps) still
reflect each file's full transcript, and `--rebuild` clears the claims of every file it
re-analyzes so they re-derive from scratch. It keeps the claims of rows under an
unreadable root, which keep counting their calls, and it leaves `reanalyze_keys` alone. The shared `INDEXED_COST_CAVEAT`
(stats-types) states these semantics for readers of the numbers; it prints
verbatim once per portfolio surface, beside the cost-framing note — CLI
`stats`, the TUI portfolio lede and Trends models panel, the web Dashboard
and Insights views.

**Archive copies are deduped per session, by provable containment.** A session is identified by `(encoded project directory name, session id)` (`sessionKey` and `sessionRowKey` in `discover.ts`), never by the machine that holds it. `dedupeSessions()` runs inside `listAllSessions`/`scanSessions`, so `projects`, `sessions`, `analyze`/`doctor` (`findSessionById`), the indexer, and the archiver all see the same files. `planSessions(roots, existing, retained, debtKeys)` is the one planning seam `reindex()` and `inspectIndexStatus()` share, so `index --check` predicts exactly the work `index` does. A copy is dropped **only** when it is provably redundant (`isRedundant`): every file of it (the parent transcript, and each subagent transcript or meta file matched by basename) exists in another copy at least as large, with identical bytes in the last `min(size, TAIL_WINDOW_BYTES)` (64 KiB) at the same offsets (`fileCoveredBy`). Transcripts are append-only, so a true prefix has an identical tail and a diverged copy does not; any I/O error keeps the copy. Among copies the preference is parent present, live over archive, larger size, newer mtime, then smaller root path. Two non-archive copies of one session are never dropped against each other. The rule is "keep when in doubt": a diverged pair (two computers continued one session) keeps both. A kept copy never double-counts cost, because the `usage_keys` ledger claims each API call once; turns and tool counts can repeat the shared base across the kept rows. Hiding a copy would silently lose real calls. Live rows kept because their root is unreadable (`retainsMissingRows()`) count as live copies (`retainedLive`), so their archived copies stay hidden rather than doubling the session while the root is away. The total is briefly short while that root is away, not doubled: a retained row's claims survive a `--rebuild` too, so the archived copy's calls stay blocked whether or not that copy is visible. An unreadable subagent file is skipped by the parser (it degrades, see the tree note below), so its row is written without it and `index --check` stays fresh; that undercount persists until the file is readable and the session changes or a rebuild runs. When a row is pruned, its usage claims stop blocking this run, and every surviving file that shares its session key is re-analyzed so it can take over the calls (`planSessions` marks them `reingest`). Any such survivor that does not succeed leaves a debt, persisted in the `reanalyze_keys` table. That table holds **session keys** (encoded project directory + session id), not paths: a survivor's unchanged size and mtime give no scan a reason to revisit it. `reindex()` sets a key in its write transaction when (i) a re-analyzed row released a claim it held before while another row of the same session exists, or (ii) a key was pruned and some surviving row with it was not re-analyzed successfully, or (iii) a `--rebuild` could not analyze a file that had a row. Each row pays its own share: one re-analyzed successfully goes to `reanalyze_done` (paths) and is not planned again while another row of the session is out of reach (an unmounted root, an absent archive), so `--check` does not stay stale for as long as that lasts. A release (i) or a failed analysis makes every row of the session owe again. It clears a key only once every row with that key has paid, or none remain. `planSessions` treats a survivor whose key is in the table (and whose path is not in `reanalyze_done`) as needing work, so `index` re-analyzes it and `index --check` reports it until then. A freed claim therefore converges in two runs: the shedding file's copies pick the calls up on the next run, not this one. The scope is the same session key only; continuation files with different session ids that share message ids are not healed. A key whose rows are all retained or unreadable stays in the table, and `--check` reports it only once the row is back in the scan. `index --rebuild` does not clear `reanalyze_keys`: a session whose file cannot be read stays owed through a rebuild, and the settle rule above is the only thing that clears it. A rebuild also skips the sibling comparison in (i), since it has no prior claims to compare against; instead a retained row it could not reach always owes when its session has other rows. `reindex()` builds the per-file claim map that comparison reads once per run (`claimedBy`), so a full index or rebuild does not rescan the run's claims for every sibling row. **Schema v22** creates that table (a later schema change drops it with `usage_keys`) and forces a rebuild, because rows indexed under an unreleased build's rules could sit at $0 with `--check` reporting the index fresh: their size and mtime never change, so no scan would revisit them. **Schema v23** is the analysis-hardening rebuild: drifted events no longer vanish from counts, replayed tool blocks are not double-registered, turn depth counts calls whose usage a refused claim skipped, late-arriving test results attribute to the issuing turn, local-day bucketing goes through the shared `localDayOfMs`, and bundled prices back ids the remote table dropped — all change stored numbers that unchanged files would never revisit. **Schema v24** adds `slash_commands_json` and re-derives turns, command heads, `first_prompt_tokens`, files touched, titles, and `unknown_events`; a timestamp outside 2020–2099 (`isPlausibleMs()` in stats-types) now counts as missing, because one corrupt line used to break the week math of every portfolio view. **Schema v25** adds `project_root` and `root_name` (see the archive and Claude-roots notes). **Schema v26** titles an untitled session with its first human prompt (`promptTitle()` in `events.ts`: one clean line, 80 characters, keeping the joiners U+200C/U+200D that emoji, Persian and Indic words need; a search ignores them on both sides, `foldText()` in `search-words.ts`), so a title is private text and every redactor must keep blanking it, and stores every title as the one clean line surfaces show, so search matches what is on screen. A migration that replaces an older index is remembered until the next scan (`needsRebuild()` in `db.ts`), so reports ask for a rebuild instead of calling the index empty, and `serve` and the TUI say why they build (`INDEX_NEEDS_REBUILD` in `index-refresh.ts` is the one wording). Check it before any CLI message that calls a project, alias or session id unknown: only the index knows some of them. **`index --rebuild` is atomic**: the `usage_keys` ledger is no longer wiped up front (an interrupted run would have left rows with an empty ledger that double counted later). The claims of rows the run keeps (an unreadable root) are held in memory (`keptClaims`) and consulted in place of the ledger, and the DELETE plus re-insert happens inside the write transaction. A failed analysis releases the claims it took in memory (`runClaims`) and, whenever another row of the same session exists (or, on a rebuild, the failed file had a row), leaves a `reanalyze_keys` debt. A fork is always detected by the tail comparison, however early it happened, because it changes every byte after the fork point, including the shorter copy's tail. What the check can miss is an equal-length in-place edit located wholly before the last 64 KiB window (a different head with an identical tail reads as covered); append-only transcripts do not do that. Several surviving copies yield several rows; that is an accepted limit, not a hidden one.

**A project directory is not always one group.** `/w/my-app` and `/w/my/app` encode to one directory name, and each path can have an alias of its own. `listing.ts` therefore keeps one name per alias for a directory (`indexedNames()`), and `projects` and `sessions` split its sessions by `sessionAlias()`, as the index does.

**Last activity is the last event, not the file.** `queries.ts` orders and shows sessions by `LAST_ACTIVITY_MS` (`end_time`, else `mtime_ms`): an archived or freshly cloned copy carries its copy time. The CLI `sessions` list does the same without an index, from the end of the files (`lastActivity()` in `src/cli/listing.ts`). A transcript without a `cwd` (an empty file) takes the path and alias of its directory's other sessions (`settlePathlessRows()`), and its file time never dates the project.

**Project ids are lossy encodings.** A project's stable id is its encoded directory
name under `<claudeRoot>/projects/`. `decodeProjectLabel()` is best-effort display only;
the authoritative project path comes from the session's `cwd` field, not by decoding
the id. Never round-trip a real path through the encoded id.

**The Claude data directory is a list, and project ids carry the root.**
`claude-roots.ts` resolves `claudeRoots()` through five exclusive tiers — the
`--claude-dir=` flag, `CC_ANALYZER_CLAUDE_DIR` (a `PATH`-style list, still the
test hook), the `claudeDirs` pref, `CLAUDE_CONFIG_DIR` (what Claude Code itself
reads, so a relocated install works unconfigured), then `~/.claude` — first
non-empty tier wins, so a configured root never mixes the default back in. Within a tier, two spellings of one directory (a symlink) are one root under the first spelling.
`claudeDir()` is the **primary** (first) root and remains what single-root call
sites use. It lives apart from `paths.ts` (which stayed pure location algebra
for cc-analyzer's own state) because resolution does I/O and needs `prefs.ts`,
which reads `paths.ts` for its own location — one module would be a cycle, and
the cycle is what previously forced a second, drifting reader of the same pref.
The roots are resolved **once** and threaded down as a defaulted parameter
(`listProjects`/`listAllSessions`/`scanRoots`/`ReindexOptions.roots`), so a
portfolio scan reads `prefs.json` once rather than once per project — and the
same parameter is the injection seam tests use instead of process globals. The flag is applied by `setClaudeRootsOverride()` at argv-parse time
in `main()` (module state, not an env write, so `claudeRoots()` can report
`source` accurately) and is stripped from argv before dispatch — it must be
written `--claude-dir=<path>`, since the space form would survive
`rest.filter(a => !a.startsWith("--"))` as a positional and shadow
`sessions <projectId>`. It is accepted **only** on the commands that read
session files directly (`projects`/`sessions`/`analyze`/`doctor`) and refused
on every index-backed one: the index always covers the whole configured set, so
a one-invocation scope would be silently ignored on a read and would prune the
un-pointed-at roots on `index`. `CC_ANALYZER_CLAUDE_DIR` stays unguarded as the
hermetic test hook. Two roots can hold a project for the *same* cwd, whose
encoded names are byte-identical, so `qualifyProjectId()` makes the id globally
unique at **index time**: **every** root qualifies, uniformly, as
`rootSlug(path)~<encodedName>` — including the first one. Qualification used to
be conditional (the primary root's ids stayed bare), which made identity
*positional*: reordering the configured list re-keyed a project, so a stored id,
a bookmarked `#/project/:id`, or a scripted `sessions <id>` silently meant a
different project. Uniform qualification makes an id a fact about a directory,
and it deleted the two mechanisms that special case had needed — the indexer's
re-stamp `UPDATE` pass, and `discover.ts`'s `roots[0]` fallback for bare ids.
That is deliberate leverage — because the stored `project_id` is unique, every
`GROUP BY project_id` and the `projectScope()` helper in `stats.ts` aggregate
across roots **with no scoping clause anywhere in the query layer**.

The price is that a raw id is neither showable nor typeable, so
`project-labels.ts` (bun-free) owns both directions and every surface goes
through it: `projectDisplayName(path, id)` for output — the path when the index
has one, else the slug-stripped decode, so no `<slug>~<name>` ever reaches a
person — and `resolveProjectRef(ref, knownIds, knownPaths)` for input, where an
absolute path matches every project recorded at it, archived ones included, joined with the encoded-name matches, a full id
matches exactly, a bare name resolves when exactly one root holds that project,
and several roots make it **ambiguous rather than silently picked**. Both the
filesystem side (`findProject()` in `discover.ts`, behind `cc-analyzer
sessions`) and the index side (`resolveIndexedProject()` in `queries.ts`, behind
`/api/projects/:id/*` and `/api/insights/:id/sessions`) run that one rule, so a
bare id typed at the CLI and one left in an old bookmark resolve identically —
and the API answers `409` with the candidate list rather than guessing. The
`claude_dir` column (schema v14; v15 re-keyed every id) is the physical root and exists for prune scoping, not for
querying; what a reader is shown is `ROW_CLAUDE_DIR` (`COALESCE(project_root, claude_dir)`, schema v25):
`reindex()` drops rows whose root is no longer configured (removing a root
removes its data) but **retains** rows under a configured root that was
unreadable this scan, so an unmounted volume never silently wipes a portfolio —
`scanRoots()` in `discover.ts` tells those two cases apart (`planSessions()` does the same for a
single project directory or session file that fails with anything but "not there") and
`retainsMissingRows()` beside it is the single predicate both `reindex()` and
`inspectIndexStatus()` call, so `index --check` cannot report a deletion the
indexer would not make. Skipped
files are re-stamped rather than re-parsed when an identity, root, or archive change moves their project:
`planScan()` returns them as `regroup`, `reindex()` updates `project_id`/`project_root`/`root_name` plus `indexed_at` (the
`serve` memo keys on it) and reports `regrouped`, and `index --check` counts them as changed.
`scanInventories()` folds one inventory per root into one `SetupInventory`
(same-named skills collapse — usage is recorded by name only, so two entries
would report one unused on evidence that cannot tell them apart; hooks and
permission counts sum; the pinned model is the primary root's), and
`SetupInventory.claudeDirs` carries every scanned root (primary first) and is
the *only* field for it — an earlier `claudeDir` alongside it drifted between
the CLI and web render sites within one change. `scanMcpServers()` reads `.claude.json` from **both** the sibling
`<root>.json` of a default install and `<root>/.claude.json`, where Claude Code
keeps it when the dir was relocated, keyed by project path so a root carrying
both files doesn't double-count. Naming projects across roots is one bun-free
decision in `project-labels.ts` (`labelProjects`), imported by the CLI, the TUI,
and the SPA: it qualifies only labels that actually collide, and each surface
renders that decision to fit its medium (the CLI table gets a full-path column,
the space-constrained lists get a `[root]` suffix). The compaction, web-tools, estimated-share, and sidechain project rows carry `claudeDir` too, and the web rollup tables, the CLI/web `insights` finding lines, and the TUI Insights lists all label through `labelProjects`. Two rules keep that honest. A project id is not always single-root — an **alias group** (`alias~<hash>`) merges rows from several roots — so every grouped SQL query reports its root through the one `GROUP_CLAUDE_DIR` expression (the root only when exactly one `ROW_CLAUDE_DIR` is present, otherwise `''`), and `contextTax`'s JS fold applies the same rule row by row (plus MAX for path/alias, like `knownProjectLabels`), and `labelProjects` treats `''` as *spans several roots*: never counted as a root, never tagged. And collisions must be judged over the whole index, not the (LIMIT-ed) rendered slice, or a project whose same-named twin was cut prints bare while the Projects list tags it: `labelProjects` takes optional `known` (label, root, optional `rootName`) entries that count toward collision detection without being rendered, supplied by `knownProjectLabels(db)` (CLI/TUI) or `useProjects()` (web). Web project filters (`projectMatches`) match only the displayed label (which carries the `[root]` tag when one is shown), the path and the alias — never the raw id or `claudeDir`, since every root path contains `.claude` and ids embed a hex root slug; a `''` root renders as "several roots" (`SEVERAL_ROOTS_LABEL`; every root cell prints the `rootLabel()` that `labelProjects` returns, so an archived root reads by name everywhere). Column-style CLI/markdown tables (digest, `stats` top projects, context tax) decide `multiRoot` over `known` pairs too (`RenderOptions.known`; the digest builders read `WeeklyDigest.knownLabels` or an explicit `known` argument to `buildDigestMarkdown`) so a top-N slice holding one root still shows the "claude dir" column. `knownLabels` is a render aid, not data: `withoutRenderAids()` strips it from `report --json` and `/api/report`, and the web digest card derives the same pairs from `useProjects()` (`digestKnownLabels`). `compactionUsage`'s `byProject` is half top-by-count and half top-by-share, the share half ranked only among projects with at least `COMPACTION_MIN_SESSIONS` sessions (the `compaction-pressure` rule's own floor), so the rule can see a small, high-share project without the list outgrowing `limit`.

**A session is a tree of files, not one file.** Claude Code moved subagent
work out of the parent transcript: it now lives in
`<projectDir>/<sessionId>/subagents/agent-<agentId>.jsonl`, each with a sibling
`.meta.json` (`{agentType, spawnDepth}`). Those events still carry the
**parent's** `sessionId` and `isSidechain: true`, which is why merging them into
the parent's stream makes every existing sidechain metric work with no change to
the accounting. Past `LAZY_OPEN_FILES` (64) subagents the merge opens each file
only when its first timestamp is due, since opening a thousand at once hits the
process's file limit and silently loses the rest. The two layouts are **mutually exclusive** — a session with a
`subagents/` directory has no inline sidechain usage — so merging cannot
double-count older sessions.

`discover.ts` owns the filesystem side: `SessionInfo` carries `subagentPaths`,
`agentMeta`, and `parentExists`; `sessionTree()` is the one place deciding which
file is the parent; and `sessionSourceAt(path)` builds the same thing for a
session known only by its path (the CLI and web API resolve one that way).
`sizeBytes`/`mtimeMs` are folded **across** the tree, or the indexer's
`(size, mtime)` skip would miss a session whose only growth happened inside
`subagents/` and leave the row stale forever.

**A session can outlive its parent transcript.** Deleting one `.jsonl` does not
remove the `subagents/` directory beside it, and that leftover work is real
spend — invisible while discovery could only find sessions that still had a
parent. `listSessionsIn` therefore also enumerates **orphans**: a
`<id>/subagents/` holding at least one transcript whose `<id>.jsonl` is gone.
An orphan's `path` stays the *absent* parent's path, so a restored `.jsonl`
re-attaches to the same indexed row instead of forking a second one, and its
row is all sidechain (no main chain survives to produce turns or prompts).
**Schema v19** forces the rebuild that finds them, since the incremental
indexer only revisits files it already knows about. The one place that must
still tell "orphan" from "nothing here" is the web session route: an empty
tree is a stale row and 404s, while an orphan reads normally. The listing functions (`listProjects`, `listSessions`, `listAllSessions`, `findSessionById`) resolve through `dedupeSessions()` (a no-op without archive roots), so they agree with the index. An archive project is listed while any of its sessions survives, orphans included, and every listed count includes orphans. `findSessionById` prefers a copy with a parent, then a live copy over an archived one, and returns an orphan only when no copy has a parent.

The tree's two roles are **named, not positional** (`{ parent?, subagents }`),
because they are read differently — an unreadable `parent` throws where an
unreadable subagent degrades — and because an orphan has no parent to put
first, which a bare `string[]` could only express by convention.
`parser.ts` owns the reading: `streamSessionTree`/`parseSessionTree` k-way
**merge by timestamp** — not concatenation, since a subagent call must land in
the turn that was open when it happened, or per-turn cost, `turnDepths`, and
`skillTurnCosts` all shift onto the final turn. Memory stays O(files), so the
indexer's constant-memory path survives, and events keep their within-file order
even when a file's own timestamps are not monotonic. `ParseCoverage` sums across
the tree, and `ParseError.path` names the file (a line number alone is ambiguous
once a session spans several).

Note what this class of bug costs: `ParseCoverage` cannot detect it. It counts
bad lines in files the parser reads; **unread files produce no parse errors**.
Format drift at the *filesystem* layer has no counter, and the symptom was
silent — every `isSidechain`-derived number simply read zero.

**The parser never throws — and its tolerance is measured, not silent.**
`parser.ts` is tolerant: invalid JSON → recorded `ParseError` and skipped; a
known event type whose Zod schema drifted → kept as a tolerant "unknown" event
so counts stay consistent. Event schemas live in `events.ts`.
`parseSessionFile` streams the file line by line (sessions can be hundreds of MB);
`parseSessionText` is the in-memory path; `streamSessionEvents` yields events one
at a time for bulk consumers. All three share `parseLineOutcome` (per line) and
`readLines` (byte streaming), so their behavior can't drift. (Only file I/O — e.g.
a missing file — throws.)

Because the JSONL format is undocumented and moves between Claude Code
releases, that tolerance is **counted**: `countLine` folds every outcome into a
`ParseCoverage` (`{ lines, parseErrors, unknownEvents, bookkeepingEvents }`, declared in
`events.ts` so `analyze.ts` — and through it the SPA — can name the shape
without pulling the Bun-only reader into the browser typecheck graph).
`parseErrors` counts lines that produced **no** event; `unknownEvents` counts
lines kept as tolerant unknowns that may hold data the metrics need —
schema-drifted known types *and* unrecognized types carrying a `message` or
`usage` — in one counter, because they are one actionable signal. An
unrecognized type with neither is a `bookkeepingEvents` line (`queue-operation`,
`call-started`, …): current Claude Code writes over 10% of its lines that way, so
counting them as drift would keep every alarm on. It is not indexed. The array paths
return it on `ParseResult`; `streamSessionEvents` returns it as the
**generator's return value**, which `analyzeSessionStream` captures by driving
the iterator by hand (a `for await` discards it) — so the streaming path stays
constant-memory and no call site can forget to wire it. It lands on
`SessionAnalysis.parseCoverage` (handed in via `AnalyzeOptions.coverage` on the
array paths; the analyzer never sees unparseable lines), flattens to the
`parse_lines` / `parse_errors` / `unknown_events` columns (**schema v11**), and
rolls up in `parseCoverage()`: a portfolio summary plus per-Claude-Code-version
rows sorted newest first, each with `unparsedShare = (parseErrors +
unknownEvents) / lines`. Version attribution is best effort — a session is
attributed to the newest version it ran under, and version-less sessions count
only toward the summary. Surfaces: `cc-analyzer index --check` (one SQL scan —
`--check` still parses nothing), the CLI `analyze` footer, `/api/analytics` →
the web Tools → Environment section, the TUI tools view's reliability panel
(summary + newest-version lines, flagging "parser behind" on the same shared
thresholds as the rule), and the `parse-coverage-drop` portfolio
rule (warning when the newest version's `unparsedShare ≥ 1%` over ≥ 10k lines —
judged per version, not per rolling window, because a format change ships with
a release).

**Session health is evidence-backed and read-only.** `session-health.ts` consumes
the parser's events, `ParseError[]`, and `ParseCoverage` to classify one source as
`healthy`, `warning`, or `damaged`. `cc-analyzer doctor <id|path>` exposes that
report without requiring the index. Missing parent/tool records and events kept
only through tolerant unknown parsing remain warnings because continuation files
and newer Claude Code schemas can be valid; skipped JSONL records, duplicate UUIDs,
and mixed session IDs are errors. Every finding carries observed evidence and
remediation guidance, and no check mutates `~/.claude`.
The analyzer and health engine share `isInterruptionEvent()`: analyzer metrics
attribute the marker to a turn, while doctor reports a session that ends after
the marker separately from an unanswered human prompt.

**Tool results resolve in one pass.** `analyzeSession`/`analyzeSessionStream` don't
pre-scan for `tool_result`s. A `tool_use` registers in a small `pending` map and is
resolved (error count + step patch) when its result arrives later in the stream —
so a single forward pass suffices, which is what makes the streaming indexer path
possible.

**Exports have exactly one redactor, and the server's write surface is gated.**
`redact.ts` (bun-free) is the single source for every shareable session payload:
`redactSession()` is an **allowlist** deep walk (numbers/booleans/structure
survive; a string or a record key survives only if a rule for its key passes its
*value*; command-text records are emptied), so a string field added to
`SessionAnalysis` later is redacted by default. The health report takes the same walk with
`HEALTH_RULES`: its sentences are kept, so they may hold counts but never a name, which goes in a
field of its own (`sessionIds`, `lines[].file`). Names people chose are numbered,
1:1, so no row merges: `toolName()` keeps only `BUILTIN_TOOLS` (add new Claude Code
tools there) and hides both halves of an MCP name; `redactModel()` keeps only
`isPublicModel()` ids (a strict published-Claude pattern, or a key of the pricing
table, which callers pass through `modelNames(pricing)`), because a model id is a
free-text setting and a Bedrock ARN carries an account number. The weekly digest
uses the same two functions. A bundle shares one `ModelNames` over all its files,
since `models.csv` mixes sessions. Canary tests plant a string in every value and
record key; a new record on `SessionAnalysis` does not compile there until listed.
`buildSessionJsonPayload()` and `capTranscript()` (600 items
× 2000 chars) feed the CLI, TUI, web export, and the Markdown/HTML builders
identically, through one composition: `sessionExporter()` in `session-export.ts`.
What a redacted export keeps is one sentence, `REDACTED_EXPORT_NOTE` (stats-types), printed in the
export and wherever one is chosen; `FULL_EXPORT_NOTE` and `SPLIT_EXPORT_NOTE` are its counterparts.
File names have one source, `sessionExportFilename()` and `exportName()` (the web keeps the server's
`Content-Disposition`): they say scope and full/redacted/both, and a redacted one never holds a
project's or file's private name. `analyze --out` refuses an existing file, and its `--force`
replaces only what `isSessionReport()` recognizes. CSV columns are only ever added, at the end and in
`ADDED_COLUMNS`, so files of older releases stay recognizable. The HTML report's per-call tables are
closed `<details>`, which browsers do not print; its cache hit rate is `buildCacheSeries().hitPct`.
The weekly digest has its own allowlist in the same module: `redactDigest()` replaces
names with numbered ones that hold within one document and **re-runs the portfolio rules
over redacted signals** instead of editing finding text, so a rule may word its finding
freely; a string key missing from `DIGEST_RULES` prints `[redacted]`, and a
canary test covers every rule. Markdown is written and read by one module, `markdown.ts`
(bun-free): every value goes through `mdText`/`mdProse`/`mdCode`/`mdFence`, whose exact
inverse is `mdToHtml`, so never escape a cell by hand or parse Markdown elsewhere.
A capped transcript always says so (`transcriptTotal`/`transcriptTruncated` in
JSON). `exportBundle` refuses a used folder or `.zip`; `force` replaces an earlier
export and **never removes or overwrites a file it cannot prove an export wrote**
(`export-target.ts`), because older versions wrote into any folder and the names are
generic (`html/`, `csv/`). Proof is the SHA-256 that each tree's `manifest.json`
records under `files`; a manifest without that list (up to 0.27, or an interrupted
run) falls back to name **and** content (`EXPORT_FILES`, which must keep recognizing
older releases' files). Any other file or link in the places an export writes to
refuses the whole run, naming the files, before the first deletion; a file outside
those places is left alone, and so is a Finder `.DS_Store`. The folder is walked
without following links and the manifest is only looked up, never iterated, so no
path in it can direct a deletion. An existing `.zip` passes the same check on its
entries (`zip-read.ts`). Export files are created 0600. Text from a transcript
reaches a terminal only through `terminal-text.ts` (bun-free: `stripControl`,
`singleLine`, `terminalSafe`, `terminalJson`); never print a title, path, tool name, or
command raw. `stripControl` also drops the characters that reverse the text around them
(`stripBidi`), and the SPA applies that to every API response. Records keyed by a
transcript's names are built with `emptyRecord()` and read with `ownValue()`
(`records.ts`), or a tool called `constructor` finds what `Object` inherits. The TUI prints through its own `components/Text.tsx`, which strips every string
child (a test keeps Ink's `Text` out of `src/tui`), and the CLI and TUI share one
`truncate` (`cli/format.ts`) that measures terminal columns. The HTML report carries no `<script>` and a
`Content-Security-Policy` meta (`default-src 'none'`), and the web report route
sends the same CSP header. Shareable `export` bundles carry **aggregates only**
(no per-project rows, session titles, or shell commands). A valueless `--project`
/`--session` is an error, never "everything". In `serve`, a **non-loopback
`--host` is read-only for writes**: `createApi(..., { allowWrites })` makes
`PUT`/`POST /api/prefs`, `POST /api/sessions/:id/analyze` and `GET /api/export`
answer `403`, and so does `serve --read-only` for every request; on a loopback bind the write routes additionally require
`Content-Type: application/json` (`415`) and, when an `Origin` header is sent, a
same-origin one (`403`) — a cross-site form post can do neither. Every response
carries `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY`.
The **Host check runs on every bind address** (`hostChecker()` in
`src/web/loopback.ts`), because DNS rebinding works against a LAN bind too:
loopback names always pass; a non-loopback bind also accepts IP literals (rebinding
needs a DNS name), the `--host` value and the machine's hostname with its `.local`
form; `--allow-host=<name>` (repeatable) adds names. A request that arrives under
an allowed non-loopback name is read-only even on a loopback bind, since it came
through a proxy. So is one with a proxy's header or a non-loopback `Origin`/`Referer`
(`isRemoteRequest()`), because a proxy may rewrite `Host`; one that also adds no header
cannot be detected, which is what `--read-only` is for. A loopback page on another port
stays local (SSH forwarding, dev proxy). `GET /api/prefs` carries the reason as `readOnly`,
and `READ_ONLY_SCOPE` (what is off, and that everything else stays readable) and `readOnlyText()` (`read-only.ts`), which names the port `Bun.serve` really listens on, is the one wording for the `403` and the disabled controls. `/api/*` refuses `Sec-Fetch-Site: cross-site`/`same-site`, so
another page cannot trigger an export. Hono answers `HEAD` with the `GET` handler and drops
the body, so `/api/export` answers it before exporting: its cleanup runs in the body stream. The SPA document's CSP (`spaCsp()` in
`server.ts`) allows inline scripts **by hash of the served HTML**, computed after
telemetry injection; a new outside connection from the SPA needs a `connect-src`
entry there. API errors are always JSON `{ error }` with a sentence the SPA can
show as is (`api.onError` covers thrown ones).

**Session links use `ref`, not `sessionId`.** A continuation file repeats its
parent's `session_id`, so several indexed rows can share one. Every web list row
(and `/api/sessions/:id` itself) carries `ref` from `sessionRefs()` in
`queries.ts`: the transcript's file basename, plus `~<path hash>` only when copies
share a basename. `sessionRowById()` is the one resolver: exact indexed path, then
tagged ref, then basename, then `session_id` (so old links keep working); the web
layer also resolves a pasted path by its basename. It only returns indexed rows,
never reads a path from input. `/api/sessions/search` stays a bare array and
reports the uncapped match count in `X-Total-Count`.
`sessionMatches()` beside it answers "which files could this input mean": an exact indexed path is
that one file, a bare id or file name is every copy. The Dashboard's Open box asks
`/api/sessions/resolve` (path first) and navigates by the returned `ref`; more than one match is
offered as a list. `/api/sessions/:id` reports `copies` when a bare id was ambiguous, and the CLI
names the other copies on stderr, so `--json` stdout stays clean.

**CLI argument handling is strict.** `COMMANDS` in `src/cli/commands.ts` is the one table of
commands and flags: the help overview, `help <command>`, and `argumentError()` all read it
(register a new flag there, in `usage` and in `flags`). `--help`/`-h` after a subcommand prints
that command's help and never runs it; an unknown flag, a stray
argument, or a value on a boolean flag exits 2; flags
that take a value accept both `--flag=v` and `--flag v` (`serve --port 4317`), and a
valueless/flag-shaped value is a usage error (exit 2); an unknown command prints
one line to stderr, with a likely name, and exits 2; `doctor` exits 0 healthy, 1 warning/damaged, 2 usage;
`FORCE_COLOR` is honored alongside `NO_COLOR`.

**Telemetry has one authority, two governed surfaces.** `core/telemetry.ts` owns
enablement (`CC_ANALYZER_TELEMETRY` → `DO_NOT_TRACK` → `CI` → persisted
`telemetry.json` → default on) and the Plausible poster. The CLI/TUI call
`trackCommand()` at **dispatch time** (before `serve`/`tui` block forever). The
`serve` command's SPA is governed by the **same** switch: `injectSpaTelemetry()`
injects a `window.__CC_TELEMETRY__` config into the served HTML **only when
enabled**, and the SPA (which bundles `@plausible-analytics/tracker`) inits from
it — its absence is the SPA's opt-out. Auto-capture is **off**; the SPA sends
sanitized pageviews via `web/src/view-path.ts`, which maps a route to a view type
(`/session`, `/project`) and **drops the id segment** so session UUIDs and encoded
project paths never leave the machine. The docs site (`site/.vitepress/config.ts`)
is a **separate** static lifecycle — its opt-out is Do-Not-Track / `plausible_ignore`,
not the runtime switch. `trackCommand` is fire-and-forget (swallows all errors,
never blocks); telemetry state lives in the state dir, never `~/.claude`.

**CLI events are delivered by a detached child, not by the parent.** A quick
command (`projects`, `sessions`, `audit` — the ones whose runtime is essentially
all startup) exits within ~15ms of dispatch via `process.exit()`, which kills an
in-flight socket — far short of a cold TLS handshake, so an in-process request
was usually dead on arrival. Slow commands (`stats`, `insights`) were never
affected; the fix is uniform because `trackCommand` is the single choke point.
`trackCommand`
instead re-invokes this executable (`posterArgv`, using `isCompiledBinary()` from
`runtime.ts` to decide between `execPath` and `execPath + Bun.main`) with the
hidden `POSTER_COMMAND` marker, the endpoint, and the already-built event body
(on stdin), `detached` with no stdio so it survives the parent and completes on its own time.
The child's whole job is `runTelemetryPoster`, which re-checks the opt-out (the
marker is reachable by hand) and always exits 0. The endpoint travels in **argv**
and the already-built event body is **piped over stdin** (never argv, so it does
not show up in `ps`; an empty stdin means no post; the read is bounded by `POSTER_STDIN_TIMEOUT_MS`, because an open pipe whose writer died would otherwise block the poster forever), not the environment, so the
child posts exactly where the parent decided to and never re-opens the index to
rebuild the body. A refused spawn
falls back to the old in-process post, which is what the bounded
`flushTelemetry()` at exit still exists to drain — on the normal path nothing is
pending and it returns immediately.

**Analyze-with-Claude-Code is the one surface that spawns a subprocess.**
`claude-handoff.ts` (bun-side) hands a stored session to a locally-installed
`claude` CLI for a natural-language retrospective, and it is the single
carve-out in an otherwise read-only tool. Three invariants keep the read-only
promise and make it work for the tool's actual audience: it points Claude at
the session `.jsonl` **read-only** (`--tools Read` leaves the child no other
built-in tool, where `--allowedTools` alone only pre-approves one; scoped with
`--add-dir <session dir>`, with `--strict-mcp-config` and `--disallowedTools` over
`DISALLOWED_TOOLS` — `Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,mcp__*` — as
the backstop, so a hostile transcript cannot talk the child into acting; a Claude
Code too old for these flags yields `CLAUDE_TOO_OLD_MESSAGE`, never an unrestricted
retry; the model flag is the single token `--model=<x>`, and the prompt fences the
transcript-authored title/project path as untrusted single-line data with `<`/`>`
stripped, and reduces model ids to id characters) and **never `--resume`s** — resume would append turns
to the user's real session file; it does **not** pass `--bare`, because bare
mode ignores OAuth/keychain and demands `ANTHROPIC_API_KEY`, while cc-analyzer
explicitly serves flat-plan (Pro/Max) subscription users, so plain `claude -p`
uses their normal login (the price is that the run loads their own
hooks/CLAUDE.md — accepted for an interactive action); and it runs
`--output-format stream-json`, so `runClaudeAnalysis()` parses the NDJSON into a
tiny `AnalysisEvent` stream (`text` deltas, a terminal `result` carrying
`total_cost_usd`, or `error`, which carries the cost too when Claude Code gave
one: a failed run is billed). The **prompt is grounded**: `buildAnalysisPrompt`
leads with cc-analyzer's own metrics (cost, churn, corrections, compactions,
top what-if alternative) so Claude reasons from real numbers, then points at the
full transcript. `resolveClaudeBinary()` (injectable `which`, plus a
`~/.claude/local/claude` fallback) yields the binary or `undefined` → callers
show `CLAUDE_NOT_FOUND_MESSAGE` instead of crashing; `isValidModel()` guards the
`--model` value (defense in depth — `Bun.spawn` takes an argv array, no shell —
because the web route accepts it from the client; it must also not start with `-`).
The child never outlives its consumer: `SpawnedProcess.kill` plus
`RunAnalysisOptions.signal` terminate it on abort, client disconnect, or early
stop of the iterator, and the CLI/TUI abort on SIGINT / Esc / quit. SIGTERM, SIGHUP (a
closed terminal), SIGQUIT and SIGINT can reach cc-analyzer alone, so the default spawner listens
while a run is going on, stops the child, and raises the signal again for whoever ends the process.
A child that ignores SIGTERM is killed after `STOP_GRACE_MS`; `stopClaudeRuns()` waits for that
before `process.exit()`, and a signal meanwhile kills the child at once. A closed stdout (`| head`)
aborts the run too, and the CLI exits 141 without a word. Take the signals to listen for from `endingSignals()` (`ending-signals.ts`),
never a literal: it leaves out what was ignored at startup (`nohup`, a script's `&`), because
adding a listener loses the ignore even once it is removed.
Listen before spawning (`start()`), or a signal in between leaves an orphan. SIGQUIT exits 131
without its core dump. Release a child's pipe through a reader: in Bun 1.3, which CI and the
release binaries use, `stream.cancel()` keeps it open. Test signal changes on that version.
On the web the run belongs to the session page (`useClaudeRun`), not to its
Claude tab: it survives tab switches, and Stop or leaving the page aborts it. The TUI's run belongs to the session screen the same way: it goes on behind the other tabs, and esc on its tab, leaving the session or quitting aborts it.
The default model is
`DEFAULT_ANALYSIS_MODEL` (`sonnet`), overridable per run and persisted via
`prefs.ts` (`analysisModel`, exposed on `/api/prefs`). All three frontends
consume the one module so behavior can't drift: the CLI (`analyze --with-claude
[--model]`, streamed to stdout, `--json` mutually exclusive), the web
(`POST /api/sessions/:id/analyze` streams NDJSON to the SPA's **Claude** tab;
refused with `403` on a non-loopback `serve` and subject to the write guard
described in the web-server note, with injectable `resolveClaudeBinary`/
`spawn` seams on `createApi` for tests. The run streams *thinking* tokens the
handoff doesn't forward, so the response can sit byte-silent for a minute-plus
before its first visible text; the route emits a **newline heartbeat** during
those gaps and `serve` raises `Bun.serve`'s `idleTimeout` to its 255s max, so
the connection isn't idled out mid-run — the SPA's NDJSON reader skips the blank
heartbeat lines. Without both, a large session's analysis 200s with an empty
body), and the TUI (a `claude` mode on
`SessionDetailScreen`, `a` to open, `r` to run, `m` to cycle model). Each run is
a real, billable Claude Code session (the user's own, under their normal data
dir), so every surface makes it explicitly opt-in and shows the run's own cost
when it finishes.

## Self-update subsystem

`version.ts` embeds the version by importing `package.json` (bundled by
`bun --compile`), so a compiled binary knows its own version — keep the tag and
`package.json` version in lockstep at release time. `release.ts` resolves the
latest version by following the `/releases/latest` redirect (no API token/rate
limit) and maps `process.platform`/`process.arch` to release asset names.

`update.ts` self-updates only when running as a **compiled** binary (`runtime.ts`'s
`isCompiledBinary()`: the `$bunfs` marker in `import.meta.url`, with an
`execPath`-basename fallback — shared with the telemetry poster, which re-invokes
the same executable);
it downloads the asset (streamed via `pumpStream` to a `Bun.FileSink` with a
live progress line and a per-chunk **stall timeout**, so the multi-MB download
shows progress instead of looking hung and a true stall aborts rather than
hangs forever, and a short Content-Length download fails instead of installing
truncated), verifies it against the release `SHA256SUMS` (`checksum.ts`;
**required** — an unfetchable manifest aborts the update rather than failing
open), then atomically `rename()`s over `process.execPath`. On Windows it
prints the PowerShell installer one-liner instead of self-updating; running
from source refuses. `update-check.ts` prints a passive, once-a-day cached "update
available" notice — gated off in CI, non-TTY, `--json`, and via
`CC_ANALYZER_NO_UPDATE_CHECK`; it never affects exit codes. The install scripts
in `site/public/install.{sh,ps1}` verify the same way and **fail closed** too: any
fetch failure, a manifest without the asset, or (`install.sh`) no `sha256sum`,
`shasum` or `openssl` to check with installs nothing. The only exemption
is a pinned version older than v0.3.0 (the first release with a manifest) whose
manifest is a real 404. `test/site/install.test.ts` runs both scripts against a
stubbed network (the PowerShell half needs `pwsh`, which GitHub's runners have).

## Build & the generated SPA

`src/web/spa.ts` is a tracked placeholder so clean checkouts typecheck and source-mode
commands can run before the SPA is built. `bun run build:web` runs Vite, which bundles
the SPA to `web/dist/index.html` as a single self-contained file via
`vite-plugin-singlefile`. `scripts/compile-with-spa.ts` copies `src/` and `package.json`
into an ignored disposable directory under `tmp/`, embeds the HTML in that copy, and
runs `bun build --compile` against the copied entrypoint. Release binaries therefore
embed the full UI without ever modifying tracked source, even if compilation is
interrupted.

## Working on changes

- **Always work in a git worktree** for any new work (features, fixes, docs,
  refactors), never directly on the main checkout, unless the user explicitly
  says not to. Create the worktree on a fresh branch off `main` (for example
  `git worktree add ../cc-analyzer-<topic> -b <type>/<topic> main`, or the
  `EnterWorktree` tool) and do all edits, test runs, commits, and the PR from
  there. Run `bun install` in a new worktree before testing.
- **Commit in logical groups.** Each commit is one coherent, reviewable change
  (for example the core change, its tests, and its docs as separate or paired
  commits as makes sense) — not one catch-all commit and not a stream of
  "wip" fixups. Every commit should leave lint, typechecks, and tests passing.
- **Commit messages and PR titles use Conventional Commits** (see Conventions
  below). Commit and PR conventions apply to every commit, not just the final one.

## Conventions

- **Dual tsconfig**: root `tsconfig.json` targets Bun (`types: ["bun"]`, includes
  `src` + `test` + `scripts`); `web/tsconfig.json` targets the browser (`DOM` libs,
  `types: ["vite/client"]`). Web code (`src/web` server aside) that touches the DOM
  belongs to the web config. Both set `types` explicitly, which is now required
  rather than merely tidy: **TypeScript 7** (the Go-native compiler, invoked as the
  same `tsc`) dropped automatic `@types/*` discovery.
- **TypeScript is a typechecker here, never an emitter.** Both configs are `noEmit`;
  Bun and Vite do every transpile. That is what makes the TS 7 native compiler a
  drop-in: the port's known gaps are in declaration emit, project references, and
  the programmatic compiler API, and this repo uses none of the three — Biome lints
  and formats, `bun test` runs the tests, and nothing in the pipeline hosts `tsc` as
  a library. Keep it that way; a tool that embeds the compiler API would re-couple
  the toolchain to a surface TS 7 does not ship until 7.1.
- Imports use **explicit `.ts`/`.tsx` extensions** (`allowImportingTsExtensions`).
- **One formatter family**: money, counts, and durations are formatted by the
  bun-free `src/core/format-shared.ts` — `formatUSD`, `formatCount` (plus
  `formatSignedCount` for deltas), `formatDuration` (terminal, carrying the
  leftover unit in every band: `3m 20s`, `18d 1h`) and `formatCompactDuration`
  (the leading unit only: `3m`, `18d` — the digest and the web cards).
  `src/cli/format.ts` re-exports them so terminal call sites keep one import
  source; `digest.ts` and the SPA's digest card import them directly, so a number
  reads the same in the terminal report, the copied markdown, and the browser.
  `web/src/format.ts` keeps the SPA's locale-aware `Intl` helpers for everything
  else — but its `duration()` is now literally `formatCompactDuration`, not a
  sibling implementation. Parse coverage prints through `pctParsed`/`pctUnparsed` there
  (rounded down, two digits) on every surface. Never re-implement one locally: the copies drifted
  twice. Once on counts (one printed `1000.0k` where the other printed `1.0M`),
  and once on durations — the SPA's private copy grew a **day band** the shared
  formatter lacked, so one portfolio read `1657d` in the browser and
  `39770h 1m` in the TUI. The day band lives in `durationOf` now
  (`DAY_BAND_HOURS`, 48): below it, `36h 10m` is still the reading a person
  wants; above it, hour counts stop being countable.
- Formatting/linting is **Biome** (`biome.json`): 2-space indent, width 100, double
  quotes, semicolons, trailing commas. Biome excludes `web/dist` and the placeholder
  `src/web/spa.ts`.
- Use **Conventional Commits** for commit messages and pull request titles:
  `<type>(<optional scope>): <description>` (for example,
  `feat(web): improve analytics navigation`). Use an appropriate standard type such
  as `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, or `chore`.
  PR descriptions should summarize the change, motivation, user impact, and
  validation.
- For **every change**, identify and update all relevant documentation in the same
  branch. Check `README.md`, `wiki/`, `site/`, inline architecture notes, examples,
  and command/help text as applicable; do not treat code as complete while related
  docs are stale. If no documentation needs changing, explicitly confirm that the
  audit found no affected docs.
- Tests mirror source under `test/`, using Bun's runner and `ink-testing-library` for
  the TUI. `test/fixtures/sample-session.jsonl` is the canonical parse fixture.
- **Never run the tests from `git rebase -x`, a hook, or `git bisect run`** without
  clearing `GIT_DIR` and friends: suites run real `git commit`/`git push origin main`
  in temp repositories, and those variables redirect them to this one (it has
  overwritten the real `main` once). `test/setup.ts` (preloaded by `bunfig.toml`)
  refuses to start then.

## Release

CI (`.github/workflows/ci.yml`) runs lint, both typechecks, tests, a full build, and a
smoke run of the built binary (`scripts/smoke-binary.ts`; the release workflow repeats it
on the linux-x64 asset) on every push/PR, plus a `docs` job that builds the docs site (`bun run docs:build`, no
deploy) so a broken docs link fails the PR rather than the post-merge deploy. A pull
request that changes this publishable root package must also
carry a non-empty Changeset (`bun run changeset`); CI compares it to the base branch
and rejects missing release metadata. The generated `changeset-release/*` version PR
is exempt because it consumes those files.

**Releases are Changeset-driven and PR-gated.** Merging Changesets to `main` triggers
`.github/workflows/release.yml`, which opens or updates `chore: version packages` with
the package version and generated changelog. Merging that PR is the human approval of
the version. Only then does the same workflow re-run the complete quality gate,
cross-compile binaries for Linux (x64/arm64), macOS (x64/arm64), and Windows (x64),
generate and validate a `SHA256SUMS` manifest, sign a build-provenance attestation for
each binary (`actions/attest-build-provenance`, needing `id-token`/`attestations`
write), and create one `vX.Y.Z` GitHub release with auto-generated notes. Never push
a release tag manually. Release jobs are serialized and idempotent: an existing
release's tag must resolve to the publishing commit and it must contain the five
expected binaries plus `SHA256SUMS`, or the workflow fails without replacing public
assets. Every action is
pinned to a full commit SHA; Dependabot moves the pins and both Bun lockfiles. Protect `main` with required pull requests and reviewers; the workflow also
refuses to publish unless the commit is associated with a merged `changeset-release/*`
version PR, preventing a direct version push from bypassing approval.

**Cutting a release.** Invoke the `cut-release` skill (`.claude/skills/cut-release/`)
for the guided, gated procedure: create/merge the Changeset-bearing PR, then review
and merge the generated version PR. The compiled binary embeds the version produced by
that version PR; GitHub Actions creates its tag only after the release build succeeds.
