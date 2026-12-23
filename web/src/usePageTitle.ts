import { useEffect } from "react";
import { pageTitle } from "./page-title.ts";

/**
 * Name the page after what it shows. `App` sets the plain route name in a layout
 * effect; this runs later, so a view always has the last word.
 *
 * Never report a title to telemetry: it carries session and project names
 * (`view-path.ts` sends the route type only).
 */
export function usePageTitle(...parts: (string | null | undefined)[]): void {
  const title = pageTitle(...parts);
  useEffect(() => {
    document.title = title;
  }, [title]);
}
