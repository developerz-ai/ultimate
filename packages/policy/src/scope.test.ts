// A policy's SQL projection: `scoped(policy, scope)` hands down `scope(actor) → where` in the entity
// chain's predicate shape, and changes nothing about how the policy decides. The composed predicate
// is pinned for the three viewers a feed has: anonymous, a member, an admin.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetInstrumentation, subscribe } from '@ultimat3/core';
import { canInput } from './can-input';
import { definePolicy } from './define';
import { evaluate } from './evaluate';
import { clearPermissions, definePermissions } from './permissions';
import type { Policy } from './policy';
import {
  ALLOWED,
  allow,
  and,
  can,
  canActor,
  denied,
  deny,
  not,
  or,
  policyPermissions,
} from './policy';
import { admitsAnonymous } from './policy-anonymous';
import { decideBeforeInput } from './pre-input';
import { clearRoles, defineRoles } from './roles';
import {
  policyScope,
  resetScopeWarnings,
  SCOPE_DISCARDED,
  type ScopeCondition,
  type ScopeNode,
  scoped,
} from './scope';
import { decidesWithoutRow, scopedFix } from './scope-fix';
import { testActor } from './test-kit';

interface Post {
  readonly id: string;
  readonly orgId: string;
  readonly audience: 'public' | 'members';
  readonly deletedAt: Date | null;
}

beforeEach(() => {
  clearPermissions();
  clearRoles();
  definePermissions(['post:read', 'post:moderate'] as const);
  defineRoles({
    member: { grants: ['post:read'] },
    admin: { grants: ['post:moderate'], inherits: ['member'] },
  });
});

afterAll(() => {
  clearPermissions();
  clearRoles();
});

const member = () => testActor('m1', { roles: ['member'], orgId: 'org-1' }).actor;
const admin = () => testActor('a1', { roles: ['admin'], orgId: 'org-1' }).actor;

/** The JS rule: the authority. Public posts to anyone, a member's org to a member, all to an admin. */
const rule = (): Policy<unknown, Post> =>
  or(
    can<unknown, Post>('post:moderate'),
    can<unknown, Post>('post:read', ({ actor, row }) => row?.orgId === actor?.orgId),
    allow<unknown, Post>('public posts'),
  );

/** The same rule, as the predicate the database can serve from an index. */
const visible = (): Policy<unknown, Post> =>
  scoped(rule(), (actor): readonly ScopeCondition<Post>[] => {
    const live: ScopeCondition<Post> = { column: 'deletedAt', op: 'is-null' };
    if (actor === null) return [live, { column: 'audience', op: 'eq', value: 'public' }];
    if (actor.roles.includes('admin')) return [];
    return [live, { column: 'orgId', op: 'eq', value: actor.orgId }];
  });

