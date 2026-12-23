import { useStdout } from "ink";
import { useEffect, useState } from "react";

export interface TermSize {
  columns: number;
  rows: number;
}

/** Ink types its stdout as any stream; only a terminal has a size. */
function sizeOf(stdout: NodeJS.WritableStream & Partial<TermSize>): TermSize {
  return { columns: stdout.columns ?? 80, rows: stdout.rows ?? 24 };
}

/**
 * Live terminal size, updated on resize. Falls back to 80×24 when unknown, where
 * Ink's own `useWindowSize` would ask the terminal this process was started from.
 */
export function useTermSize(): TermSize {
  const { stdout } = useStdout();
  const [size, setSize] = useState<TermSize>(() => sizeOf(stdout));

  useEffect(() => {
    const onResize = () => setSize(sizeOf(stdout));
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);

  return size;
}

export type LayoutMode = "full" | "compact" | "narrow";

/**
 * Responsive layout mode from terminal width:
 * - `full`    (≥100 cols): nav rail with labels + two panes
 * - `compact` (90–99):     nav rail as an icon strip + two panes
 * - `narrow`  (<90):       single pane, rail hidden (degrades to the old stack)
 */
export function layoutMode(columns: number): LayoutMode {
  if (columns >= 100) return "full";
  if (columns >= 90) return "compact";
  return "narrow";
}
