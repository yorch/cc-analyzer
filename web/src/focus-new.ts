import { type MouseEvent, useLayoutEffect, useRef } from "react";

/** For a control that removes itself: the keyboard goes to the page, not nowhere. */
export function focusPage() {
  document.getElementById("main-content")?.focus({ preventScroll: true });
}

/** One entry of any list that grows by "Show more". */
const ENTRY = "tr, .item, .callblock, .transcript-item";
/** Entries whose own control names them; the others take the focus themselves. */
const NAMED_BY_CONTROL = "tr, .item";

/** The entries of `box`, without those of a data table folded inside it. */
const entriesIn = (box: Element): HTMLElement[] =>
  [...box.querySelectorAll<HTMLElement>(ENTRY)].filter(
    (el) => el.closest("details") === box.closest("details"),
  );

/**
 * After "Show more", the keyboard goes on at the first new entry. Otherwise it
 * stays on the button, now far below everything just revealed, or is lost with
 * the button when that was the last page. Call the result from the click, before
 * the state change.
 */
export function useFocusNew(): (event: MouseEvent<HTMLElement>) => void {
  const armed = useRef<{ box: HTMLElement; button: HTMLElement; before: Set<Element> } | null>(
    null,
  );
  useLayoutEffect(() => {
    const last = armed.current;
    armed.current = null;
    if (!last) return;
    const added = entriesIn(last.box).find((el) => !last.before.has(el));
    const control = added?.matches(NAMED_BY_CONTROL)
      ? added.querySelector<HTMLElement>("a[href], button")
      : null;
    const target = control ?? added ?? (last.button.isConnected ? null : last.box);
    if (!target) return;
    if (target !== control) target.tabIndex = -1;
    // It appears where the button was, so it is on screen already.
    target.focus({ preventScroll: true });
  });
  return (event) => {
    const button = event.currentTarget;
    const box = button.closest(".loadmore")?.parentElement;
    if (box) armed.current = { box, button, before: new Set(entriesIn(box)) };
  };
}
