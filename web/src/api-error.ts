// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.

/** The `{ error }` text the API writes for a person to act on ("Claude Code CLI
 *  not found…", "re-run `cc-analyzer index`"), when the body carries one. */
function serverMessage(body: unknown): string | undefined {
  const text = (body as { error?: unknown } | null | undefined)?.error;
  return typeof text === "string" && text.trim() ? text : undefined;
}

/** The server is gone, or a proxy in front of it cannot reach it. */
export const UNREACHABLE =
  "Can’t reach the cc-analyzer server. Check that “cc-analyzer serve” is still running, then try again.";

/** What a proxy answers for a server that is not there. */
const GATEWAY_STATUS: ReadonlySet<number> = new Set([502, 503, 504]);

/** Browsers reject a refused or dropped connection with a bare "Failed to
 *  fetch". An aborted request is not a failure and passes through. */
export async function reachable(request: Promise<Response>): Promise<Response> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof TypeError) throw new Error(UNREACHABLE, { cause: error });
    throw error;
  }
}

/** Thrown for any non-2xx API response. `message` is the server's own sentence
 *  when it sent one, falling back to `"<status> <url>"`. `status` and the parsed
 *  `body` ride along so a call site can narrow a *specific* error shape (e.g.
 *  the ambiguous-project-id `409`) instead of matching message text. */
export class ApiError extends Error {
  readonly status: number;
  readonly url: string;
  readonly body: unknown;

  constructor(status: number, url: string, body: unknown) {
    super(
      serverMessage(body) ??
        (GATEWAY_STATUS.has(status) ? `${UNREACHABLE} (${status})` : `${status} ${url}`),
    );
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

/** What to print for a caught error: its message, without the "Error: " prefix
 *  `String(err)` adds in front of a sentence written for a person. */
export const errorText = (err: unknown): string =>
  err instanceof Error && err.message ? err.message : String(err);
