import { render } from "ink";
import { indexErrorMessage, openDb } from "../core/db.ts";
import {
  INDEX_REBUILD_MESSAGE,
  INDEX_WAIT_MESSAGE,
  refreshIndexIfNeeded,
  reindexWarnings,
} from "../core/index-refresh.ts";
import { inspectIndexStatus } from "../core/index-status.ts";
import type { ReindexResult } from "../core/indexer.ts";
import { loadIndexPricing } from "../core/repricing.ts";
import { App } from "./App.tsx";

/** Print the outcome of the startup index refresh (stderr, before the TUI takes the screen). */
export function reportRefresh(
  refreshed: ReindexResult | undefined,
  log: (message: string) => void = console.error,
): void {
  if (!refreshed) return;
  log(`Indexed ${refreshed.indexed} Claude Code sessions.`);
  for (const line of reindexWarnings(refreshed)) log(line);
}

/** Launch the interactive terminal UI. Returns the process exit code. */
export async function runTui(): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(
      "The interactive TUI needs a terminal (TTY). Use `cc-analyzer stats`, " +
        "`projects`, `sessions <id>`, or `analyze <id>` for non-interactive output.",
    );
    return 2;
  }
  const db = openDb();
  try {
    const { table } = await loadIndexPricing(db);
    const refreshed = await refreshIndexIfNeeded(db, {
      pricing: table,
      onProgress: (done, total) => {
        process.stderr.write(`\rBuilding the index ${done}/${total}...`);
      },
      onRebuild: () => console.error(INDEX_REBUILD_MESSAGE),
      onWait: () => console.error(INDEX_WAIT_MESSAGE),
    });
    if (refreshed && refreshed.total > 0) process.stderr.write("\n");
    reportRefresh(refreshed);
    // A strict alias-file read failure lands in the catch below, reported
    // cleanly instead of as a stack trace.
    const indexStatus = await inspectIndexStatus(db);
    const app = render(<App db={db} pricing={table} indexStatus={indexStatus} />);
    await app.waitUntilExit();
    return 0;
  } catch (error) {
    console.error(`error: ${indexErrorMessage(error)}`);
    return 1;
  } finally {
    db.close();
  }
}
