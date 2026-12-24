// `cutText` — text cut to a length without splitting a character. The property is the test: whatever
// the length asked for, what comes back is well formed, a true start or end, and never longer.

import { describe, expect, test } from 'bun:test';
import { cutText } from './cut-text';
import { jsonbRefusal } from './json-storable';

const TEXT = 'ab😀c👨‍👩‍👧é漢😀';

describe('cutText', () => {
  test.each(['start', 'end'] as const)('from the %s, no length splits a surrogate pair', (from) => {
    for (let max = -1; max <= TEXT.length + 1; max += 1) {
      const cut = cutText(TEXT, max, from);
      expect(cut.length).toBeLessThanOrEqual(Math.max(0, max));
      expect(from === 'start' ? TEXT.startsWith(cut) : TEXT.endsWith(cut)).toBe(true);
      expect(jsonbRefusal(JSON.stringify(cut))).toBeUndefined();
      // At most one unit is given up, and only for a pair.
      expect(cut.length).toBeGreaterThanOrEqual(Math.min(TEXT.length, max) - 1);
    }
  });

  test('a cut between two characters is the plain slice', () => {
    expect(cutText('abcdef', 3)).toBe('abc');
    expect(cutText('abcdef', 3, 'end')).toBe('def');
    expect(cutText('abc', 3)).toBe('abc');
  });
});
