import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { createScrollHistory, type ScrollWindow } from "../../web/src/scroll-history.ts";

/** Just enough browser: a history stack, a scrollable page, and events. */
function fakeWindow() {
  const listeners = new Map<string, ((e: { type: string }) => void)[]>();
  const emit = (type: string) => {
    for (const fn of listeners.get(type) ?? []) fn({ type });
  };
  const stack: { state: unknown; hash: string }[] = [{ state: null, hash: "" }];
  let at = 0;
  const entry = () => stack[at] as { state: unknown; hash: string };
  const storage = new Map<string, string>();
  const win = {
    scrollY: 0,
    innerHeight: 1000,
    scrollTo(_x: number, y: number) {
      const max = Math.max(win.document.documentElement.scrollHeight - win.innerHeight, 0);
      const next = Math.min(y, max);
      if (next === win.scrollY) return;
      win.scrollY = next;
      emit("scroll");
    },
    addEventListener(type: string, fn: (e: { type: string }) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    history: {
      get state() {
        return entry().state;
      },
      scrollRestoration: "auto",
      pushState(state: unknown, _u: string, url: string) {
        stack.splice(++at, Number.POSITIVE_INFINITY, { state, hash: url });
      },
      replaceState(state: unknown, _u: string, url?: string) {
        stack[at] = { state, hash: url ?? entry().hash };
      },
    },
    get location() {
      return { hash: entry().hash };
    },
    document: { documentElement: { scrollHeight: 5000 } },
    sessionStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
    },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  } satisfies ScrollWindow;
  /** The page's height changes, and the browser clamps the scroll to it. */
  const setHeight = (h: number) => {
    win.document.documentElement.scrollHeight = h;
    win.scrollTo(0, win.scrollY);
  };
  return {
    win,
    emit,
    setHeight,
    length: () => stack.length,
    click(hash: string) {
      stack.splice(++at, Number.POSITIVE_INFINITY, { state: null, hash });
      emit("hashchange");
    },
    go(delta: number) {
      at += delta;
      emit("hashchange");
    },
  };
}

describe("scroll history", () => {
  beforeEach(() => void jest.useFakeTimers());
  afterEach(() => void jest.useRealTimers());

  test("a new page starts at the top; Back returns once the page is tall enough", () => {
    const b = fakeWindow();
    createScrollHistory(b.win);
    b.win.scrollTo(0, 3000);
    b.click("#/session/x");
    expect(b.win.scrollY).toBe(0);

    b.go(-1);
    b.setHeight(1000); // "Loading…"
    jest.advanceTimersByTime(500);
    expect(b.win.scrollY).toBe(0);
    b.setHeight(5000);
    jest.advanceTimersByTime(200);
    expect(b.win.scrollY).toBe(3000);
  });

  test("the outgoing page being tall enough does not end the restore early", () => {
    const b = fakeWindow();
    createScrollHistory(b.win);
    b.win.scrollTo(0, 3000);
    b.click("#/session/x");
    b.go(-1);
    jest.advanceTimersByTime(60); // reached on the old, still-mounted page
    b.setHeight(1000);
    jest.advanceTimersByTime(300);
    b.setHeight(5000);
    jest.advanceTimersByTime(200);
    expect(b.win.scrollY).toBe(3000);
  });

  test("the reader scrolling cancels a pending restore", () => {
    const b = fakeWindow();
    createScrollHistory(b.win);
    b.win.scrollTo(0, 3000);
    b.click("#/session/x");
    b.setHeight(1000);
    b.go(-1);
    jest.advanceTimersByTime(100);
    b.emit("wheel");
    b.setHeight(5000);
    b.win.scrollTo(0, 200);
    jest.advanceTimersByTime(6000);
    expect(b.win.scrollY).toBe(200);
  });

  test("push adds an entry and keeps the position; replace adds none", () => {
    const b = fakeWindow();
    const h = createScrollHistory(b.win);
    b.win.scrollTo(0, 800);
    h.push("#/?tab=turns");
    expect(b.length()).toBe(2);
    expect(b.win.scrollY).toBe(800);
    b.win.scrollTo(0, 2500);
    h.replace("#/?tab=turns&q=x");
    expect(b.length()).toBe(2);
    expect(b.win.location.hash).toBe("#/?tab=turns&q=x");
    b.go(-1);
    jest.advanceTimersByTime(200);
    expect(b.win.scrollY).toBe(800);
    b.go(1);
    jest.advanceTimersByTime(200);
    expect(b.win.scrollY).toBe(2500);
  });

  test("the rows a list had open belong to the entry, through replace and reload", () => {
    const b = fakeWindow();
    const h = createScrollHistory(b.win);
    b.click("#/session/x");
    expect(h.shown("turns")).toBe(0);
    h.setShown("turns", 400);
    h.setShown("timeline", 60);
    h.replace("#/session/x?sort=cost");
    b.win.scrollTo(0, 3500);

    // Another section of the same page keeps them: its lists may still be mounted.
    h.push("#/session/x?tab=tools");
    expect(h.shown("turns")).toBe(400);
    h.setShown("turns", 500);
    b.click("#/session/y");
    expect(h.shown("turns")).toBe(0);

    b.go(-2);
    expect(h.shown("turns")).toBe(400);
    expect(h.shown("timeline")).toBe(60);
    jest.advanceTimersByTime(200);
    expect(b.win.scrollY).toBe(3500); // the entry kept its scroll key as well
    expect(createScrollHistory(b.win).shown("turns")).toBe(400); // reload
  });

  test("the control that had the focus on an entry gets it back, once it exists", () => {
    const b = fakeWindow();
    let focused: string | undefined = "row 8";
    let page = ["row 8"];
    createScrollHistory<string>(b.win, {
      mark: () => focused,
      restore(mark) {
        if (!page.includes(mark)) return false;
        const already = focused === mark;
        focused = mark;
        return already;
      },
    });
    b.click("#/session/x");
    page = [];
    focused = "main";
    b.go(-1);
    jest.advanceTimersByTime(300); // still loading
    expect(focused).toBe("main");
    page = ["row 8"];
    jest.advanceTimersByTime(200);
    expect(focused).toBe("row 8");
    // Afterwards the focus is the reader's again.
    focused = "elsewhere";
    jest.advanceTimersByTime(6000);
    expect(focused).toBe("elsewhere");
  });

  test("a reader who goes on by themselves is not pulled back", () => {
    const b = fakeWindow();
    let focused = "row 8";
    let ready = true;
    createScrollHistory<string>(b.win, {
      mark: () => focused,
      restore(mark) {
        if (ready) focused = mark;
        return ready;
      },
    });
    b.click("#/session/x");
    ready = false;
    focused = "main";
    b.go(-1);
    jest.advanceTimersByTime(100);
    b.emit("keydown");
    ready = true;
    jest.advanceTimersByTime(6000);
    expect(focused).toBe("main");
  });
});
