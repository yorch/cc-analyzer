import type { Database } from "bun:sqlite";
import { useEffect, useState } from "react";
import { readGeneration } from "../core/db.ts";

/** How often the TUI asks whether the index was written to. */
const POLL_MS = 2000;

/** The index's write counter, kept current while the TUI is open. */
export function useIndexGeneration(db: Database, pollMs = POLL_MS): number {
  const [generation, setGeneration] = useState(() => readGeneration(db));
  useEffect(() => {
    const timer = setInterval(() => {
      try {
        setGeneration(readGeneration(db));
      } catch {
        // Busy or closing: the next tick asks again.
      }
    }, pollMs);
    return () => clearInterval(timer);
  }, [db, pollMs]);
  return generation;
}
