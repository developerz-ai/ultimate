// A string's length is its characters, and the two bounds ask for it only when `length` alone
// cannot answer: the shortcuts must agree with the count on every string, surrogates included.

import { describe, expect, test } from 'bun:test';
import { charCount, fewerChars, moreChars } from './char-count';
import { unstorable } from './unstorable-text';

const PIECES = ['a', 'é', '👍', '\u200D', '👩‍👩‍👧', '\uD83D', '\uDC4D', ' '];

describe('fewerChars · moreChars', () => {
  test('answer exactly what counting answers, for every bound around the length', () => {
    let seed = 20261229;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let run = 0; run < 400; run += 1) {
      const size = Math.floor(next() * 9);
      const text = Array.from(
        { length: size },
        () => PIECES[Math.floor(next() * PIECES.length)] ?? '',
      ).join('');
      const count = [...text].length;
      expect(charCount(text)).toBe(count);
      for (let bound = 0; bound <= text.length + 2; bound += 1) {
        expect({ text, bound, fewer: fewerChars(text, bound) }).toEqual({
          text,
          bound,
          fewer: count < bound,
        });
        expect({ text, bound, more: moreChars(text, bound) }).toEqual({
          text,
          bound,
          more: count > bound,
        });
      }
    }
  });
});

describe('unstorable', () => {
  test.each([
    ['a\uD83D', 'surrogate'],
    ['\uDC4Da', 'surrogate'],
    ['\uD83D\uD83D\uDC4D', 'surrogate'],
    ['a\u0000b', 'NUL'],
  ])('%j is refused', (text, why) => {
    expect(unstorable(text)).toContain(why);
  });

  test.each(['', 'plain', '👍', 'a👍b', '\u0007 bell', 'tab\there'])('%j is stored', (text) => {
    expect(unstorable(text)).toBeUndefined();
  });

  test('an engine with no isWellFormed answers the same', () => {
    const own = Object.getOwnPropertyDescriptor(String.prototype, 'isWellFormed');
    try {
      Reflect.deleteProperty(String.prototype, 'isWellFormed');
      expect(unstorable('a\uD83D')).toContain('surrogate');
      expect(unstorable('a👍b')).toBeUndefined();
    } finally {
      if (own !== undefined) Object.defineProperty(String.prototype, 'isWellFormed', own);
    }
  });
});
