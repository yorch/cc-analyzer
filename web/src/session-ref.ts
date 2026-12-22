// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.

/** The id a session row links by. `ref` is the server's unique reference (the
 *  transcript's file name): a continuation file repeats its parent's
 *  `sessionId`, so linking by that alone opened the parent from both rows. The
 *  fallback keeps rows from a server that sends no `ref` working. */
export const sessionRefOf = (row: {
  ref?: string | null;
  sessionId: string | null;
}): string | null => row.ref || row.sessionId || null;

/** The session a reader means by an id or a pasted transcript path. The API
 *  only ever looks ids up in the index (it reads no path a browser sends), so a
 *  path is reduced to the id in its file name; a subagent transcript belongs to
 *  the session whose directory it sits in. */
export function sessionRefFromInput(input: string): string {
  const text = input.trim().replace(/^(["'])(.*)\1$/, "$2");
  const parts = text.split(/[\\/]/).filter(Boolean);
  const last = parts.at(-1) ?? "";
  if (parts.length > 2 && parts.at(-2) === "subagents") return parts.at(-3) as string;
  return last.replace(/\.jsonl$/i, "");
}
