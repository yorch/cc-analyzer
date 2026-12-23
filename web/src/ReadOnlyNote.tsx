import { READ_ONLY_SCOPE, type ReadOnlyReason, readOnlyText } from "../../src/core/read-only.ts";
import { api } from "./api.ts";
import { useAsync } from "./useAsync.ts";

export interface ReadOnlyAccess {
  reason: ReadOnlyReason;
  port?: number;
}

/** Why this browser gets read-only access, or undefined with full access. */
export function useReadOnly(): ReadOnlyAccess | undefined {
  const access = useAsync(
    () =>
      api
        .prefs()
        .then(({ readOnly, port }): { readOnly?: ReadOnlyAccess } =>
          readOnly ? { readOnly: { reason: readOnly, port } } : {},
        ),
    [],
    // Only the access state is cached: the preferences beside it can change.
    "read-only",
  );
  return access.data?.readOnly;
}

/** Sits beside a control the server would refuse: says so before the click, and
 *  how to do the same thing anyway. */
export function ReadOnlyNote({
  access,
  what,
  command,
}: {
  access: ReadOnlyAccess;
  /** What is off, as the start of a sentence: "ZIP export". */
  what: string;
  command?: string;
}) {
  return (
    <details className="read-only-note">
      <summary>{what} is off in read-only mode. How to get full access</summary>
      <p>{readOnlyText(access.reason, access.port)}</p>
      <p>{READ_ONLY_SCOPE}</p>
      {command && (
        <p>
          In a terminal: <code>{command}</code>
        </p>
      )}
    </details>
  );
}
