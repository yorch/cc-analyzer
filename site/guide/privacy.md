---
title: "Privacy & security of Claude Code analysis"
description: "Understand what cc-analyzer reads, writes, sends, and exposes: local-only analysis, telemetry opt-out, the transcript archive, and Claude handoff."
---

# Privacy and security

## Normal analysis stays local

Indexing, portfolio analytics, the TUI, and the local web app read Claude Code
files from your configured directories. cc-analyzer does not modify the source
transcripts or Claude configuration during ordinary analysis. Its own cache,
preferences, exports, update checks, and telemetry state live in the
cc-analyzer state directory. That directory and the index are readable
only by your user account, like Claude Code's own transcripts.

## Optional raw transcript archive

`cc-analyzer archive` is an explicit opt-in that copies raw session and
subagent JSONL into a dedicated local Git repository. You can also enable
copy-and-commit during index refreshes with `cc-analyzer archive index on`.
This archive is outside Claude's data directory and is intended to survive its
cleanup; the configured path must not overlap a Claude data directory. The
archive is **not encrypted**. If you push it to a remote such as GitHub, that
remote receives prompts, tool output, and other transcript content. A private
repository is still a remote copy, and Git history retains old versions after
files are updated or deleted. cc-analyzer never pushes automatically. Choose a
remote and retention policy you trust. See the [multi-computer archive setup
steps](/guide/archive) for the local setup and manual sync workflow.

There is no `archive forget` command. Once a session is archived, everything in
it, including a secret pasted into a prompt, stays in the Git history of the
archive and of every clone that has fetched it. Deleting the file from the
working tree does not remove it from history. Removing it takes a history
rewrite, for example with `git filter-repo`, run on the archive and then
coordinated on every clone and remote. Copies made before the rewrite are not
changed by it. Rotate any exposed credential as well.

## Optional Analyze-with-Claude handoff

`analyze --with-claude` and the web Analyze action intentionally start a normal
local Claude Code process to produce a retrospective. That process may send
session content to the model provider and may run your normal Claude hooks and
configuration. It does not resume the reviewed session and is not required for
ordinary analysis. Use it only when that processing is acceptable.

## Telemetry

Telemetry is anonymous and cookieless at the event-payload level: it reports
command, version, operating system, architecture, and coarse usage buckets,
not prompts or transcript content. Network requests necessarily expose normal
transport metadata such as IP address and User-Agent to the telemetry service.
Disable it with:

```sh
cc-analyzer telemetry off
export CC_ANALYZER_TELEMETRY=0
export DO_NOT_TRACK=1
```

## Web exposure

The web server binds to `127.0.0.1` by default. It checks the host name of every
request, so a website you visit cannot reach it through its own domain name. A
non-loopback `--host` exposes the unauthenticated dashboard and transcript routes to the network (preference
writes, ZIP export and the optional Claude handoff answer `403` on a
non-loopback host; single-session reports stay readable). Use a trusted network and add your
own access control if you intentionally expose it. On such a server, open the UI
by IP address or by the machine's hostname; `--allow-host=<name>` (repeatable)
accepts another name, such as a reverse proxy's.

To use the full app from another computer without exposing it, forward the port
with `ssh -L 4317:localhost:4317 <computer>` and open `http://localhost:4317`.

### Behind a reverse proxy

Use `--read-only` behind any proxy. It closes preference writes, Claude runs and
ZIP export for every request, however the request looks. It does not close
transcripts or single-session reports:

```sh
cc-analyzer serve --read-only --allow-host=cc.example.com
```

Make the proxy keep the original host name. nginx replaces it by default:

```nginx
location / {
  proxy_pass http://127.0.0.1:4317;
  proxy_set_header Host $host;   # nginx replaces Host unless told not to
}
```

cc-analyzer also treats a request as remote, and therefore read-only, when its
host name is not a local one, when it carries a forwarding header (`Forwarded`,
`X-Forwarded-*`, `X-Real-IP`, `Via`), or when `Origin` or `Referer` names a page
on another host. **A proxy that hides itself cannot be detected**: if it rewrites
`Host` and adds none of those headers, its requests look like those of a local
program. Without `--read-only`, whoever can reach such a proxy could change
settings, export everything, and start Claude runs on your account.

Read-only does not mean private. Transcripts and single-session reports can still
be read, and there is no login, so put authentication in the proxy.

See the [Web/API implementation reference](/docs/5-web-server-and-api) for
the detailed route and host-guard behavior.
