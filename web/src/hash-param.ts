// DOM-free so the root (Bun) typecheck and tests can import it, like theme.ts.

/** Pure read of one hash-query param: the value when present and permitted,
 *  otherwise the fallback. Split from the hook so it is testable without a DOM. */
export function resolveHashParam<T extends string>(
  hash: string,
  key: string,
  fallback: T,
  allowed?: readonly T[],
): T {
  const value = new URLSearchParams(hash.split("?")[1] ?? "").get(key) as T | null;
  return value && (!allowed || allowed.includes(value)) ? value : fallback;
}

/** Pure write: the hash that results from setting one param. The result always
 *  carries a route path. On the URL `serve` prints there is no hash at all, and
 *  a bare `?k=v` would land in the document's query string (where no hook reads
 *  it), so every keystroke was swallowed. A fragment that is not a path
 *  (`#main-content`) renders the dashboard, so it becomes the dashboard too. */
export function nextHash(hash: string, key: string, next: string, fallback: string): string {
  const [path = "", query = ""] = hash.split("?");
  const params = new URLSearchParams(query);
  if (next === fallback) params.delete(key);
  else params.set(key, next);
  const text = params.toString();
  return `${path.startsWith("#/") ? path : "#/"}${text ? `?${text}` : ""}`;
}

/** The params that pick a page section. Changing one is a navigation the reader
 *  expects Back to undo, so it adds a history entry; every other param is a
 *  filter, sort or metric toggle and rewrites the current entry. One rule here,
 *  so no call site can pick the wrong half. */
const SECTION_PARAMS: ReadonlySet<string> = new Set(["tab", "view"]);
export const paramAddsHistory = (key: string): boolean => SECTION_PARAMS.has(key);
