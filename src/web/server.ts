import type { Database } from "bun:sqlite";
import { hostname as machineHostname } from "node:os";
import { Hono } from "hono";
import { unavailableArchiveWarning } from "../core/archive.ts";
import { type ClaudeRoot, claudeRoots } from "../core/claude-roots.ts";
import { indexErrorMessage, openDb } from "../core/db.ts";
import {
  INDEX_WAIT_MESSAGE,
  refreshIndexIfNeeded,
  reindexWarnings,
} from "../core/index-refresh.ts";
import { inspectIndexStatus } from "../core/index-status.ts";
import { INDEX_AGE_WARNING_MS } from "../core/index-status-types.ts";
import type { PricingTable } from "../core/pricing.ts";
import { isIndexEmpty } from "../core/queries.ts";
import { loadIndexPricing } from "../core/repricing.ts";
import { injectSpaTelemetry, spaTelemetryConfig } from "../core/telemetry.ts";
import { createApi } from "./api.ts";
import { hostChecker, isLoopbackHost } from "./loopback.ts";
import { openBrowser } from "./open-browser.ts";
import { hasSpa, spaHtml } from "./spa.ts";

export interface ServeOptions {
  port?: number;
  /** Bind address. Defaults to loopback; pass e.g. "0.0.0.0" to expose deliberately. */
  host?: string;
  /** Extra `Host` names to accept (reverse proxy, custom DNS name). */
  allowHosts?: string[];
  /** Refuse writes, Claude runs and bulk export for every request. */
  readOnly?: boolean;
  /** Incrementally refresh the index before serving. */
  refresh?: boolean;
  /** Open the local URL in the default browser after binding. */
  open?: boolean;
}

export { isLoopbackHost };

/**
 * Content-Security-Policy for the SPA document. The page is one self-contained
 * file, so every inline script (theme stamp, telemetry config, app bundle) is
 * allowed by the hash of its exact text and nothing else can run. Styles stay
 * `unsafe-inline`: the stylesheet is inlined and charts set style attributes.
 * The only outside connection is the telemetry endpoint, and only when enabled.
 */
