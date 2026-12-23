/**
 * Why `serve` answers a request read-only, in words for the person who hit it.
 * Bun-free: the server refuses with the same sentence the web app shows next to
 * the disabled control.
 */

/** `flag`: started with `--read-only`. `bind`: listening on a network address.
 *  `network`: this request came over the network or through a proxy. */
export type ReadOnlyReason = "flag" | "bind" | "network";

/** What read-only access turns off, and what it leaves open. */
export const READ_ONLY_SCOPE =
  "Saving settings, Claude runs and ZIP export are off. Everything else can still be read by " +
  "whoever reaches this server, transcripts and single-session reports included.";

/** The refusal, naming the port `serve` listens on (a placeholder when unknown). */
export function readOnlyText(reason: ReadOnlyReason, port: number | string = "<port>"): string {
  const ssh =
    `from another computer, forward the port with ssh -L ${port}:localhost:${port} <computer> ` +
    `and open http://localhost:${port}`;
  const text: Record<ReadOnlyReason, string> = {
    flag:
      "This server was started with --read-only. For full access, start cc-analyzer serve " +
      "without it, or use the command line.",
    bind:
      "This server listens on a network address, so it is read-only for everyone. For full " +
      "access, start cc-analyzer serve without --host and open it on localhost of that computer; " +
      `${ssh}. The command line works too.`,
    network:
      "This page was opened over the network or through a proxy, so it is read-only. For full " +
      "access, open it on localhost of the computer that runs cc-analyzer serve; " +
      `${ssh}. The command line works too.`,
  };
  return text[reason];
}
