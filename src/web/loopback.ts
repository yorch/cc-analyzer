// Shared by server.ts and api.ts (kept apart to avoid an import cycle).

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);

/** Normalize a bind address or `Host` header to its bare lowercase name, without
 *  port, brackets or trailing dot; undefined when it is not a host. Parses via
 *  the URL host grammar so odd IP spellings and ports normalize consistently. */
export function hostName(host: string): string | undefined {
  let h = host.trim().toLowerCase();
  // Bracket a bare IPv6 literal (multiple colons, unbracketed) — a bind address
  // like "::1" is legal but the URL host grammar needs the brackets.
  if (!h.startsWith("[") && (h.match(/:/g)?.length ?? 0) > 1) h = `[${h}]`;
  // Only `name[:port]` is a host: anything with a path, userinfo or query is not.
  if (!h || /[/\\?#@\s]/.test(h)) return undefined;
  let name: string;
  try {
    name = new URL(`http://${h}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (name.startsWith("[") && name.endsWith("]")) name = name.slice(1, -1);
  return name.replace(/\.$/, "") || undefined;
}

/** Whether a bind address / Host name is loopback. */
export function isLoopbackHost(host: string): boolean {
  const name = hostName(host);
  return name !== undefined && LOOPBACK.has(name);
}

const isIpLiteral = (name: string): boolean =>
  name.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(name);

/**
 * The `Host` check behind the DNS-rebinding defense: a hostile page can point
 * its own domain at this server, but the browser still sends that domain as
 * `Host`. So only names an outside site cannot own are accepted. A loopback bind
 * takes loopback names; an exposed one also takes IP literals (rebinding needs a
 * DNS name), the bind address, and this machine's hostname with its `.local`
 * form. `allowHosts` (`--allow-host`) adds names in both cases.
 */
export function hostChecker(opts: {
  loopbackOnly: boolean;
  bindHost?: string;
  machineName?: string;
  allowHosts?: string[];
}): (host: string | undefined) => boolean {
  const names = new Set<string>();
  const add = (raw: string | undefined) => {
    const name = raw ? hostName(raw) : undefined;
    if (name) names.add(name);
  };
  for (const h of opts.allowHosts ?? []) add(h);
  if (!opts.loopbackOnly) {
    add(opts.bindHost);
    add(opts.machineName);
    const short = opts.machineName?.split(".")[0];
    add(short);
    if (short) add(`${short}.local`);
  }
  return (host) => {
    const name = host ? hostName(host) : undefined;
    if (name === undefined) return false;
    return LOOPBACK.has(name) || names.has(name) || (!opts.loopbackOnly && isIpLiteral(name));
  };
}

/** Headers a proxy adds. Every `x-forwarded-*` one counts as well. */
const PROXY_HEADERS: ReadonlySet<string> = new Set([
  "forwarded",
  "via",
  "x-real-ip",
  "x-client-ip",
  "true-client-ip",
  "cf-connecting-ip",
]);

/**
 * Whether a request shows any sign of having come over the network. `Host` alone
 * is not enough: a proxy in front of a loopback bind may rewrite it (nginx does
 * by default), so its own headers count, and so does the address the browser
 * says the page was opened at (`Origin`, `Referer`). A loopback page address on
 * another port is local: a dev server or a local proxy.
 *
 * A proxy that rewrites `Host` and adds nothing cannot be told from a local
 * script; `serve --read-only` is the answer to that one.
 */
export function isRemoteRequest(headers: Headers): boolean {
  const host = headers.get("host");
  if (host !== null && !isLoopbackHost(host)) return true;
  for (const name of headers.keys()) {
    if (PROXY_HEADERS.has(name) || name.startsWith("x-forwarded-")) return true;
  }
  return ["origin", "referer"].some((name) => {
    const page = headers.get(name);
    if (!page) return false;
    try {
      return !isLoopbackHost(new URL(page).host);
    } catch {
      return true; // `Origin: null` and other values that name no local page
    }
  });
}
