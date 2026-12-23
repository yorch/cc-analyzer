/**
 * How every search and list filter reads what was typed: each word must be
 * somewhere in the text, in any order, with case ignored. Nothing is a wildcard
 * or an operator; `%`, `_` and quotes are looked for as they are.
 */

/**
 * Case folded, and one form for a letter and its accent: macOS paths split them.
 * The two invisible joiners go: they hold emoji and Persian or Indic words
 * together, but hardly anyone types them into a search box.
 */
export const foldText = (text: string): string =>
  text
    .replace(/[\u200c\u200d]/g, "")
    .normalize("NFC")
    .toLowerCase();

/** The distinct words of a query, folded. */
export const words = (query: string): string[] => [
  ...new Set(foldText(query).split(/\s+/).filter(Boolean)),
];

/** Whether `text` holds every one of the folded `terms`. */
export function hasTerms(text: string, terms: readonly string[]): boolean {
  const folded = foldText(text);
  return terms.every((term) => folded.includes(term));
}

/** Whether `text` answers what was typed; an empty query matches everything. */
export const matchesQuery = (query: string, text: string): boolean => hasTerms(text, words(query));
