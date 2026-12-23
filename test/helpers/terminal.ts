import { EventEmitter } from "node:events";
import { render } from "ink";
import type { ReactNode } from "react";

/**
 * Ink on a fake terminal of a given size that can be resized while running.
 * `ink-testing-library` pins its stdout to 100 columns and no rows, so it cannot
 * show what 80×24 looks like, nor what a resize does.
 */
export function renderTerminal(tree: ReactNode, columns: number, rows: number) {
  let last = "";
  const stdout = Object.assign(new EventEmitter(), {
    columns,
    rows,
    // On exit Ink writes "" and waits until the stream says that it is written.
    write: (frame: string, written?: () => void) => {
      if (frame) last = frame;
      written?.();
      return true;
    },
  });
  let data: string | null = null;
  const noop = () => {};
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setEncoding: noop,
    setRawMode: noop,
    resume: noop,
    pause: noop,
    ref: noop,
    unref: noop,
    read: () => {
      const chunk = data;
      data = null;
      return chunk;
    },
  });
  const app = render(tree, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: Object.assign(new EventEmitter(), { write: noop }) as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  return {
    lastFrame: () => last,
    stdin: {
      write: (chunk: string) => {
        data = chunk;
        stdin.emit("readable");
      },
    },
    resize: (nextColumns: number, nextRows: number) => {
      Object.assign(stdout, { columns: nextColumns, rows: nextRows });
      stdout.emit("resize");
    },
    rerender: app.rerender,
    unmount: app.unmount,
    waitUntilExit: app.waitUntilExit,
  };
}
