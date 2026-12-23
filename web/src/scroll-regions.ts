/**
 * Gives a table that is wider or taller than its box a tab stop and a name, so the arrow
 * keys can scroll it. Chromium and Firefox focus such a box by themselves, but
 * announce no name; Safari does not focus it at all.
 *
 * Only while it scrolls, and only when nothing inside takes the focus: from a
 * link in the table the arrow keys scroll it already, and a stop that does
 * nothing is one more key press for everybody. Done for every `.tablewrap` in
 * one place rather than by each view, because the layout decides, not the view.
 */

import { updateScrollRegion } from "./scroll-region.ts";

/** What names a table: its disclosure, else the last heading before it. */
function regionName(box: Element): string {
  const summary = box.closest("details")?.querySelector("summary")?.textContent;
  if (summary) return summary.replace(/^View data: /, "").trim();
  let heading: Element | undefined;
  for (const h of document.querySelectorAll("main :is(h1, h2, h3, h4)"))
    if (h.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING) heading = h;
  return heading?.textContent?.trim() || "Table";
}

const updateAll = () => {
  for (const box of document.querySelectorAll(".tablewrap"))
    updateScrollRegion(box, () => regionName(box), box === document.activeElement);
};

export function watchScrollRegions(): void {
  let queued = false;
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      updateAll();
    });
  };
  new MutationObserver(queue).observe(document.body, { childList: true, subtree: true });
  // Opening a disclosure changes no element, only what is laid out.
  document.addEventListener("toggle", queue, true);
  window.addEventListener("resize", queue);
}
