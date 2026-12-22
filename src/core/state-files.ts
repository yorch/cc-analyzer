import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { stateDir } from "./paths.ts";

/**
 * How cc-analyzer writes its own state: private modes, atomic replacement, and
 * cross-process locks. The state holds copies of private data (prompt-derived
 * titles, paths), while Claude Code keeps its originals 0700/0600, so ours must
 * not be more readable than what it was derived from.
 */

/** Whether a mode lets the group or other users in (meaningless on Windows). */
export function isLooseMode(mode: number): boolean {
  return process.platform !== "win32" && (mode & 0o077) !== 0;
}

/** Drop group/other access from a path we own; best-effort. */
function tighten(path: string, mode: number): void {
  try {
    if (isLooseMode(statSync(path).mode)) chmodSync(path, mode);
  } catch {
    // Absent, or not ours to change: nothing more we can do.
  }
}

/**
 * Create the state dir (0700). An existing dir is tightened only at its default
 * location: a `CC_ANALYZER_STATE_DIR` may name a shared directory (`/tmp`) that
 * is not ours to chmod, and the files inside are private either way.
 */
export function ensureStateDir(): void {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  if (!process.env.CC_ANALYZER_STATE_DIR) tighten(stateDir(), 0o700);
}

/**
 * Create `path` empty and private when absent; tighten it when it exists.
 * An existing file is never opened: closing any descriptor on a SQLite file
 * drops the POSIX locks this process holds on it through another connection.
 */
export function ensurePrivateFile(path: string): void {
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    tighten(path, 0o600);
  }
}

/**
 * Replace a state file in one step (temp file + rename), so a crash or a full
 * disk leaves the old content rather than a truncated file. Throws on failure.
 */
export function writeStateFile(path: string, body: string): void {
  if (dirname(path) === stateDir()) ensureStateDir();
  else mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let target = path;
  try {
    // Keep a symlinked prefs.json (a dotfiles checkout) a symlink.
    target = realpathSync(path);
  } catch {}
  const temp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, body, { mode: 0o600 });
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Take a cross-process lock, waiting at most `waitMs`; returns its release
 * function, or undefined when someone else holds it.
 *
 * The lock is SQLite's own exclusive file lock on an otherwise empty database,
 * so the operating system drops it when the holder exits, however it dies:
 * there is no pid file to go stale, and it behaves the same on Linux, macOS,
 * and Windows. The empty file staying behind means nothing.
 */
export function tryLock(path: string, waitMs = 0): (() => void) | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path, { create: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${waitMs}`);
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if (String((error as { code?: unknown }).code).startsWith("SQLITE_BUSY")) return undefined;
    throw error;
  }
  return () => db.close();
}

const LOCK_POLL_MS = 100;

/** `tryLock` that waits without blocking the event loop; `onWait` fires once, on contention. */
export async function acquireLock(
  path: string,
  waitMs: number,
  onWait?: () => void,
): Promise<(() => void) | undefined> {
  const deadline = Date.now() + waitMs;
  let waited = false;
  for (;;) {
    const release = tryLock(path);
    if (release) return release;
    if (Date.now() >= deadline) return undefined;
    if (!waited) onWait?.();
    waited = true;
    await Bun.sleep(LOCK_POLL_MS);
  }
}