export function spaCsp(html: string, telemetryEndpoint?: string): string {
  const hashes = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => {
    // The HTML parser normalizes newlines before the browser hashes the text.
    const text = (m[1] ?? "").replace(/\r\n?/g, "\n");
    return `'sha256-${new Bun.CryptoHasher("sha256").update(text).digest("base64")}'`;
  });
  const connect = ["'self'"];
  if (telemetryEndpoint) {
    try {
      connect.push(new URL(telemetryEndpoint).origin);
    } catch {
      // A malformed override just leaves telemetry blocked.
    }
  }
  return [
    "default-src 'none'",
    `script-src ${hashes.join(" ") || "'none'"}`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src data:",
    `connect-src ${connect.join(" ")}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * Compose the full web app (Host-header guard + JSON API + SPA fallback), pure
 * over its db/pricing inputs so it's testable without binding a port.
 */
export function createApp(
  db: Database,
  pricing: PricingTable,
  opts: {
    loopbackOnly: boolean;
    bindHost?: string;
    allowHosts?: string[];
    readOnly?: boolean;
  },
): Hono {
  const app = new Hono();

  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
  });

  // DNS-rebinding defense, on every bind address: a hostile page that
  // re-resolves its own domain to this server would otherwise get same-origin
  // access to the API. (Registered before the API routes so it wraps them.)
  const hostAllowed = hostChecker({ ...opts, machineName: machineHostname() });
  app.use("*", async (c, next) => {
    if (hostAllowed(c.req.header("host"))) return next();
    const message =
      "Forbidden: this server does not recognize the host name in the address. " +
      "Use localhost or the server's IP address, or restart `cc-analyzer serve` with --allow-host=<name>.";
    return c.req.path.startsWith("/api/") ? c.json({ error: message }, 403) : c.text(message, 403);
  });

  app.route(
    "/",
    createApi(db, pricing, { allowWrites: opts.loopbackOnly, readOnly: opts.readOnly }),
  );

  // Unknown API paths must fail as JSON, not fall through to the SPA HTML.
  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  // Inject the Plausible tag once (the telemetry setting is fixed for the
  // server's lifetime); omitted entirely when telemetry is opted out.
  const html = injectSpaTelemetry(spaHtml);
  const csp = spaCsp(html, spaTelemetryConfig()?.endpoint);

  // Serve the single-page app for everything that is not an API route.
  app.get("*", (c) => {
    if (hasSpa) {
      c.header("Content-Security-Policy", csp);
      return c.html(html);
    }
    return c.text(
      "Web UI is not built into this binary. Run `bun run build:web` (dev) or use a release build.",
      200,
    );
  });

  return app;
}

/** Why there is nothing to serve, in terms the reader can act on: where we
 *  looked, and how to look somewhere else. */
export function noSessionsMessage(roots: readonly Pick<ClaudeRoot, "path">[]): string {
  return [
    "No Claude Code sessions were found; nothing to serve. Searched:",
    ...roots.map((r) => `  ${r.path}`),
    "If your sessions live somewhere else, run: cc-analyzer claude-dir set <path>",
  ].join("\n");
}

/**
 * Start the local web server (JSON API + embedded SPA). Blocks until killed.
 * Returns a non-zero exit code when it cannot start (e.g. empty index).
 */
export async function runServe(opts: ServeOptions = {}): Promise<number> {
  const db = openDb();
  const { table } = await loadIndexPricing(db);
  const refreshed = await refreshIndexIfNeeded(db, {
    refresh: opts.refresh,
    pricing: table,
    onProgress: (done, total) => {
      process.stderr.write(`\rIndexing ${done}/${total}...`);
    },
    onWait: () => console.error(INDEX_WAIT_MESSAGE),
  });
  if (refreshed) {
    if (refreshed.total > 0) process.stderr.write("\n");
    console.error(
      `Indexed ${refreshed.indexed}, skipped ${refreshed.skipped}, ` +
        `deleted ${refreshed.deleted} (${refreshed.total} sessions).`,
    );
    for (const line of reindexWarnings(refreshed)) console.error(line);
  }
  if (isIndexEmpty(db)) {
    console.error(noSessionsMessage(claudeRoots()));
    db.close();
    return 1;
  }
  let indexStatus: Awaited<ReturnType<typeof inspectIndexStatus>>;
  try {
    indexStatus = await inspectIndexStatus(db);
  } catch (error) {
    // A strict alias-file read failure: report it cleanly instead of a stack trace.
    db.close();
    console.error(`error: ${indexErrorMessage(error)}`);
    return 1;
  }
  if (indexStatus.archiveUnavailable && !refreshed) {
    console.error(
      `warning: ${unavailableArchiveWarning(indexStatus.archiveUnavailable, indexStatus.archiveRowsKept)}`,
    );
  }
  if (indexStatus.stale) {
    console.error(
      `Index is behind: ${indexStatus.added} new, ${indexStatus.changed} changed, ` +
        `${indexStatus.deleted} deleted sessions. Restart with --refresh to update it.`,
    );
  } else if (indexStatus.lastRefreshedAt === null) {
    console.error("Index refresh time is unknown. Restart with --refresh to update it.");
  } else if ((indexStatus.ageMs ?? 0) >= INDEX_AGE_WARNING_MS) {
    console.error(
      "Index was last refreshed over 24 hours ago. Restart with --refresh to update it.",
    );
  }

  // An empty `--host=` is "unset": fall back to loopback rather than binding all interfaces.
  const hostname = opts.host?.trim() ? opts.host.trim() : "127.0.0.1";
  const loopbackOnly = isLoopbackHost(hostname);
  const app = createApp(db, table, {
    loopbackOnly,
    bindHost: hostname,
    allowHosts: opts.allowHosts,
    readOnly: opts.readOnly,
  });

  const port = opts.port ?? 4317;
  // `idleTimeout` is Bun's ceiling on how long a connection may go without any
  // bytes on the wire. The default (10s) is far too short for the
  // `/api/sessions/:id/analyze` handoff: Claude Code reads a large transcript
  // and streams *thinking* tokens we don't forward, so the response can sit
  // silent for a minute or more before its first visible text — long enough
  // that the default closes the socket mid-run and the SPA sees an empty body
  // ("nothing happens"). Raise it to Bun's max (255s); the route also emits a
  // newline heartbeat during those gaps so the stream survives even longer
  // silences (see the analyze route in api.ts).
  const server = Bun.serve({ port, hostname, idleTimeout: 255, fetch: app.fetch });
  const shownHost =
    hostname === "127.0.0.1" ? "localhost" : hostname.includes(":") ? `[${hostname}]` : hostname;
  const url = `http://${shownHost}:${server.port}`;
  console.log(`cc-analyzer web UI: ${url}  (Ctrl-C to stop)`);
  if (!loopbackOnly) {
    console.error(
      `warning: listening on ${hostname} — session transcripts are exposed to your network. Saving settings, Claude runs and bulk (ZIP) export are off; everything else, single-session reports included, can be read.`,
    );
  } else if (opts.readOnly) {
    console.log("Read-only: saving settings, Claude runs and bulk (ZIP) export are off.");
  }
  if (opts.open) {
    if (!loopbackOnly) {
      console.error("warning: --open ignored for a non-loopback host.");
    } else if (!openBrowser(url)) {
      console.error(`warning: could not open a browser; visit ${url}`);
    }
  }

  // Keep the process alive; Bun.serve runs until the process is killed.
  return await new Promise<never>(() => {});
}
