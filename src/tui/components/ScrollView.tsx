import { Box, type DOMElement, useBoxMetrics, useInput } from "ink";
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { useLive } from "../useLive.ts";
import { ScrollRange } from "./ui.tsx";

/**
 * A fixed-height pane over content of any height. The content is measured after
 * layout, so wrapped lines count as the rows they really take, and it is never
 * squeezed: Ink shrinks the rows of an overflowing column on top of each other
 * unless the content opts out of shrinking.
 */
export function ScrollView({
  height,
  isActive,
  follow = false,
  topKey,
  onOverflow,
  children,
}: {
  /** Rows available, including the position indicator shown when content overflows. */
  height: number;
  isActive: boolean;
  /** Start at the end and stay there while content grows, until scrolled up. */
  follow?: boolean;
  /** A new value scrolls back to the top, where the result of a key press shows. */
  topKey?: number;
  /** Reports whether there is anything to scroll, for the key bar. */
  onOverflow?: (overflows: boolean) => void;
  children: ReactNode;
}) {
  const content = useRef<DOMElement>(null);
  const { height: total } = useBoxMetrics(content);
  const [pos, setPos, readPos] = useLive<number | "end">(follow ? "end" : 0);

  const overflows = total > height;
  const size = Math.max(1, overflows ? height - 1 : height);
  const max = Math.max(0, total - size);
  const offsetOf = (p: number | "end") => (p === "end" ? max : Math.min(p, max));
  const offset = offsetOf(pos);

  // A layout effect, so before the frame is drawn: a key pressed on seeing the
  // frame must not be undone.
  const shownKey = useRef(topKey);
  useLayoutEffect(() => {
    if (shownKey.current === topKey) return;
    shownKey.current = topKey;
    setPos(0);
  }, [topKey, setPos]);

  useEffect(() => {
    onOverflow?.(overflows);
    return () => onOverflow?.(false);
  }, [onOverflow, overflows]);

  useInput(
    (input, key) => {
      // Not `max`: Ink measures content only after drawing it, so what was just
      // added is not in there yet.
      if (input === "G") return setPos("end");
      const page = Math.max(1, size - 1);
      const delta =
        key.downArrow || input === "j"
          ? 1
          : key.upArrow || input === "k"
            ? -1
            : key.pageDown
              ? page
              : key.pageUp
                ? -page
                : input === "g"
                  ? -max
                  : 0;
      if (delta === 0) return;
      const next = Math.max(0, Math.min(offsetOf(readPos()) + delta, max));
      setPos(follow && next === max ? "end" : next);
    },
    { isActive },
  );

  return (
    <Box flexDirection="column" height={Math.max(1, height)} flexShrink={0}>
      <Box flexDirection="column" height={size} flexShrink={0} overflow="hidden">
        <Box ref={content} flexDirection="column" flexShrink={0} marginTop={-offset}>
          {children}
        </Box>
      </Box>
      {overflows && <ScrollRange offset={offset} size={size} total={total} hint="↑↓ scroll" />}
    </Box>
  );
}
