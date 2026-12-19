// The `@forward` edit a member clash's fix offers: one Sass accepts, or none at all.

import { describe, expect, test } from 'bun:test';
import { forwardEdit } from './prerender-sass-hide';

const TOKENS = "@forward '@ultimat3/ui/tokens'";

describe('unit · the forward edit that hides a clashing member', () => {
  test('a plain forward gets a hide; an existing hide is extended; a comment stays after', () => {
    expect(forwardEdit(`${TOKENS};`, 'shimmer')).toBe(`${TOKENS} hide shimmer;`);
    expect(forwardEdit(`${TOKENS} hide a;`, '$b')).toBe(`${TOKENS} hide a, $b;`);
    expect(forwardEdit(`${TOKENS}; // shared`, 'shimmer')).toBe(
      `${TOKENS} hide shimmer; // shared`,
    );
  });

  // `show` and `hide` never share a statement: Sass rejects `show … hide …`.
  test('a show list loses the member instead of gaining a hide', () => {
    expect(forwardEdit(`${TOKENS} show shimmer, space;`, 'shimmer')).toBe(`${TOKENS} show space;`);
    expect(forwardEdit(`${TOKENS} show space, $b with ($b: 1);`, '$b')).toBe(
      `${TOKENS} show space with ($b: 1);`,
    );
    // Shown alone: nothing left to forward, so no edit — the fix offers the rename.
    expect(forwardEdit(`${TOKENS} show shimmer;`, 'shimmer')).toBeUndefined();
  });

  test('a hide goes before a with clause, which Sass requires last', () => {
    expect(forwardEdit(`${TOKENS} with ($a: 1);`, 'shimmer')).toBe(
      `${TOKENS} hide shimmer with ($a: 1);`,
    );
  });

  // A statement continued on the next line: its remaining clauses are unseen, so no edit is guessed.
  test('a multiline forward is no one-line edit', () => {
    expect(forwardEdit(TOKENS, 'shimmer')).toBeUndefined();
    expect(forwardEdit(`${TOKENS} show a,`, 'a')).toBeUndefined();
  });
});
