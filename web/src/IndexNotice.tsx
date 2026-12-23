import { useEffect } from "react";
import { INDEX_AGE_WARNING_MS, type IndexStatus } from "../../src/core/index-status-types.ts";
import { announce } from "./announce.tsx";
import { focusPage } from "./focus-new.ts";

function refreshedLabel(value: string | null): string {
  if (!value) return "unknown";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

/** `onHide`: a session that is still running keeps the index behind, so the
 *  reader can put this away. The footer keeps saying it. */
export function IndexNotice({
  status,
  onHide,
}: {
  status: IndexStatus | null;
  onHide: () => void;
}) {
  const old =
    status !== null &&
    (status.lastRefreshedAt === null || (status.ageMs ?? 0) >= INDEX_AGE_WARNING_MS);
  const headline = status?.stale
    ? "New ledger activity detected"
    : old
      ? "Index refresh recommended"
      : undefined;
  // Said once per headline: the counts below move with every live check.
  useEffect(() => {
    if (headline) announce(headline);
  }, [headline]);
  if (!status || !headline) return null;

  return (
    <aside className="index-notice" aria-label="Index freshness">
      <span className="index-notice-mark" aria-hidden="true">
        ◇
      </span>
      <div>
        <strong>{headline}</strong>
        <p>
          {status.stale
            ? `${status.added} new · ${status.changed} changed · ${status.deleted} deleted sessions`
            : `Last refreshed ${refreshedLabel(status.lastRefreshedAt)}`}
          {" · "}
          run <code>cc-analyzer index</code> on the computer that runs cc-analyzer; this page then
          updates by itself
        </p>
      </div>
      <button
        type="button"
        className="linklike"
        onClick={() => {
          focusPage();
          onHide();
        }}
      >
        Hide
      </button>
    </aside>
  );
}

export function IndexFreshness({ status }: { status: IndexStatus | null }) {
  if (!status) return null;
  return (
    <span className="index-freshness">
      index ·{" "}
      {status.stale ? "updates available" : `refreshed ${refreshedLabel(status.lastRefreshedAt)}`}
    </span>
  );
}
