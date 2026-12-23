import type { Database } from "bun:sqlite";
import { useEffect, useState } from "react";
import { lastIndexScanAt } from "../core/index-status.ts";
import { indexRevision } from "../core/queries.ts";

/** How often the TUI asks whether the index changed. */
const POLL_MS = 2000;

export interface IndexRevision {
  /** Changes when the indexed rows do: what is on screen must be read again. */
  revision: string;
  /** Changes with every scan, also one that found nothing new. */
  scannedAt: number | null;
}

const read = (db: Database): IndexRevision => ({
  revision: indexRevision(db),
  scannedAt: lastIndexScanAt(db),
});

/** The index's revision, by the same rule as the web app's live check
 *  (`/api/live`), kept current while the TUI is open. */
export function useIndexRevision(db: Database, pollMs = POLL_MS): IndexRevision {
  const [state, setState] = useState(() => read(db));
  useEffect(() => {
    const timer = setInterval(() => {
      try {
        const next = read(db);
        setState((prev) =>
          prev.revision === next.revision && prev.scannedAt === next.scannedAt ? prev : next,
        );
      } catch {
        // Busy or closing: the next tick asks again.
      }
    }, pollMs);
    return () => clearInterval(timer);
  }, [db, pollMs]);
  return state;
}
