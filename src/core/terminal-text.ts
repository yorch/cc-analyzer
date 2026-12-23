/**
 * The ONE sanitizer for untrusted text headed to a terminal.
 *
 * Titles, prompts, paths, branches, tool names and Claude's own output are
 * session data: a transcript can carry escape sequences that set the clipboard
 * (OSC 52), retitle the window, or clear the screen and forge report lines.
 * Every terminal surface (CLI renderers, `--md` on stdout, streamed Claude text,
 * the TUI) runs such strings through here BEFORE its own color is added —
 * stripping the final output would remove our own colors too.
 *
 * Bun-free and pure, like `format-shared.ts`.
 */

/**
 * Complete escape sequences, so their payload goes with them: string sequences
 * (OSC/DCS/APC/PM/SOS up to their terminator, never across a line break, so an
 * unterminated one cannot swallow the lines after it), CSI in both its 7- and
 * 8-bit forms, then any other `ESC x`.
 */
const ESCAPE_SEQUENCES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
  /\x1b[\]PX^_][^\x07\x1b\x9c\r\n]*(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g;

/** Whatever control characters remain: C0 except tab and newline, DEL, and C1. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Characters that change the direction of the text after them: embeddings,
 * overrides and isolates. A right-to-left override makes `gpj.exe` read as
 * `exe.jpg` and turns our own words around with it. Hebrew and Arabic text
 * displays correctly without them, and plain direction marks are left alone.
 */
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/g;

/** `s` without the characters that reorder the text around them. */
export const stripBidi = (s: string): string => s.replace(BIDI_CONTROLS, "");

/**
 * Text as a search compares it: without case, and without the two invisible
 * joiners, which hold emoji and Persian or Indic words together but which hardly
 * anyone types into a search box.
 */
export const searchable = (s: string): string => s.replace(/[\u200c\u200d]/g, "").toLowerCase();

/** Cheap pre-check so clean text (nearly all of it) is returned untouched. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const ANY_CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

/** Text safe to write to a terminal: newlines and tabs survive, a bare `\r`
 *  (which would overwrite the line already printed) becomes a newline. */
export function stripControl(s: string): string {
  if (!ANY_CONTROL.test(s)) return s;
  return stripBidi(
    s.replace(ESCAPE_SEQUENCES, "").replace(/\r\n?/g, "\n").replace(CONTROL_CHARS, ""),
  );
}

/** `stripControl` for text that must stay on one line (a title, a table cell). */
export function singleLine(s: string): string {
  return stripControl(s).replace(/[\t\n]+/g, " ");
}

/**
 * Deep copy of a plain-data report object with every string — record keys
 * included, since tool and skill names are keys — made safe for one terminal
 * line. Renderers call it once on their input, so a line added later cannot
 * forget to sanitize.
 */
export function terminalSafe<T>(value: T): T {
  if (typeof value === "string") return singleLine(value) as T;
  if (Array.isArray(value)) return value.map(terminalSafe) as T;
  if (typeof value !== "object" || value === null) return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [singleLine(k), terminalSafe(v)]),
  ) as T;
}

/** Pretty JSON for stdout. JSON already escapes C0; DEL and C1 are legal in a
 *  JSON string but still live control codes to a terminal, and so are the
 *  characters that reverse text, so escape them too. */
export function terminalJson(value: unknown): string {
  return escapeJsonControls(JSON.stringify(value, null, 2));
}

/** `terminalJson` for JSON text that is already serialized. */
export function escapeJsonControls(json: string): string {
  return json.replace(
    /[\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
