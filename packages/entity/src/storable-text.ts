// Single responsibility: the string a Postgres `text` value holds for the one the caller sent. A NUL
// has none (22021). Half a surrogate pair, a title cut mid-emoji by `slice()`, is held as U+FFFD:
// Bun's client encodes it so. Said here once, so memory stores, compares and answers that same row.

import { logger } from '@ultimat3/core';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export const hasNul = (value: string): boolean => value.includes('\u0000');

/** The text as the row holds it. Never of a value `hasNul` refuses. */
export const asStored = (value: string): string => value.replace(LONE_SURROGATE, '\uFFFD');

let told = false;

/** `asStored`, said once per process: from the next major a column refuses such a string. */
export const storeText = (value: string): string => {
  const stored = asStored(value);
  if (stored !== value && !told) {
    told = true;
    logger.warn('entity.text.half_character', {
      cause:
        'a text value holds half of a surrogate pair, an emoji cut by slice(), and is stored with U+FFFD in its place',
      fix: "[...value].slice(0, 80).join('')   // cut by character, never value.slice(): that counts UTF-16 units and splits an emoji",
    });
  }
  return stored;
};

/** Test seam: the next such value is said again. */
export const resetHalfCharacterNotice = (): void => {
  told = false;
};
