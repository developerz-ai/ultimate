// `or()` holds when one clause holds, whichever of them is written first and whatever another throws.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { evaluate } from './evaluate';
import { clearPermissions, definePermissions } from './permissions';
import type { Policy } from './policy';
import { can, deny, not, or } from './policy';
import { testActor } from './test-kit';

beforeEach(() => {
  clearPermissions();
  definePermissions(['post:read', 'post:admin'] as const);
});
afterAll(() => clearPermissions());

const reader = testActor('r', { permissions: ['post:read'] }).actor;
const admin = testActor('a', { permissions: ['post:read', 'post:admin'] }).actor;

const broken = new RangeError('this row has no author');
const byAuthor = (): Policy =>
  can('post:read', () => {
    throw broken;
  });
const anyPost = (): Policy => can('post:admin');
const allowed = (policy: Policy, actor: typeof admin | null) =>
  evaluate(policy, { actor, input: {}, row: { id: 'p1' } }).allowed;

describe('a clause of or() that throws', () => {
  test.each([
    ['first', () => or(byAuthor(), anyPost())],
    ['last', () => or(anyPost(), byAuthor())],
    ['in the middle', () => or(deny('closed'), byAuthor(), anyPost())],
    ['nested', () => or(or(byAuthor(), deny('closed')), anyPost())],
  ])('written %s, hides nothing from whom another clause admits', (_where, build) => {
    expect(allowed(build(), admin)).toBe(true);
  });

  test('is raised, itself, where no other clause admits: that is no denial', () => {
    for (const policy of [
      or(byAuthor(), anyPost()),
      or(anyPost(), byAuthor()),
      or(byAuthor(), deny('closed')),
      or(byAuthor(), can('post:admin'), byAuthor()),
    ]) {
      expect(() => allowed(policy, reader)).toThrow(broken);
    }
  });

  test('is not turned into a yes by not(): one that admits is refused, one that cannot say raises', () => {
    expect(allowed(not(or(byAuthor(), anyPost())), admin)).toBe(false);
    expect(() => allowed(not(or(byAuthor(), anyPost())), reader)).toThrow(broken);
    // Nobody signed in: the clause is refused before its predicate runs, so nothing throws.
    expect(allowed(not(or(byAuthor(), anyPost())), null)).toBe(false);
  });
});
