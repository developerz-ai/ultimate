// The key behind a refused `t()` call, read out of what `tsc` printed. What the gate makes of it, the
// count and the finding, is `verify-typecheck.test.ts`'s.

import { describe, expect, test } from 'bun:test';
import { missingKeyIn, typeErrorsIn } from './typecheck-errors';

/** The key named for `source`, one line that hands `key` to a call whose catalog begins with `first`. */
const keyIn = (source: string, key: string, first = 'posts.read'): string | undefined => {
  const column = source.indexOf("'") + 1;
  const [error] = typeErrorsIn(
    `a.ts(1,${column}): error TS2345: Argument of type '"${key}"' is not assignable to parameter of type '"${first}" | "b.c"'.\n`,
  );
  return error === undefined ? undefined : missingKeyIn(error, () => source);
};

describe('unit · the key no catalog has', () => {
  test('is the one handed to a translator, and to no method of that name', () => {
    expect(keyIn("t('posts.raed')", 'posts.raed')).toBe('posts.raed');
    for (const call of ["db.t('posts.raed')", "permissions.t('posts.raed')", "at('posts.raed')"]) {
      expect(keyIn(call, 'posts.raed'), call).toBeUndefined();
    }
  });

  // Shown, an error is cut to a line of the terminal; asked for its key, it is read whole.
  test('is found behind keys longer than the line that is shown', () => {
    const long = `app.${'a-segment-of-some-length.'.repeat(4)}title`;
    expect(keyIn(`t('${long}')`, long, long.replace('title', 'other'))).toBe(long);
    const [error] = typeErrorsIn(`a.ts(1,1): error TS2345: ${'x'.repeat(400)}\n`);
    expect(error?.text).toHaveLength(221);
  });
});
