// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.

/** The `{ error }` text the API writes for a person to act on ("Claude Code CLI
 *  not found…", "re-run `cc-analyzer index`"), when the body carries one. */
function serverMessage(body: unknown): string | undefined {
  const text = (body as { error?: unknown } | null | undefined)?.error;
  return typeof text === "string" && text.trim() ? text : undefined;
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
    super(serverMessage(body) ?? `${status} ${url}`);
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

/** What to print for a caught error: its message, without the "Error: " prefix
 *  `String(err)` adds in front of a sentence written for a person. */
export const errorText = (err: unknown): string =>
  err instanceof Error && err.message ? err.message : String(err);
