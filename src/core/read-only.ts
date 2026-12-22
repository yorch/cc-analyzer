/**
 * Why `serve` answers a request read-only, in words for the person who hit it.
 * Bun-free: the server refuses with the same sentence the web app shows next to
 * the disabled control.
 */

/** `flag`: started with `--read-only`. `bind`: listening on a network address.
 *  `network`: this request came over the network or through a proxy. */
export type ReadOnlyReason = "flag" | "bind" | "network";

const SSH =
  "from another computer, forward the port with ssh -L 4317:localhost:4317 <computer> " +
  "and open http://localhost:4317";

export const READ_ONLY_TEXT: Record<ReadOnlyReason, string> = {
  flag:
    "This server was started with --read-only. For full access, start cc-analyzer serve " +
    "without it, or use the command line.",
  bind:
    "This server listens on a network address, so it is read-only for everyone. For full " +
    "access, start cc-analyzer serve without --host and open it on localhost of that computer; " +
    `${SSH}. The command line works too.`,
  network:
    "This page was opened over the network or through a proxy, so it is read-only. For full " +
    "access, open it on localhost of the computer that runs cc-analyzer serve; " +
    `${SSH}. The command line works too.`,
};
