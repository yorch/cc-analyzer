import { useEffect } from "react";
import type { EvidenceSection } from "../../src/core/session-signals.ts";
import { sectionId } from "./evidence-link.ts";
import { scrollHistory, useHashParam } from "./router.ts";

/** Key under which a history entry remembers that its jump already happened. */
const LANDED = "section:landed";

/** Bring a section into view and give it the keyboard. */
export function showSection(section: string): boolean {
  const el = document.getElementById(sectionId(section as EvidenceSection));
  if (!el) return false;
  if (el instanceof HTMLDetailsElement) el.open = true;
  el.tabIndex = -1;
  el.scrollIntoView({ block: "start" });
  el.focus({ preventScroll: true });
  return true;
}

/**
 * Land a `?at=<section>` link on its section, once per visit. The entry
 * remembers it, so Back, Forward and reload return to where the reader had
 * scrolled instead of jumping again. Runs after every render because the
 * section appears only when its data has loaded.
 */
export function useSectionFocus(): void {
  const [at] = useHashParam<string>("at", "");
  useEffect(() => {
    if (!at || scrollHistory.shown(`${LANDED}:${at}`) > 0) return;
    if (showSection(at)) scrollHistory.setShown(`${LANDED}:${at}`, 1);
  });
}
