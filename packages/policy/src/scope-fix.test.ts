// The edit a read prints for a rule whose scope is missing is pasted as it is: whoever sees every
// row by the rule must see every row by the scope, whether a role or a permission says so.

import { beforeEach, describe, expect, test } from 'bun:test';
import { actorHas } from './grant-index';
import { definePermissions } from './permissions';
import type { Policy } from './policy';
import { allow, and, can, canActor, not, or } from './policy';
import { isolateRegistries } from './registry-fixture';
import { defineRoles } from './roles';
import { type PolicyScope, policyScope, scoped } from './scope';
import { scopedFix } from './scope-fix';
import { testActor } from './test-kit';

interface Post {
  readonly ownerId: string;
}

isolateRegistries();
beforeEach(() => {
  definePermissions(['post:read', 'post:admin', 'post:audit', 'org:open'] as const);
  defineRoles({ admin: { grants: ['post:admin', 'post:read'] } });
});

const own = (): Policy<unknown, Post> =>
  can<unknown, Post>('post:read', ({ actor, row }) => row === null || row.ownerId === actor?.id);
const reader = testActor('r', { permissions: ['post:read'] }).actor;
const auditor = testActor('o', { permissions: ['post:read', 'post:audit'] }).actor;
const byPermission = testActor('p', { permissions: ['post:read', 'post:admin'] }).actor;
const byRole = testActor('q', { roles: ['admin'] }).actor;

/** The printed line, run: the comment is dropped, as pasting it into a file would leave it. */
const pasted = (rule: Policy<unknown, Post>): PolicyScope => {
  const [line = ''] = scopedFix(rule).split('   #');
  const build = new Function('scoped', 'rule', 'actorHas', `return ({ ${line} }).policy`);
  const { scope } = build(scoped, rule, actorHas) as Policy<unknown, Post>;
  return scope ?? expect.unreachable('the printed line declares no scope');
};
const NARROWED = [{ column: 'ownerId', op: 'eq' }];

describe('the printed scope', () => {
  test('is every row for whoever another clause of the rule admits to every row', () => {
    const scope = pasted(or(own(), can<unknown, Post>('post:admin')));
    for (const actor of [byPermission, byRole]) expect(scope(actor)).toEqual([]);
    for (const actor of [reader, auditor, null]) expect(scope(actor)).toMatchObject(NARROWED);
  });

  test('is asked of each such clause, over a scope that or() did not hand down too', () => {
    const scope = pasted(
      or(
        scoped(own(), () => []),
        can<unknown, Post>('post:admin'),
        can<unknown, Post>('post:audit'),
      ),
    );
    for (const actor of [byPermission, byRole, auditor]) expect(scope(actor)).toEqual([]);
    expect(scope(reader)).toMatchObject(NARROWED);
  });

  test('holds under and(): every clause has to admit to every row', () => {
    const scope = pasted(and(can<unknown, Post>('org:open'), or(own(), can('post:admin'))));
    expect(scope(byPermission)).toMatchObject(NARROWED);
    const both = testActor('b', { permissions: ['org:open', 'post:admin'] }).actor;
    expect(scope(both)).toEqual([]);
  });

  test('is every row for whoever a clause scoped to every row admits', () => {
    const every = () => [];
    const scope = pasted(or(own(), scoped(can<unknown, Post>('post:admin'), every)));
    for (const actor of [byPermission, byRole]) expect(scope(actor)).toEqual([]);
    for (const actor of [reader, null]) expect(scope(actor)).toMatchObject(NARROWED);
  });

  test('and for nobody a clause’s own scope narrows: that is not for this edit to undo', () => {
    const narrowed = (rule: Policy<unknown, Post>) =>
      scoped(rule, (actor) => [{ column: 'ownerId', op: 'eq', value: actor?.id }]);
    const admin = () => can<unknown, Post>('post:admin');
    for (const rule of [or(own(), narrowed(admin())), or(own(), narrowed(or(own(), admin())))]) {
      expect(scopedFix(rule)).toContain("actorHas(actor, '<permission>')");
    }
  });

  test('nor for one whose scope cannot be asked with nobody in hand: that line is printed in a read', () => {
    const asks = scoped(can<unknown, Post>('post:admin'), (...of) => [
      { column: 'ownerId', op: 'eq', value: (of[0] as { id: string }).id },
    ]);
    expect(scopedFix(or(own(), asks))).toContain("actorHas(actor, '<permission>')");
  });

  test.each([
    ['one clause', () => own()],
    [
      'a predicate that names no permission of its own',
      () =>
        or(
          own(),
          canActor('post:read', () => true),
        ),
    ],
    ['not()', () => not(own())],
    ['and() over a rule about a row', () => and(can<unknown, Post>('post:admin'), own())],
    ['a public rule', () => or(own(), allow<unknown, Post>('public'))],
  ])('leaves the permission to be named where the rule names none: %s', (_what, build) => {
    expect(scopedFix(build())).toStartWith(
      "policy: scoped(rule, (actor) => actorHas(actor, '<permission>') ? [] : [{ column: ",
    );
  });
});

test('the scope a read composes is the one that was pasted', () => {
  const rule = or(own(), can<unknown, Post>('post:admin'));
  expect(policyScope(scoped(rule, pasted(rule)), byPermission)).toEqual([]);
});
