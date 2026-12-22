import { READ_ONLY_TEXT, type ReadOnlyReason } from "../../src/core/read-only.ts";
import { api } from "./api.ts";
import { useAsync } from "./useAsync.ts";

/** Why this browser gets read-only access, or undefined with full access. */
export function useReadOnly(): ReadOnlyReason | undefined {
  const access = useAsync(
    () => api.prefs().then(({ readOnly }) => ({ readOnly })),
    [],
    // Only the access state is cached: the preferences beside it can change.
    "read-only",
  );
  return access.data?.readOnly;
}

/** Sits beside a control the server would refuse: says so before the click, and
 *  how to do the same thing anyway. */
export function ReadOnlyNote({
  reason,
  what,
  command,
}: {
  reason: ReadOnlyReason;
  /** What is off, as the start of a sentence: "Bulk export". */
  what: string;
  command?: string;
}) {
  return (
    <details className="read-only-note">
      <summary>{what} is off in read-only mode. How to get full access</summary>
      <p>{READ_ONLY_TEXT[reason]}</p>
      {command && (
        <p>
          In a terminal: <code>{command}</code>
        </p>
      )}
    </details>
  );
}
