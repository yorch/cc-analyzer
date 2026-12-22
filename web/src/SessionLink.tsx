import { link } from "./router.ts";

/** A session row's title, linked to that exact session (see `sessionRefOf`);
 *  plain text when nothing in the row identifies it. */
export function SessionLink({
  row,
}: {
  row: { ref?: string | null; sessionId: string | null; title: string | null };
}) {
  const text = row.title ?? row.sessionId ?? row.ref ?? "(untitled)";
  const href = link.sessionRow(row);
  return href ? <a href={href}>{text}</a> : text;
}
