// Where a known value stands in a text: inside of itself too, in one pass, and as few spans.

import { describe, expect, test } from 'bun:test';
import { knownIn } from './verify-stalled-spans';

const covered = (text: string, value: string): ReadonlySet<number> => {
  const at = new Set<number>();
  for (let from = 0; from + value.length <= text.length; from += 1)
    if (text.startsWith(value, from))
      for (let one = from; one < from + value.length; one += 1) at.add(one);
  return at;
};

describe('unit · where a known value stands in a text', () => {
  test('every hit is found, one that begins inside another too', () => {
    // Two letters, so that nearly every value overlaps itself. The same texts on each run.
    let seed = 7;
    const letters = (length: number): string =>
      Array.from({ length }, () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return seed > 1_073_741_824 ? 'a' : 'b';
      }).join('');
    let hits = 0;
    for (let round = 0; round < 3_000; round += 1) {
      const [text, value] = [letters(40), letters(1 + (round % 6))];
      const found = new Set<number>();
      for (const { from, to } of knownIn(text, [value]))
        for (let one = from; one < to; one += 1) found.add(one);
      expect([text, value, found]).toEqual([text, value, new Set(covered(text, value))]);
      hits += found.size;
    }
    expect(hits).toBeGreaterThan(3_000);
  });

  test('many hits side by side are one span, on lines of their own as well', () => {
    // A bound on what is kept, not on the clock: one, and not one for each of four million.
    const one = [{ from: 0, to: 4_000_000 }];
    expect(knownIn('a'.repeat(4_000_000), ['aaaaaa'])).toEqual(one);
    expect(knownIn('token-1 '.repeat(500_000), ['token-1 '])).toEqual(one);
    const lines = 'token-1\n'.repeat(500_000);
    expect(knownIn(lines, ['token-1'])).toEqual([{ from: 0, to: 3_999_999 }]);
  });

  // Compared anew at each character this is 160,000,000,000 steps, which no time limit waits for.
  test('a long value of one character in a long text of it is one pass', () => {
    expect(knownIn('a'.repeat(4_000_000), ['a'.repeat(40_000)])).toEqual([
      { from: 0, to: 4_000_000 },
    ]);
  });
});
