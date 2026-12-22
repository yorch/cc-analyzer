import { useCallback, useRef, useState } from "react";

/**
 * State a key handler can read back at once. Ink delivers every key it finds in
 * one read of stdin before React renders again (a wheel sent as arrows, a laggy
 * SSH line), so a handler stepping from the rendered value moves once however
 * many keys arrived. `read()` returns what the previous key just set.
 */
export function useLive<T>(initial: T): [value: T, set: (next: T) => void, read: () => T] {
  const [value, setValue] = useState(initial);
  const latest = useRef(value);
  const set = useCallback((next: T) => {
    latest.current = next;
    setValue(() => next);
  }, []);
  const read = useCallback(() => latest.current, []);
  return [value, set, read];
}
