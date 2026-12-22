---
title: "Archive Claude Code sessions across computers"
description: "Set up a private Git-backed archive for Claude Code transcripts, share it between computers, and merge projects with aliases."
---

# Archive sessions across computers

cc-analyzer can copy raw Claude Code session trees—including subagent transcripts—into a Git repository. Each computer contributes to the shared archive, and each computer builds its own local SQLite index from the live sessions and the archive. The index database itself is not shared.

> **Privacy:** Archives contain raw prompts and tool output. They are not encrypted, and Git history keeps previous versions after files change or are deleted. Use a private remote you trust. cc-analyzer commits locally but never pushes automatically.

## 1. Create the archive on the first computer

Create an empty private Git repository on the Git hosting service you use. Then choose a dedicated local path outside all Claude data directories:

```sh
cc-analyzer archive set ~/cc-archive
cc-analyzer archive run

git -C ~/cc-archive remote add origin <private-repository-url>
git -C ~/cc-archive push -u origin HEAD
```

`archive run` creates the directory (readable only by you) and initializes a Git repository if needed, copies the session trees, and commits them. A directory you created yourself keeps its permissions; the command warns when other users of the computer can read it. Starting with an empty remote avoids an unrelated initial commit to reconcile.

## 2. Connect another computer

Clone the repository and tell cc-analyzer to use that clone:

```sh
git clone <private-repository-url> ~/cc-archive
cc-analyzer archive set ~/cc-archive
cc-analyzer archive machine keep
cc-analyzer index
```

