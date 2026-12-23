/** The rule behind scroll-regions.ts, apart from the browser so it can be tested. */

/** Anything a table can hold that takes the keyboard. */
const FOCUSABLE = "a[href], button, input, select, summary, [tabindex='0']";

/** The part of an element this needs; a test stands in for it without a DOM. */
export interface ScrollBox {
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  querySelector: (selector: string) => unknown;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
}

/** Make `box` a named stop, or take that back. `focused`: it has the focus now,
 *  which removing the stop would throw away. */
export function updateScrollRegion(box: ScrollBox, nameOf: () => string, focused = false): void {
  const scrolls = box.scrollWidth > box.clientWidth || box.scrollHeight > box.clientHeight;
  if (scrolls && !box.querySelector(FOCUSABLE)) {
    const name = `${nameOf()}, scrollable`;
    if (box.getAttribute("aria-label") === name) return;
    box.setAttribute("tabindex", "0");
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", name);
  } else if (box.getAttribute("tabindex") !== null && !focused) {
    for (const name of ["tabindex", "role", "aria-label"]) box.removeAttribute(name);
  }
}
