---
"cc-analyzer": minor
---

Clearer command line, and sessions you can recognize:

- A session without a title is named after its first prompt, in every list, with joined emoji and Persian or Indic words intact. Redacted exports and digests still hide it.
- `sessions` shows and sorts by last activity, like the web app and TUI, not by file time. `--json` gains `lastActivity`.
- Projects that share an alias are one row in `projects`, and `sessions <alias>` lists them all. Two aliases inside one project directory are two rows, as in `stats`. Search finds a project by its alias in every interface.
- `projects` counts sessions whose main transcript is gone, and `analyze`, `doctor` and `export` open them.
- `doctor` lists the line numbers of damaged records.
- `cc-analyzer help <command>` shows one command's options. A mistyped command gets a one-line error with the likely name.
- After an update that changes the index, reports, lists, exports and lookups by alias say that it needs a rebuild instead of calling it empty or the name unknown. `index --check` says when there is no index yet.
- `index` reports sessions it kept because their files cannot be read, and what it archived first. `archive alias list` works while the archive is not connected.
- `serve` prints the addresses other devices can open, explains a busy port or a wrong `--host`, and its 403 page names the rejected host.
- `telemetry on` says when an environment variable still turns telemetry off.

The index is rebuilt once after this update: `serve` and the TUI do it when they start, otherwise run `cc-analyzer index`.
