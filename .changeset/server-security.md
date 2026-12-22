---
"cc-analyzer": minor
---

A safer web server, installers and Claude handoff, and session links that open the right session.

- `serve` checks the host name of every request on every bind address, so a website cannot reach your transcripts through its own domain name. On a network bind, open the UI by IP address or by the machine's hostname. The new `--allow-host=<name>` (repeatable) accepts another name, such as a reverse proxy's.
- The web UI can no longer be framed by other sites, runs only its own scripts, and refuses API requests triggered by other sites.
- The install scripts stop without installing when the download cannot be verified. Before, any failure to fetch the checksums skipped the check, and the Windows script probably never ran it. `install.sh` also stops when it finds no `sha256sum`, `shasum` or `openssl` to check with. Only releases older than v0.3.0, which have no checksums, are exempt.
- Analyze with Claude Code gives the run the `Read` tool and nothing else. A Claude Code too old to support this is refused with a request to update it.
- Web API: sessions can be opened by a pasted `.jsonl` path, sessions that share an id each have their own reference, search reports how many sessions matched in total, errors always carry a readable message, and a rejected preferences change saves nothing.
- A `HEAD` request to `/api/export` no longer blocks later exports or leaves a temporary copy behind.
- `stats --json` includes the transcript `path` of each top session.
- Updated hono, zod and other dependencies with published security advisories.
