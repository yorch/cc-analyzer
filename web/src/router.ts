import { useCallback, useEffect, useRef, useState } from "react";
import { markFocus, restoreFocus } from "./focus-mark.ts";
import { nextHash, paramAddsHistory, resolveHashParam } from "./hash-param.ts";
import { createScrollHistory, type ScrollWindow } from "./scroll-history.ts";
import { sessionRefOf } from "./session-ref.ts";

export type Route =
  | { name: "dashboard" }
  | { name: "insights" }
  | { name: "insightsProject"; id: string }
  | { name: "trends" }
  | { name: "tools" }
  | { name: "projects" }
  | { name: "sessions" }
  | { name: "project"; id: string }
  | { name: "session"; id: string }
  | { name: "notFound"; path: string };

/** A malformed escape (`%E0%A4%A`) must not throw during render — fall back to
 *  the raw segment, which simply won't match any id. */
function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parse(hash: string): Route {
  const path = hash.replace(/^#/, "").split("?")[0] ?? "";
  // Only hash paths are routes. A fragment that is not a path (an in-page
  // anchor such as `#main-content`) is not a missing page, so show the dashboard.
  if (!path.startsWith("/")) return { name: "dashboard" };
  const insightsProject = path.match(/^\/insights\/(.+)$/);
  if (insightsProject) return { name: "insightsProject", id: decode(insightsProject[1] as string) };
  if (path === "/insights") return { name: "insights" };
  if (path === "/trends") return { name: "trends" };
  if (path === "/tools") return { name: "tools" };
  if (path === "/projects") return { name: "projects" };
  if (path === "/sessions") return { name: "sessions" };
  const project = path.match(/^\/project\/(.+)$/);
  if (project) return { name: "project", id: decode(project[1] as string) };
  const session = path.match(/^\/session\/(.+)$/);
  if (session) return { name: "session", id: decode(session[1] as string) };
  if (path === "" || path === "/") return { name: "dashboard" };
  return { name: "notFound", path };
}

/** Owns every history write, and the scroll position and focus of every entry: a
 *  new page starts at the top, Back and Forward return to where the reader was. */
export const scrollHistory = createScrollHistory(window as unknown as ScrollWindow, {
  mark: markFocus,
  restore: restoreFocus,
});

/** `replace` rewrites the current history entry even for a section param. */
export type SetHashParam<T> = (next: T, how?: { replace?: boolean }) => void;

/** History writes emit no `hashchange`, so a write announces itself here and
 *  every other hook on the same key re-reads the URL. */
const PARAM_EVENT = "cc-hashparam";

/** Persist view controls in the hash query without triggering a route change.
 *  Section params (`tab`, `view`) add a history entry so Back undoes them;
 *  everything else rewrites the current one (see `paramAddsHistory`).
 *
 *  `fallback` and `allowed` are read through a ref, never through the effect's
 *  dependencies. A caller may pass an inline array (new identity every render);
 *  if that re-subscribed the `hashchange` listener each render, the route
 *  listener's re-render would remove this hook's listener *mid-dispatch*, and a
 *  listener removed before its turn is never called — the URL changed but the
 *  value stayed put. The subscription must depend on `key` alone. */
export function useHashParam<T extends string>(
  key: string,
  fallback: T,
  allowed?: readonly T[],
): [T, SetHashParam<T>] {
  const latest = useRef({ fallback, allowed });
  latest.current = { fallback, allowed };
  const read = useCallback(
    () =>
      resolveHashParam<T>(
        window.location.hash,
        key,
        latest.current.fallback,
        latest.current.allowed,
      ),
    [key],
  );
  const [value, setValue] = useState<T>(read);
  useEffect(() => {
    const onChange = () => setValue(read());
    window.addEventListener("hashchange", onChange);
    window.addEventListener(PARAM_EVENT, onChange);
    // The hash may have moved between render and subscription.
    onChange();
    return () => {
      window.removeEventListener("hashchange", onChange);
      window.removeEventListener(PARAM_EVENT, onChange);
    };
  }, [read]);
  const update = useCallback(
    (next: T, how?: { replace?: boolean }) => {
      const hash = nextHash(window.location.hash, key, next, latest.current.fallback);
      if (hash !== window.location.hash) {
        if (paramAddsHistory(key) && !how?.replace) scrollHistory.push(hash);
        else scrollHistory.replace(hash);
      }
      setValue(next);
      window.dispatchEvent(new Event(PARAM_EVENT));
    },
    [key],
  );
  return [value, update];
}

export function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parse(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parse(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

export const link = {
  dashboard: () => "#/",
  insights: () => "#/insights",
  insightsProject: (id: string) => `#/insights/${encodeURIComponent(id)}`,
  trends: () => "#/trends",
  tools: () => "#/tools",
  projects: () => "#/projects",
  sessions: () => "#/sessions",
  project: (id: string) => `#/project/${encodeURIComponent(id)}`,
  session: (id: string) => `#/session/${encodeURIComponent(id)}`,
  /** Link for an API session row, or undefined when nothing identifies it. */
  sessionRow: (row: { ref?: string | null; sessionId: string | null }): string | undefined => {
    const ref = sessionRefOf(row);
    return ref ? link.session(ref) : undefined;
  },
};
