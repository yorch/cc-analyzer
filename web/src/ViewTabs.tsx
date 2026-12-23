import { type ReactNode, useEffect, useRef } from "react";
import type { SetHashParam } from "./router.ts";

export function ViewTabs<T extends string>({
  items,
  value,
  onChange,
  label,
  id,
  className = "view-nav",
}: {
  items: readonly T[];
  value: T;
  onChange: SetHashParam<T>;
  label: string;
  id: string;
  /** Visual variant: `view-nav` (default) or the session page's `tabs`. */
  className?: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  // On a narrow screen the strip scrolls sideways, and a link straight to a late
  // section left its tab out of view, so nothing looked selected. Moves the
  // strip only: `scrollIntoView` would scroll the page too.
  useEffect(() => {
    const strip = list.current;
    const tab = document.getElementById(`${id}-tab-${value}`);
    if (!strip || !tab) return;
    const offset = tab.getBoundingClientRect().left - strip.getBoundingClientRect().left;
    strip.scrollLeft += offset - (strip.clientWidth - tab.offsetWidth) / 2;
    // Back changed the section while the keyboard was on the tab it left.
    const focused = document.activeElement;
    if (focused !== tab && strip.contains(focused)) tab.focus({ preventScroll: true });
  }, [id, value]);
  // The tab the last arrow key selected. Arrowing on from it is one navigation:
  // it adds a single history entry, so one Back returns to where it began.
  const arrowed = useRef<T | null>(null);
  return (
    <div
      ref={list}
      className={className}
      role="tablist"
      aria-label={label}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) arrowed.current = null;
      }}
    >
      {items.map((item, index) => (
        <button
          type="button"
          key={item}
          id={`${id}-tab-${item}`}
          role="tab"
          aria-selected={value === item}
          // Only the active panel is mounted, so only it can be referenced.
          aria-controls={value === item ? `${id}-panel-${item}` : undefined}
          tabIndex={value === item ? 0 : -1}
          className={value === item ? "active" : ""}
          onClick={() => {
            arrowed.current = null;
            onChange(item);
          }}
          onKeyDown={(event) => {
            // Alt+Left is the browser's Back.
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            let nextIndex: number;
            if (event.key === "ArrowRight") nextIndex = (index + 1) % items.length;
            else if (event.key === "ArrowLeft")
              nextIndex = (index - 1 + items.length) % items.length;
            else if (event.key === "Home") nextIndex = 0;
            else if (event.key === "End") nextIndex = items.length - 1;
            else return;
            event.preventDefault();
            const next = items[nextIndex] as T;
            onChange(next, { replace: arrowed.current === value });
            arrowed.current = next;
            document.getElementById(`${id}-tab-${next}`)?.focus();
          }}
        >
          {item}
        </button>
      ))}
    </div>
  );
}

export function ViewPanel({
  id,
  view,
  children,
}: {
  id: string;
  view: string;
  children: ReactNode;
}) {
  return (
    <div id={`${id}-panel-${view}`} role="tabpanel" aria-labelledby={`${id}-tab-${view}`}>
      {children}
    </div>
  );
}
