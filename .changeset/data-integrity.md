---
"cc-analyzer": minor
---

Safer index, archive, and settings files.

- **Archive:** an interrupted or failed `archive run` no longer blocks every later run and index refresh; the next run commits what it left behind. One file that cannot be copied no longer costs the rest of the batch its backup. Skipped files (including those behind a symbolic link in the archive) are listed, and `archive run` then exits 1. The user's commit signing, hooks, line-ending conversion, and inherited `GIT_DIR`-style variables no longer affect archive commits.
- **New `archive unset`** stops using the archive. A missing archive (an unplugged drive) no longer breaks `stats`, `index`, `projects`, or `serve`: the sessions and aliases already indexed from it are kept, with a warning. When there is nothing to keep because an upgrade emptied the index, the warning says that they are missing until the archive is back. Indexing never starts a second archive in place of one that is not connected, including on the first run after this upgrade.
- **Index:** two processes indexing at once can no longer double-count calls or fail with "database is locked"; the second waits. A damaged index is set aside and replaced by `index` wherever the damage is, and other commands name the file and what to run. Calls that a session's other copy must take over are picked up when an unplugged archive or drive returns, also after `--rebuild`, and `index --check` no longer reports work that cannot be done until then. An unreadable project folder keeps its sessions in the index. Sessions that fail to index are named, with the reason.
- **Settings:** `prefs.json` is written atomically, a setting that cannot be saved is an error instead of a false success, and a damaged file stops `index` instead of silently dropping the configured directories. A damaged `telemetry.json` reads as opted out.
- **Privacy:** cc-analyzer's state directory, index, and new archives are readable only by you.
- Archived sessions show when they were last active, not when they were copied. The same Claude directory listed twice through a symlink is read once.
- When no sessions are found, `index`, `stats`, `audit`, `insights`, and `report` say where they looked and how to change it, and `claude-dir set` warns about a directory without `projects/`.
