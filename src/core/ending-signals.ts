/**
 * The signals that end cc-analyzer, minus those it was started to ignore.
 *
 * `nohup` starts a program with SIGHUP ignored, and a script's `&` does the same
 * with SIGINT and SIGQUIT. Listening replaces that for good: removing the listener
 * brings back the default action (terminate), not the ignore. So such a signal must
 * never be listened for, and the list has to be read before the first listener.
 */

import { dlopen, ptr } from "bun:ffi";

/** The numbers are the same on Linux and macOS. */
const NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGTERM: 15 } as const;
export type EndingSignal = keyof typeof NUMBERS;

let signals: readonly EndingSignal[] | undefined;

/** What to listen for. Asked once per process, before anything listens. */
export function endingSignals(): readonly EndingSignal[] {
  signals ??= readSignals();
  return signals;
}

/** What a shell reports for a process this signal ended. */
export const signalExitCode = (signal: EndingSignal): number => 128 + NUMBERS[signal];

/**
 * The system itself is asked (`sigaction` with nothing to set), because every
 * substitute guesses: macOS has no /proc, and "no terminal" is also true of a
 * service or a piped command, whose hangup must stop the Claude run. When it
 * cannot be asked, no signal counts as ignored: a `nohup` that stops too early is
 * noticed, a run nobody reads goes on costing money.
 */
function readSignals(): readonly EndingSignal[] {
  if (process.platform === "win32") return ["SIGHUP", "SIGINT", "SIGTERM"];
  const all = Object.keys(NUMBERS) as EndingSignal[];
  try {
    const libc = dlopen(
      process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
      {
        sigaction: { args: ["i32", "ptr", "ptr"], returns: "i32" },
      },
    );
    // `struct sigaction` starts with the handler on both; it is at most 152 bytes.
    const current = new BigUint64Array(32);
    const SIG_IGN = 1n;
    const listed = all.filter(
      (s) => libc.symbols.sigaction(NUMBERS[s], null, ptr(current)) !== 0 || current[0] !== SIG_IGN,
    );
    libc.close();
    return listed;
  } catch {
    return all;
  }
}