describe('scoped(policy, scope)', () => {
  test('an anonymous viewer: live public posts only', () => {
    expect(policyScope(visible(), null)).toEqual([
      { column: 'deletedAt', op: 'is-null' },
      { column: 'audience', op: 'eq', value: 'public' },
    ]);
  });

  test('a member: live posts of their own org', () => {
    expect(policyScope(visible(), member())).toEqual([
      { column: 'deletedAt', op: 'is-null' },
      { column: 'orgId', op: 'eq', value: 'org-1' },
    ]);
  });

  test('an admin: every row — an empty conjunction, never "no scope"', () => {
    expect(policyScope(visible(), admin())).toEqual([]);
  });

  test('a scoped row policy still widens as an unscoped one does — a typecheck, not a run', () => {
    const nullable: Policy<unknown, Post | null> = visible();
    const untyped: Policy = visible();
    expect([nullable.label, untyped.label]).toEqual([rule().label, rule().label]);
  });

  test('a policy nobody scoped hands nothing down: the read stays the JS rule over every row', () => {
    expect(policyScope(rule(), member())).toBeUndefined();
  });

  test('what it hands down is frozen: the composer cannot be handed a list a caller still edits', () => {
    const where = policyScope(visible(), null);
    expect(Object.isFrozen(where)).toBe(true);
    expect(where?.every((condition) => Object.isFrozen(condition))).toBe(true);
  });

  test('and() hands down every clause’s scope, in clause order: all of them must hold', () => {
    const inner = visible();
    const recent = scoped(allow<unknown, Post>('recent'), () => [
      { column: 'id', op: 'gt', value: 'p5' },
    ]);
    const member$ = member();
    expect(policyScope(and(inner, allow('also')), member$)).toEqual(policyScope(inner, member$));
    expect(policyScope(and(inner, and(allow('also'), recent)), member$)).toEqual([
      { column: 'deletedAt', op: 'is-null' },
      { column: 'orgId', op: 'eq', value: 'org-1' },
      { column: 'id', op: 'gt', value: 'p5' },
    ]);
    // Every clause admits everything: the empty conjunction, never "no scope".
    expect(policyScope(and(inner, allow('also')), admin())).toEqual([]);
    expect(policyScope(and(rule(), allow('also')), member$)).toBeUndefined();
  });

  test('or() and not() hand down no clause’s scope: it is not the scope of the whole', () => {
    const inner = visible();
    expect(policyScope(or(inner, allow('also')), null)).toBeUndefined();
    expect(policyScope(not(inner), null)).toBeUndefined();
  });

  test('scoping changes no decision: the JS rule stays the authority', () => {
    const scopedPolicy = visible();
    const plain = rule();
    const row: Post = { id: 'p', orgId: 'org-2', audience: 'members', deletedAt: null };
    for (const actor of [null, member(), admin()]) {
      for (const candidate of [row, { ...row, orgId: 'org-1' }]) {
        expect(evaluate(scopedPolicy, { actor, input: {}, row: candidate })).toEqual(
          evaluate(plain, { actor, input: {}, row: candidate }),
        );
      }
      expect(decideBeforeInput(scopedPolicy, { actor })).toEqual(
        decideBeforeInput(plain, { actor }),
      );
    }
    expect(scopedPolicy.label).toBe(plain.label);
    expect(policyPermissions(scopedPolicy)).toEqual(policyPermissions(plain));
    expect(admitsAnonymous(scopedPolicy)).toBe(admitsAnonymous(plain));
  });
});

describe('a scope tree: or groups and via hops', () => {
  interface Feed {
    readonly authorId: string;
    readonly audience: 'public' | 'friends';
  }
  /** Mine, or public, or a friend's: one disjunction over a graph, handed down whole. */
  const feed = (): Policy<unknown, Feed> =>
    scoped(allow<unknown, Feed>('feed'), (actor): readonly ScopeNode<Feed>[] =>
      actor === null
        ? [{ column: 'audience', op: 'eq', value: 'public' }]
        : [
            {
              or: [
                { column: 'authorId', op: 'eq', value: actor.id },
                { column: 'audience', op: 'eq', value: 'public' },
                {
                  via: { column: 'authorId', entity: 'friendships', target: 'friendId' },
                  where: [{ column: 'userId', op: 'eq', value: actor.id }],
                },
              ],
            },
          ],
    );

  test('an or group is handed down as written, its hop with it', () => {
    expect(policyScope(feed(), member())).toEqual([
      {
        or: [
          { column: 'authorId', op: 'eq', value: 'm1' },
          { column: 'audience', op: 'eq', value: 'public' },
          {
            via: { column: 'authorId', entity: 'friendships', target: 'friendId' },
            where: [{ column: 'userId', op: 'eq', value: 'm1' }],
          },
        ],
      },
    ]);
  });

  test('frozen at every depth: no node of an or, a via or its where can be edited', () => {
    const [group] = policyScope(feed(), member()) ?? [];
    const members = group !== undefined && 'or' in group ? group.or : [];
    const hop = members[2];
    expect(Object.isFrozen(group)).toBe(true);
    expect(Object.isFrozen(members)).toBe(true);
    expect(members.every((node) => Object.isFrozen(node))).toBe(true);
    expect(hop !== undefined && 'via' in hop && Object.isFrozen(hop.via)).toBe(true);
    expect(hop !== undefined && 'via' in hop && Object.isFrozen(hop.where[0])).toBe(true);
  });
});

