import { Text as InkText } from "ink";
import { Children, type ComponentProps } from "react";
import { stripControl } from "../../core/terminal-text.ts";

/**
 * Ink's `Text` with every string stripped of terminal control sequences. Titles,
 * prompts, tool names and Claude's output are untrusted, and Ink writes whatever
 * it is given, so the TUI prints text only through this component: a line added
 * later cannot forget to sanitize. A test keeps Ink's own `Text` out of `src/tui`.
 */
export function Text({ children, ...props }: ComponentProps<typeof InkText>) {
  return (
    <InkText {...props}>
      {Children.map(children, (child) => (typeof child === "string" ? stripControl(child) : child))}
    </InkText>
  );
}
