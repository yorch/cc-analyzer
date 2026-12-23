/**
 * Records keyed by names from a transcript (tools, skills, models, commands).
 *
 * Any string can be such a name, `constructor` and `toString` included, so a
 * plain `{}` lookup would find what every object inherits. Build them with
 * `emptyRecord()` and look a single name up with `ownValue()`: a record that went
 * through JSON or `Object.fromEntries` has a prototype again. Bun-free.
 */

/** A record that inherits nothing, so an absent name reads as undefined. */
export const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/** The record's own value for `key`, never one inherited from `Object`. */
export const ownValue = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;