`archive machine keep` records a fresh identity for this computer. It is required
before this computer can archive or edit aliases, because the archive already holds another
computer's work and cc-analyzer never guesses which machine it is running on. If
this computer has archived into this repository *before* and only lost its local
state, adopt its existing id instead — see
[Machine identity](#_5-machine-identity-and-recovery).

If another computer in the archive reports the *same hostname* as this one,
`keep` refuses, because it cannot tell a new computer from one that lost its
identity. Confirm with `cc-analyzer archive machine keep --force` when it really
is a different computer.

The index reads archived sessions by default and counts each session's cost once, whichever computer holds it. Sessions are matched by project and session id, not by computer. A copy in the archive is left out only when another copy already holds everything in it, so a computer's archived copy of a session it still has live is not counted. If two copies differ, for example because the session was continued on another computer, both are kept: the session can then appear more than once and inflate activity counts. Its cost is still counted once, except briefly while a copy is unreadable (see Known limits below). See [How archived copies are matched](#how-archived-copies-are-matched).

### Which project an archived session belongs to

Claude Code deletes old transcripts after a while. The archived copies of this computer's own sessions then take their place in the *same* project, so a project keeps its full history on one page. This needs a recorded [machine identity](#_5-machine-identity-and-recovery) and the same Claude data directory still configured. Without either, the archived sessions are listed as a separate project until it is resolved; the totals are the same.

Sessions of other computers stay in projects of their own, even when the path is the same. Give the paths one [alias](#_3-give-the-same-project-one-name-on-each-computer) to combine them. Their Claude directory is shown by the name of the computer, for example `Work laptop: .claude`. The name comes from that computer's `machine.json`, so it appears once that computer has run `archive run` with this version, you have pulled, and you have run `cc-analyzer index`. Until then a short id stands in for it.

When several projects hold the same path, `cc-analyzer sessions <path>`, `export --project <path>`, and the web app list all of them and ask you to pick one.

`cc-analyzer archive show` lists the computers recorded in the archive. Each computer should appear once. A second directory for the same computer does not double its sessions in the index, but it keeps a second copy of its transcripts in the archive; see [Machine identity](#_5-machine-identity-and-recovery).

## 3. Give the same project one name on each computer

If a project has different working-directory paths on different computers, assign the same alias to each path. The easiest way is to run the command from the project directory whose path Claude Code records in its sessions:

```sh
cd /Users/alice/work/app
cc-analyzer archive alias current "Acme App"
```

Alias edits need a recorded identity on the computer making them. A computer that completed section 2 already has one. A computer that only ran `archive set` must run `cc-analyzer archive machine keep` (or `adopt`, see [Machine identity](#_5-machine-identity-and-recovery)) first. On another computer, pull the archive, then run the same command from that computer's project directory:

```sh
git -C ~/cc-archive pull
cd D:/work/app
cc-analyzer archive alias current "Acme App"
```

`archive alias current` stores the current directory as the path and commits the alias locally. Alternatively, set a path explicitly from any directory:

```sh
cc-analyzer archive alias set "/Users/alice/work/app" "Acme App"
```

Use `cc-analyzer archive alias list` to review mappings. Each computer keeps its own alias file, `machines/<id>/project-aliases.json`, and the effective alias for a path is the latest edit across all of them. After adding or changing one, push the archive and pull it on the other computers. A pull that is not a fast-forward is merged as described in [When a pull is not a fast-forward](#when-a-pull-is-not-a-fast-forward). Reindex after pulling so the project rollups use the updated mapping:

```sh
git -C ~/cc-archive push
# On each other computer:
git -C ~/cc-archive pull
cc-analyzer index
```

Only use the same alias for paths you deliberately want combined. Changing an alias re-analyzes only the sessions whose project label changed, not the whole portfolio.

## 4. Keep sessions in sync

Before archiving, pull first. `archive run` refuses to proceed when the repository has uncommitted changes, so finish or resolve local Git work before continuing. Files that an interrupted `archive run` left behind are the exception: the next run commits them.


```sh
git -C ~/cc-archive pull --ff-only
cc-analyzer archive run
git -C ~/cc-archive push
cc-analyzer index
```

Repeat on each computer as needed. To have ordinary index refreshes copy and commit changed sessions automatically, opt in once on each computer:

```sh
cc-analyzer archive index on
cc-analyzer index
git -C ~/cc-archive push
```

The opt-in still only commits locally; pushes remain manual. Turn it off with `cc-analyzer archive index off`.

If archiving fails, indexing still runs and prints why. A file that cannot be copied, or that would have to be written through a symbolic link inside the archive, is skipped and named, and the rest is archived; `archive run` then exits 1.

### When the archive is not available

If the archive directory is missing or empty, for example because its drive is not connected, reports and indexing carry on. The sessions and aliases already indexed from it stay as they were, a warning names the path, and nothing is archived. `archive run` and `archive alias set`, `current`, and `remove` stop with an error and write nothing, because a new, empty archive in that place would hide the real one. Reconnect the drive and run the command again. If the index was rebuilt in the meantime, for example by an upgrade, there is nothing left to keep: the warning says so, and the sessions found only in the archive return with the first `index` after it is back.

If the archive is really gone, or you want an empty one at the same path, say so:

```sh
cc-analyzer archive run --new
```

`--new` is needed only where an archive was used before. The first `archive run` at a new path does not need it, and it refuses a directory that already holds files.

To stop using the archive:

```sh
cc-analyzer archive unset
cc-analyzer index
```

This turns off archiving during index as well. The repository itself is not touched, but the next index drops the sessions that were read only from it. To use it again, run `cc-analyzer archive set <path>` with the same path, then `cc-analyzer index`.

### Exact copies on Windows

New archives contain a `.gitattributes` file that stops Git from rewriting line endings, and an older archive gains one on its next `archive run`. A computer that had already cloned the archive with `core.autocrlf` enabled should clone it again, because its converted copies no longer match the originals and are listed as separate sessions.

### When a pull is not a fast-forward

Each computer writes only under its own `machines/<id>/` directory. Once two computers have each committed, the archive histories have diverged, and `git pull --ff-only` fails. Reconcile with an ordinary merge:

```sh
git -C ~/cc-archive pull --no-rebase
cc-analyzer archive run
git -C ~/cc-archive push
cc-analyzer index
```

`--no-rebase` makes the merge explicit, so Git does not stop with a "need to specify how to reconcile divergent branches" error on a machine without a `pull.rebase` setting. Session files and alias files merge without conflicts, because every computer writes only under its own `machines/<id>/` directory.

### Alias edits and clock skew

Alias edits cannot conflict in Git. Each computer writes only its own alias file, so a pull merges them like any other file, and the effective alias for each path is the latest edit across all computers. A removal is recorded as a tombstone, so it wins over older labels. Each new edit is stamped later than any edit this computer can already see, so it wins even when this computer's clock is behind. Clocks that disagree can still let two edits to the same path, made at nearly the same time, resolve either way. Every computer resolves them the same way once they hold the same files. To make the other label win, run the alias command again on the computer whose edit lost.

Update every computer before editing aliases from more than one. An older cc-analyzer reads only the shared `project-aliases.json` at the archive root, so it does not see aliases written by this version. If it rewrites that root file, its entries are overridden by any per-computer edit to the same path. Nothing is lost, since this version never rewrites or deletes the root file, but the older value stops counting.

### When an alias file is unreadable

cc-analyzer reads every alias file strictly. A file that is not valid JSON, has the wrong `version`, or has an entry that does not match the format is an error, and so is a timestamp past 2200-01-01. Reading around a bad file would silently move sessions to different projects. `archive alias list` and `stats` print the error and exit 1, and the TUI and `serve` print it and exit 1 at startup. The message names the machine id that wrote the file. Each entry must be exactly one of a label or `"removed": true`:

```json
{
  "version": 2,
  "aliases": {
    "/Users/alice/work/app": { "label": "Acme App", "updatedAt": 1767225600000 },
    "/Users/alice/work/old": { "removed": true, "updatedAt": 1767225600000 }
  }
}
```

Recover in one of two ways:

```sh
# The bad edit was made on this computer and is not committed yet: discard it
git -C ~/cc-archive checkout -- machines/<id>/project-aliases.json

# Otherwise, on the computer that wrote the file, fix or revert it, commit, push,
# then pull here
```

`archive alias set`, `current`, and `remove` refuse to run while the repository has unfinished merge work, so finish the commit first. `archive alias list` only reads the files.

## 5. Machine identity and recovery

Each computer has a machine id, a UUID generated once and stored in cc-analyzer's state directory. `archive run` archives under that id, in `machines/<id>/roots/...`, and records the id, a label, the hostnames it has archived from, and the paths of its Claude directories in `machines/<id>/machine.json`. An alias edit writes the same record in the same commit as its alias file. The label defaults to the hostname. To name the computer:

```sh
cc-analyzer archive machine set "Work laptop"
cc-analyzer archive machine
```

`archive machine` with no argument prints this computer's id, label, hostname, and where the id comes from (`local` is saved; `unidentified` is not). A new label is written into the archive on the next `archive run`.

The id keeps one computer from appearing as two. If the state directory is lost (cleared, a fresh install, or a home directory restored from backup), the computer has no id. Earlier versions minted a new one and archived every session again under it, so the old directory looked like a different computer. In one 167-session portfolio, session and turn counts doubled while cost and API-call counts stayed correct, because usage is de-duplicated across files. The result was inflated activity numbers and a cost-per-session average that was too low, with nothing on screen to explain it. Sessions are now matched by session id, so a duplicate directory holding the same sessions no longer inflates the portfolio's session counts.

cc-analyzer never guesses which archived computer is this one. Without a local id it mints a throwaway id in memory and does not save it, so the problem is reported again on every run until you resolve it. Two computers can share a hostname and a data-directory path; a wrong guess would make two computers archive into one machine directory, mixing their raw transcripts in Git history. A wrong identity does not change any total the index shows.

When the archive already holds other machines, `cc-analyzer archive machine` and every `archive run` attempt report it on every run, listing each machine with its full id. A machine whose recorded hostnames include this computer's is marked as a suggestion; it is a hint, not a decision. `archive run` refuses, because it writes raw transcripts into permanent Git history. Reading does not depend on which id this computer holds, so every total stays the same either way. It shows up in two places. This computer's archived sessions are listed as a separate project instead of joining the live one. The other is archive-during-index (`archive index on`): an `index` that cannot copy because of the unresolved identity prints a warning and skips the copy, and the TUI and `serve` print the same warning at startup. Resolve it one of two ways:

```sh
# This computer is one of the listed machines (copy the full id)
cc-analyzer archive machine adopt <id>

# This is a genuinely new computer, none of the listed machines
cc-analyzer archive machine keep
```

`adopt` refuses an id whose recorded hostnames do not include this computer's, since that is the signature of claiming another live computer's identity. If this computer was renamed, add `--force`. `archive run` never adds this computer's hostname to a `machine.json` that names only other hosts, so a forced adoption does not become a recorded fact. An unidentified machine (no `machine.json`, see below) records no hostnames and is not blocked. A first-ever `archive run` against a repository with no commits needs neither command: it creates and saves the id itself. Any archive with history requires `adopt` or `keep`.

`keep` leaves every listed directory in place. If one of them is this computer, its transcripts are archived a second time under the new id, with no further warning, so `keep` requires `--force` when a listed machine records this computer's hostname, and restates what it passed over.

Neither `adopt` nor `keep` needs an index rebuild. After `adopt`, the next `cc-analyzer index` moves this computer's archived sessions into their live projects without reading them again. Upgrading to the version that introduced session-level matching rebuilds the index once on its own.

A stray `machines/<id>` directory can still appear, for example from a merge, a hand edit, or an earlier version. Only directories named with a UUID count as machines, for identity and for discovery alike, so a differently named directory is ignored rather than indexed as a second copy. To remove a duplicate UUID directory after adopting, then commit and push:

```sh
git -C ~/cc-archive rm -r machines/<duplicate-id>
git -C ~/cc-archive commit -m "Remove duplicate machine directory"
git -C ~/cc-archive push
```

Run `cc-analyzer archive run` after adopting, not before, so new sessions go to the adopted id.

Archives created before this version have no `machine.json` until each computer runs `cc-analyzer archive run` (or edits an alias) with it. Until then they record no hostnames, so they cannot be suggested. They still appear in `archive show`, marked unidentified, and in the candidate list that `archive machine` prints. Pick the right one by its id and adopt it by hand.

### How archived copies are matched

Copies of a session are matched by project directory and session id. Before a copy is left out of the index, another copy must hold everything in it: the parent transcript and every subagent transcript. Transcripts only grow, so a copy that is a prefix of another is redundant and is dropped. A copy that differs, for example one this computer continued after another computer archived it, is kept alongside the other. The index counts each API call once across the copies, so a kept copy never adds cost twice. Turn and tool counts can repeat the shared part when the copies differ.

The comparison reads only the last 64 KiB of each file, at the same offsets. A fork is always detected, however early it happened, because it changes every byte after the fork point. What the check can miss is an equal-length in-place edit located entirely before the last 64 KiB; append-only transcripts do not do that. Any read error keeps the copy, so when in doubt it keeps the copy.

**Truncated live files.** If Claude Code shrinks a live transcript so that it is a prefix of the archived copy, `archive run` keeps the archived file and reports the session as not updated. A complete transcript is not replaced with a shorter one. Git history would still hold the old version, but the index reads the working tree. A live file that grew or changed is copied as usual. If `cc-analyzer sessions <project>` finds nothing in a project because every session in it was dropped as redundant to another copy, typically an archived copy that holds them, it says so and names only the project that holds that copy. `cc-analyzer projects` shows both. Any other project with no sessions prints `No sessions found for project '<id>'.` and exits `1`, as does the redirect.

**Known limits.**

- If a Claude data directory cannot be listed, for example an unmounted volume or a missing `projects` directory, its sessions stay in the index from the last scan that could read it, and their archived copies stay hidden. While the directory is away, an archived copy that holds calls the indexed copy lacks is not counted, so the total is briefly short. It is not doubled, and it corrects itself once the directory is readable again, with no manual step. `cc-analyzer analyze <id>` opens the archived copy. The web session page for that id answers 404 with "session file is missing", and re-running `cc-analyzer index` does not change that until the directory is readable again.
- A subagent transcript that cannot be read is skipped and recorded only as a parse error, so `index` and `index --check` report nothing and the session stays indexed without it. The gap stays until that file is readable and the session changes, or `cc-analyzer index --rebuild` runs.
- A `cc-analyzer index --rebuild` while a transcript cannot be read can briefly count its calls twice. The rebuild clears the usage claims of every file it re-analyzes. The unreadable file keeps its old row and its old call count, and the other copies of the session re-claim those calls. Until the file reads again, the total is above the true figure (for example, 3 + 3 where 4 is true). It corrects itself on the first run that can read the file, with no manual step. `index --check` reports the index as stale until then. Without `--rebuild`, an unreadable transcript does not double-count its calls.
- A session with diverged copies has one index row per copy, and its activity counts can double. Its cost is counted once, except briefly as described in the first and third bullets above.
- A fork is always detected, but an equal-length in-place edit before the last 64 KiB is not (see above).

## 6. Archive size and Git history

Expect the archive to grow quickly. In one 167-session portfolio, the raw session trees were 222 MB in September and 1.6 GB two months later. Every computer keeps a full working-tree copy, so the working tree is the main disk cost.

Git history itself is cheap. In a test, ten successive snapshots of one growing 12 MB session took 28 MB as loose objects, but only 4.6 MB after `git gc`, which is less than the file itself. Transcripts are append-only text and pack well. Raw JSONL compresses about 4.4:1, so a clone transfers much less than the on-disk size suggests.

The cost to watch is loose objects that build up between `git gc` runs; in that test they were about six times the packed size. Run `git gc` on the archive periodically, and more often when `archive index on` commits on every index refresh:

```sh
git -C ~/cc-archive gc
```

## Related

- [Privacy and security](/guide/privacy)
- [CLI reference: archive](/docs/3-cli)

## Safety checks

The archive path must be a dedicated directory: `archive run` refuses a path that sits inside another Git repository, and it never writes through a symlinked destination (those files are skipped and listed as refused).
