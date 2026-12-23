/**
 * How every search and list filter reads what was typed: each word must be
 * somewhere in the text, in any order, with case ignored. Nothing is a wildcard
 * or an operator; `%`, `_` and quotes are looked for as they are.
 */

/** Case folded, and one form for a letter and its accent: macOS paths split them. */
export const foldText = (text: string): string => text.normalize("NFC").toLowerCase();

/** The distinct words of a query, folded. */
export const words = (query: string): string[] => [
  ...new Set(foldText(query).split(/\s+/).filter(Boolean)),
];

/** Whether `text` holds every one of the folded `terms`. */
export function hasTerms(text: string, terms: readonly string[]): boolean {
  const folded = foldText(text);
  return terms.every((term) => folded.includes(term));
}