describe('a scope under or() or not()', () => {
  let warned: Readonly<Record<string, unknown>>[] = [];
  beforeEach(() => {
    resetScopeWarnings();
    warned = [];
    subscribe('log.record', ({ payload }) => {
      if (payload.message === SCOPE_DISCARDED) warned.push(payload.fields);
    });
  });
  afterEach(() => resetInstrumentation());

  test('is said once per rule when a read asks for it, naming the clause and the edit', () => {
    const composed = or(visible(), allow<unknown, Post>('also'));
    for (const actor of [null, member(), admin()]) policyScope(composed, actor);
    policyScope(and(rule(), composed), member());
    policyScope(not(visible()), member());

    expect(warned.map((each) => each['rule'])).toEqual([composed.label, not(visible()).label]);
    expect(String(warned[0]?.['cause'])).toContain(composed.label);
    // Pasted over `or(<sees all>, scoped(…))` it is asked of everybody, so it narrows nobody.
    expect(String(warned[0]?.['fix'])).toStartWith(`${scopedFix(composed)}   # rule is or(`);
  });

  test('two rules with one label are two rules, each said once and by the read that met it', () => {
    // A label is only the permissions of the clauses: another scope under the same ones is another loss.
    const first = or(rule(), visible());
    const second = or(
      rule(),
      scoped(rule(), () => []),
    );
    expect(second.label).toBe(first.label);
    for (const actor of [member(), admin()]) {
      policyScope(first, actor, 'feed');
      policyScope(second, actor, 'archive');
      policyScope(and(rule(), second), actor, 'archive');
    }
    expect(warned.map((each) => each['reader'])).toEqual(['feed', 'archive']);
    expect(String(warned[1]?.['cause'])).toContain('"archive"');
  });

  test('is said of every clause that drops one, whichever of them is met first', () => {
    const [either, neither] = [or(visible(), allow<unknown, Post>('also')), not(visible())];
    const composed = and(either, rule(), neither);
    policyScope(composed, member(), 'feed');
    policyScope(composed, admin(), 'feed');
    expect(warned.map((each) => each['rule'])).toEqual([either.label, neither.label]);
  });

  test('is said of the clause that drops it, however deep, and of no other above it', () => {
    const either = or(visible(), allow<unknown, Post>('also'));
    policyScope(not(either), member(), 'feed');
    policyScope(or(rule(), and(rule(), not(either))), member(), 'archive');
    expect(warned.map((each) => each['rule'])).toEqual([either.label]);
    // Each that drops one of its own is said.
    const both = or(rule(), and(visible(), or(rule(), visible())));
    policyScope(both, member(), 'both');
    expect(warned.map((each) => each['rule']).slice(1)).toEqual([
      both.label,
      or(rule(), visible()).label,
    ]);
  });

  test('beside a scope that and() hands down, the edit is made in place and loses none', () => {
    const owner = scoped(rule(), (actor) => [{ column: 'id', op: 'eq', value: actor?.id }]);
    const kept = policyScope(owner, member()) ?? expect.unreachable('a scope of its own');
    const either = () => or(visible(), allow<unknown, Post>('also'));
    const deep = not(either());
    // By its owner alone: no clause of it admits anybody to every row.
    const mine = can<unknown, Post>('post:read', ({ actor, row }) => row?.id === actor?.id);
    const [open, closed] = [
      either(),
      or(
        mine,
        scoped(mine, () => []),
      ),
    ];
    const own = { column: 'ownerId', op: 'eq', value: member().id };
    for (const [clause, place, added] of [
      // Open to everybody, so the edit narrows nobody.
      [open, open, []],
      [closed, closed, [own]],
      // Scoped where it stands, not() would drop it in turn.
      [deep.children[0], deep, [own]],
    ] as const) {
      warned = [];
      const composed = and(owner, and(allow('more'), place));
      expect(policyScope(composed, member(), 'feed')).toEqual(kept);
      expect(warned).toMatchObject([{ rule: clause?.label ?? 'no clause' }]);
      const fix = String(warned[0]?.['fix']);
      expect(fix).toContain(`# rule is ${place.label}`);
      expect(fix).not.toContain('outermost');
      // Pasted where that clause stands, the owner's scope is there still, and so is the new one.
      const [line = ''] = fix.split('   #');
      const build = new Function('scoped', 'rule', 'actorHas', `return ${line}`);
      const mended = build(scoped, place, () => false) as Policy<unknown, Post>;
      const now: readonly unknown[] | undefined = policyScope(
        and(owner, and(allow('more'), mended)),
        member(),
        'feed',
      );
      expect(now).toEqual([...kept, ...added]);
      expect(warned).toHaveLength(1);
    }
  });

  test('is said again of the same rule once it is reset', () => {
    const composed = or(visible(), allow<unknown, Post>('also'));
    policyScope(composed, member());
    policyScope(composed, member());
    expect(warned).toHaveLength(1);
    resetScopeWarnings();
    policyScope(composed, member());
    expect(warned).toHaveLength(2);
  });

  test('is not said when the whole rule is scoped, or when no clause is', () => {
    const whole = scoped(or(visible(), allow<unknown, Post>('also')), () => []);
    policyScope(whole, member());
    policyScope(and(whole, allow('also')), member());
    policyScope(or(rule(), allow('also')), member());
    policyScope(and(visible(), allow('also')), member());
    expect(warned).toEqual([]);
  });

  test('building or evaluating the rule says nothing: only a read hands a scope down', () => {
    const composed = or(visible(), allow<unknown, Post>('also'));
    evaluate(composed, { actor: member(), input: {} });
    expect(warned).toEqual([]);
  });
});

