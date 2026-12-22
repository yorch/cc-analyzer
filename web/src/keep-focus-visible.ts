/**
 * Keeps a keyboard-focused control visible inside sideways-scrolling strips and
 * tables, clear of a sticky first column.
 *
 * `scroll-padding` cannot do this: the browser does not scroll at all for a
 * control that is already partly inside the scroller, even when the rest of it
 * sits under the sticky column. Vertical clearance under the sticky section
 * tabs is CSS (`scroll-padding-top`, see styles.css), so this never moves the
 * page itself and stays out of the way of scroll restoration.
 */
import { revealDelta } from "./reveal-delta.ts";

/** Focus ring width plus its offset. */
const RING_PX = 5;

function reveal(el: Element) {
  const cell = el.closest("td, th") as HTMLTableCellElement | null;
  for (let box = el.parentElement; box && box !== document.body; box = box.parentElement) {
    if (box.scrollWidth <= box.clientWidth) continue;
    const overflow = getComputedStyle(box).overflowX;
    if (overflow !== "auto" && overflow !== "scroll") continue;
    let left = box.getBoundingClientRect().left + box.clientLeft;
    const right = left + box.clientWidth;
    const first = (cell?.parentElement as HTMLTableRowElement | null)?.cells[0];
    if (first && first !== cell && getComputedStyle(first).position === "sticky") {
      left = Math.max(left, first.getBoundingClientRect().right);
    }
    const r = el.getBoundingClientRect();
    box.scrollLeft += revealDelta(r.left - RING_PX, r.right + RING_PX, left, right);
  }
}

export function keepFocusVisible() {
  document.addEventListener("focusin", (event) => {
    const el = event.target;
    // Keyboard focus only: scrolling under a pointer would move the target.
    if (!(el instanceof Element) || !el.matches(":focus-visible")) return;
    // The browser's own focus scroll has already happened by now.
    reveal(el);
  });
}
