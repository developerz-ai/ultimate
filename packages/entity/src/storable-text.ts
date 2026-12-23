// Single responsibility: which strings a Postgres `text` value holds as written. Two are not: one
// with a NUL (22021), and one with half a surrogate pair — a title cut mid-emoji by `slice()` —
// which Bun's client encodes as U+FFFD, so the row held a different string than the caller sent.
//
// `@ultimat3/schema`'s `unstorable` is the same rule at the wire and is not exported there;
// `storable-text.test.ts` holds the two to one answer.

const NUL = '\u0000';
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const hasNul = (value: string): boolean => value.includes(NUL);

export const isStorableText = (value: string): boolean =>
  !hasNul(value) && !LONE_SURROGATE.test(value);
