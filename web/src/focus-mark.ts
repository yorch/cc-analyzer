// Which control had the keyboard on a history entry, so Back can return to it.
// The element itself is gone by then: the page is rendered again. So a mark says
// how to find its successor.

export interface FocusMark {
  tag: string;
  key: string;
  /** Which one, among controls that look the same. */
  nth: number;
}

/** A link is its target; anything else its id, or else its words. */
const keyOf = (el: Element): string =>
  el.getAttribute("href") ?? (el.id || (el.textContent ?? "").slice(0, 120));

const lookalikes = (tag: string, key: string): HTMLElement[] =>
  [...document.querySelectorAll<HTMLElement>(tag)].filter((el) => keyOf(el) === key);

export function markFocus(): FocusMark | undefined {
  let el: Element | null = document.activeElement;
  if (!el || el === document.body || el.id === "main-content") return undefined;
  // A tab takes the focus before its section shows. What this entry had is the
  // tab still selected.
  if (el.getAttribute("role") === "tab") {
    el = el.parentElement?.querySelector('[role="tab"][aria-selected="true"]') ?? el;
  }
  // A tooltip is gone by then: a link in one belongs to its grid.
  el = el.closest(".chart-tip")?.parentElement?.querySelector('[role="grid"]') ?? el;
  const tag = el.tagName.toLowerCase();
  const key = keyOf(el);
  return { tag, key, nth: lookalikes(tag, key).indexOf(el as HTMLElement) };
}

/** Focus the marked control. True once it had the focus already, so a caller
 *  that looks twice knows the page did not take it away again. */
export function restoreFocus(mark: FocusMark): boolean {
  const el = lookalikes(mark.tag, mark.key)[mark.nth];
  if (!el) return false;
  if (document.activeElement === el) return true;
  el.focus({ preventScroll: true });
  return false;
}
