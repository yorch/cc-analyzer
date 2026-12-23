/** A sentence shared with the terminal, where `backticks` mark what to type: here
 *  they become code. */
export function CodeText({ text }: { text: string }) {
  return text.split(/`([^`\n]+)`/).map((part, i) =>
    // Split at a capture group, so every second part is what stood in backticks.
    // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed sentence
    i % 2 === 1 ? <code key={i}>{part}</code> : part,
  );
}
