// Scroll position per history entry. DOM-free (the browser is reached through a
// structural type) so the root typecheck and the tests can import it.
//
// The browser's own restoration cannot work here: a route renders "Loading…"
// first, so at the moment Back fires the page is too short to scroll. Each
// history entry therefore carries a key in `history.state`, the last scroll
// position is remembered against it, and going back re-applies that position as
// the content grows tall enough.
//
// A list opened further with "Show more" would come back at its first chunk, too
// short to hold the old position, so the entry carries those counts as well.
//
// Focus follows the same path: the control that had the keyboard when the reader
// left an entry gets it back when they return.

type Listener = (event: { type: string }) => void;

export interface ScrollWindow {
  scrollY: number;
  innerHeight: number;
  scrollTo(x: number, y: number): void;
  addEventListener(type: string, fn: Listener): void;
  history: {
    state: unknown;
    scrollRestoration: string;
    pushState(state: unknown, unused: string, url: string): void;
    replaceState(state: unknown, unused: string, url?: string): void;
  };
  location: { hash: string };
  document: { documentElement: { scrollHeight: number } };
  sessionStorage: { getItem(k: string): string | null; setItem(k: string, v: string): void };
  setTimeout(fn: () => void, ms: number): unknown;
}

/** How the page names a focused control and finds it again (see focus-mark.ts). */
export interface FocusKeeper<M> {
  mark(): M | undefined;
  /** True once the marked control holds the focus. */
  restore(mark: M): boolean;
}

const STATE_KEY = "ccEntry";
const SHOWN_KEY = "ccShown";
const STORAGE_KEY = "cc-scroll";
/** How long Back keeps trying to reach the old position while content loads. */
export const RESTORE_MS = 5000;
const RESTORE_STEP_MS = 50;
/** Any of these means the reader has taken over; stop moving the page. */
const TAKEOVER = ["wheel", "touchstart", "keydown", "pointerdown"];

const keyOf = (state: unknown): string | undefined => {
  const key = (state as Record<string, unknown> | null)?.[STATE_KEY];
  return typeof key === "string" ? key : undefined;
};
const shownIn = (state: unknown): Record<string, number> => {
  const shown = (state as Record<string, unknown> | null)?.[SHOWN_KEY];
  return typeof shown === "object" && shown !== null ? (shown as Record<string, number>) : {};
};
const pathOf = (hash: string): string => hash.split("?")[0] ?? "";

export interface ScrollHistory {
  /** Add a history entry for `hash`, keeping the current scroll position. */
  push(hash: string): void;
  /** Rewrite the current entry's `hash`. */
  replace(hash: string): void;
  /** How many rows of the list `name` this entry had open, or 0. */
  shown(name: string): number;
  /** Remember that the list `name` now shows `count` rows. */
  setShown(name: string, count: number): void;
}

export function createScrollHistory<M>(win: ScrollWindow, focus?: FocusKeeper<M>): ScrollHistory {
  const marks = new Map<string, M | undefined>();
  let positions: Record<string, number> = {};
  try {
    positions = JSON.parse(win.sessionStorage.getItem(STORAGE_KEY) ?? "{}") ?? {};
  } catch {
    // Storage blocked or corrupt: start empty.
  }
  let serial = 0;
  const newKey = () => `${Date.now().toString(36)}-${serial++}`;
  let path = pathOf(win.location.hash);
  let current = "";
  /** Identifies the active restore; bumping it cancels any earlier one. */
  let restoring: number | null = null;
  let restoreId = 0;
  /** The active restore has not reached its scroll position yet. */
  let moving = false;
  const stop = () => {
    restoring = null;
    moving = false;
  };

  const restore = (y: number, mark?: M) => {
    const id = ++restoreId;
    restoring = id;
    moving = true;
    const deadline = Date.now() + RESTORE_MS;
    let settled = false;
    let focused = mark === undefined;
    const attempt = () => {
      if (restoring !== id) return;
      if (moving) {
        const max = win.document.documentElement.scrollHeight - win.innerHeight;
        win.scrollTo(0, Math.min(y, Math.max(max, 0)));
        // Reaching it once is not enough: the outgoing page may still be on
        // screen, about to be replaced by a short one. Two looks in a row is.
        const reached = max >= y;
        moving = !(reached && settled);
        settled = reached;
      }
      if (!focused && mark !== undefined) focused = focus?.restore(mark) ?? true;
      if ((!moving && focused) || Date.now() >= deadline) {
        stop();
        return;
      }
      win.setTimeout(attempt, RESTORE_STEP_MS);
    };
    win.setTimeout(attempt, RESTORE_STEP_MS);
  };

  /** Give the current entry a key (a link click creates one without). */
  const adopt = (y: number) => {
    stop();
    current = newKey();
    positions[current] = y;
    win.history.replaceState({ [STATE_KEY]: current }, "");
  };

  win.history.scrollRestoration = "manual";
  const reloaded = keyOf(win.history.state);
  if (reloaded === undefined) adopt(0);
  else {
    current = reloaded;
    if (positions[reloaded]) restore(positions[reloaded]);
  }

  // `hashchange` covers link clicks, hand edits and Back/Forward alike. A
  // traversal lands on an entry that already has a key; a new entry has none.
  win.addEventListener("hashchange", () => {
    const key = keyOf(win.history.state);
    const nextPath = pathOf(win.location.hash);
    const changedPage = nextPath !== path;
    path = nextPath;
    // Nothing is rendered yet, so the focus is still where the reader left it.
    marks.set(current, focus?.mark());
    if (key !== undefined) {
      current = key;
      restore(positions[key] ?? 0, marks.get(key));
      return;
    }
    adopt(changedPage ? 0 : win.scrollY);
    if (changedPage) win.scrollTo(0, 0);
  });
  win.addEventListener("scroll", () => {
    // While restoring, a short "Loading…" page clamps the scroll to 0; recording
    // that would erase the very position being restored.
    if (!moving) positions[current] = win.scrollY;
  });
  for (const type of TAKEOVER) {
    win.addEventListener(type, stop);
  }
  win.addEventListener("pagehide", () => {
    try {
      win.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(positions));
    } catch {
      // Quota or blocked storage: only the reload case loses its position.
    }
  });

  return {
    push(hash) {
      const y = win.scrollY;
      positions[current] = y;
      marks.set(current, focus?.mark());
      stop();
      current = newKey();
      positions[current] = y;
      // Same page, new section: lists that stay on screen keep their rows, so
      // the new entry has to know about them too.
      const kept = pathOf(hash) === path ? shownIn(win.history.state) : {};
      win.history.pushState({ [STATE_KEY]: current, [SHOWN_KEY]: kept }, "", hash);
      path = pathOf(hash);
    },
    replace(hash) {
      win.history.replaceState(win.history.state, "", hash);
      path = pathOf(hash);
    },
    shown(name) {
      const count = shownIn(win.history.state)[name];
      return typeof count === "number" ? count : 0;
    },
    setShown(name, count) {
      const state = win.history.state as Record<string, unknown> | null;
      const shown = { ...shownIn(state), [name]: count };
      win.history.replaceState({ ...state, [SHOWN_KEY]: shown }, "");
    },
  };
}