describe('decidesWithoutRow', () => {
  const [plain, reads] = [can('post:read'), can('post:read', () => true)];
  test.each<[string, Policy, boolean]>([
    ['a permission alone', plain, true],
    ['a permission and a function of the app', reads, false],
    [
      'the same by definePolicy()',
      definePolicy('post:read', { deny: 'x', check: () => true }),
      false,
    ],
    ['definePolicy() with no check', definePolicy('post:read', { deny: 'x' }), true],
    [
      'canActor(), whose function is handed the actor alone',
      canActor('post:read', () => true),
      true,
    ],
    ['allow() and deny()', or(allow(), deny('no')), true],
    ['not() over a permission', not(plain), true],
    ['and() with one function in it', and(plain, not(or(plain, reads))), false],
    ['scoped() over a permission', scoped(plain, () => []), true],
    [
      'or() over a scoped function',
      or(
        plain,
        scoped(reads, () => []),
      ),
      false,
    ],
    ['a copy with a run of its own', { ...plain, run: () => ALLOWED }, false],
    ['one whose run was replaced', Object.assign(can('post:read'), { run: () => ALLOWED }), false],
    ['canInput(), whose function is handed no row', canInput('post:read', () => true), true],
  ])('%s', (_what, policy, answer) => {
    expect(decidesWithoutRow(policy)).toBe(answer);
  });

  // It runs the rule it wraps as that one is by then.
  test('a scoped() rule is judged by what it wraps, also where that was given another run later', () => {
    const rule = can('post:read');
    const carrying = scoped(rule, () => []);
    const either = or(carrying, deny('no'));
    expect([carrying, either].map(decidesWithoutRow)).toEqual([true, true]);
    Object.assign(rule, { run: ({ row }: { row: unknown }) => (row ? denied('no') : ALLOWED) });
    expect([carrying, either].map(decidesWithoutRow)).toEqual([false, false]);
  });
});

test('a list in a scope is the one it was when the scope was asked for', () => {
  const friends = ['ann'];
  const rule = scoped(can('post:read'), () => [
    { or: [{ column: 'authorId', op: 'in', value: friends }] },
    { column: 'authorId', op: 'in', value: friends },
  ]);
  const asked = policyScope(rule, member());
  friends.push('bob');
  expect(JSON.stringify(asked)).not.toContain('bob');
});
