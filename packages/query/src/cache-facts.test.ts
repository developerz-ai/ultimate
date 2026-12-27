// Single responsibility: the actor's facts are part of who a cached read is kept for. Two fact sets
// are two entries, the same facts are one, and an actor with a fact no key can name has no entry.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { isolateTiers, lruTier, registerTier, resetTiers } from '@ultimat3/cache';
import type { Actor, ActorFactMap } from '@ultimat3/core';
import { actorAuthority, anonymousActor, ctxOf, userActor, withFacts } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { unmovedSince } from './actor-moved';
import type { QueryCacheScope } from './cache';
import { readAuthority } from './cache';
import { query } from './query';
import { runQuery } from './read';
import { registerQuery, resetQueries } from './registry';
import { from } from './source';

interface Row {
  readonly id: string;
  readonly team: string;
}

/** `ActorFacts` is the app's to declare; this suite declares none, so the map is widened here. */
type Facts = Readonly<Record<string, unknown>>;
const actorWith = (facts: Facts, orgId?: string) =>
  userActor({ id: 'u1', orgId, facts: facts as ActorFactMap });

let reads = 0;
const teamRows = (scope?: QueryCacheScope, cached = true) =>
  registerQuery(
    'teamRows',
    query({
      input: t.object({}),
      policy: allow(),
      ...(cached
        ? {
            cache: {
              tags: [{ entity: 'teams' }],
              ttlMs: 60_000,
              ...(scope === undefined ? {} : { scope }),
            },
          }
        : {}),
      sql: (_input, ctx) =>
        from<Row>('teams', () => {
          reads += 1;
          const facts: Facts = ctx.actor.facts ?? {};
          return [{ id: '1', team: String(facts['teamId'] ?? 'none') }];
        }),
    }),
  );
const teamOf = async (target: ReturnType<typeof teamRows>, ctx: ReturnType<typeof ctxOf>) =>
  ((await runQuery(target, {}, { ctx })) as readonly Row[])[0]?.team;

let restore: (() => void) | undefined;
beforeEach(() => {
  resetQueries();
  reads = 0;
  restore?.();
  restore = isolateTiers();
  resetTiers();
  registerTier(lruTier());
});
afterAll(() => restore?.());

describe('a cached read of an actor with facts', () => {
  test('is kept per fact set, and shared by equal ones', async () => {
    const target = teamRows();
    const ask = (facts: Facts) => teamOf(target, ctxOf({ actor: actorWith(facts) }));

    expect(await ask({ teamId: 't1', friends: new Set(['a', 'b']) })).toBe('t1');
    expect(await ask({ teamId: 't2', friends: new Set(['a', 'b']) })).toBe('t2');
    expect(await ask({ teamId: 't1', friends: new Set(['a']) })).toBe('t1');
    expect(reads).toBe(3);
    // Another request of the same person, whose facts are resolved again.
    expect(await ask({ teamId: 't1', friends: new Set(['a', 'b']) })).toBe('t1');
    expect(reads).toBe(3);
    // In another order: whether that is one key or two, it is that person's own answer.
    expect(await ask({ friends: new Set(['b', 'a']), teamId: 't1' })).toBe('t1');
  });

  test('is kept apart from the same actor with none', async () => {
    const target = teamRows();
    expect(await teamOf(target, ctxOf({ actor: actorWith({ teamId: 't1' }) }))).toBe('t1');
    expect(await teamOf(target, ctxOf({ actor: actorWith({}) }))).toBe('none');
  });

  test("scope: 'tenant' says every member gets the same rows, so no fact is in its key", async () => {
    const target = teamRows('tenant');
    await teamOf(target, ctxOf({ actor: actorWith({ teamId: 't1' }, 'org-a') }));
    await teamOf(target, ctxOf({ actor: actorWith({ teamId: 't2' }, 'org-a') }));
    expect(reads).toBe(1);
    // With no org it narrows to the actor, facts included.
    expect(await teamOf(target, ctxOf({ actor: actorWith({ teamId: 't1' }) }))).toBe('t1');
    expect(await teamOf(target, ctxOf({ actor: actorWith({ teamId: 't2' }) }))).toBe('t2');
  });
});

describe('a fact no key can name', () => {
  const unnamed = (teamId: string) => actorWith({ teamId, can: () => true });

  test('keeps nothing for that actor, in the request either: what it says may have changed', async () => {
    for (const cached of [true, false]) {
      reads = 0;
      const target = teamRows(undefined, cached);
      const ctx = ctxOf({ actor: unnamed('t1') });
      expect(await teamOf(target, ctx)).toBe('t1');
      expect(await teamOf(target, ctx)).toBe('t1');
      expect(reads).toBe(2);
      expect(await teamOf(target, ctxOf({ actor: unnamed('t2') }))).toBe('t2');
      resetQueries();
    }
  });

  test('gives readAuthority an authority nothing else has, that actor’s next one included', () => {
    const one = unnamed('t1');
    expect(readAuthority(one, 'actor')).not.toBe(readAuthority(one, 'actor'));
    expect(readAuthority(one, 'global')).toBe('*');
  });

  // No name to list, so an actor with nothing else passed for one with no facts at all.
  test('is also one under a symbol, whose read nobody else of that id is handed', () => {
    const pro = actorWith({ [Symbol('tier')]: 'pro' } as Facts);
    expect(readAuthority(pro, 'actor')).not.toBe(readAuthority(pro, 'actor'));
    expect(readAuthority(pro, 'actor')).not.toBe(readAuthority(actorWith({}), 'actor'));
  });

  let looked = 0;
  test.each<[string, () => unknown]>([
    [
      'a list with an item that throws when it is read',
      () =>
        Object.defineProperty(['a'], 0, {
          enumerable: true,
          get: () => {
            looked += 1;
            return expect.unreachable('a key read an accessor');
          },
        }),
    ],
    ['a list with a key of its own', () => Object.assign(['a'], { total: 1 })],
    ['a hole made up for by one', () => Object.assign([], { length: 1, total: 1 })],
    ['a value that throws when it is looked at', () => new Proxy(new Set(['a']), {})],
  ])('is %s: the read answers, and is made again', async (_what, made) => {
    for (const cached of [true, false]) {
      reads = 0;
      resetQueries();
      const target = teamRows(undefined, cached);
      const ctx = ctxOf({ actor: actorWith({ teamId: 't1', path: made() }) });
      expect(await teamOf(target, ctx)).toBe('t1');
      expect(await teamOf(target, ctx)).toBe('t1');
      expect(reads).toBe(2);
    }
    // Counted, since a throw may be caught: nobody asked the item for its value.
    expect(looked).toBe(0);
  });
});

describe('the look that spares the key', () => {
  const friends = (...ids: readonly unknown[]) => new Set<unknown>(ids);
  test.each<[string, (set: Set<unknown>) => unknown]>([
    ['one more', (set) => set.add('c')],
    ['one less', (set) => set.delete('b')],
    ['another in the place of one, the size as before', (set) => [set.delete('b'), set.add('c')]],
    ['the same in another order', (set) => [set.delete('a'), set.add('a')]],
    ['a number for its digits', (set) => [set.delete('1'), set.add(1)]],
    ['nothing can be added any more', (set) => Object.preventExtensions(set)],
    ['a property of its own', (set) => Object.assign(set, { first: 'z' })],
    ['a subclass by now', (set) => Object.setPrototypeOf(set, class extends Set {}.prototype)],
  ])('does not vouch for a Set with %s', (_label, move) => {
    const set = friends('a', 'b', '1');
    const actor = actorWith({ set, plan: 'pro' });
    const [key, unmoved] = [actorAuthority(actor), unmovedSince(actor)];
    expect(unmoved()).toBe(true);
    expect(actorAuthority(actor)).toBe(key);
    move(set);
    expect(unmoved()).toBe(false);
    expect(actorAuthority(actor)).not.toBe(key);
  });

  test('vouches for a Set that has again what it had, in that order, as the key does', () => {
    const set = friends('a', 'b');
    const actor = actorWith({ set });
    const [key, unmoved] = [actorAuthority(actor), unmovedSince(actor)];
    set.add('c');
    expect(unmoved()).toBe(false);
    set.delete('c');
    expect(unmoved()).toBe(true);
    expect(actorAuthority(actor)).toBe(key);
  });

  test.each<[string, () => Actor]>([
    ['a list', () => actorWith({ ids: ['a'] })],
    ['a row', () => actorWith({ member: { id: 'm' } })],
    ['a Date', () => actorWith({ until: new Date(1) })],
    ['a Set that holds a row', () => actorWith({ rows: friends({ id: 'm' }) })],
    ['facts that can be put in', () => ({ ...actorWith({}), facts: { a: 1 } as ActorFactMap })],
    ['an actor whose roles can be', () => Object.freeze({ ...actorWith({}), roles: ['member'] })],
    [
      'an actor whose org is a getter',
      () =>
        Object.freeze(Object.defineProperty({ ...actorWith({}) }, 'orgId', { get: () => 'o1' })),
    ],
  ])('never vouches for %s: the key is asked', (_label, made) => {
    expect(unmovedSince(made())()).toBe(false);
  });

  test('an actor with no facts, or primitives alone, stays who it is', () => {
    expect(unmovedSince(actorWith({}))()).toBe(true);
    expect(unmovedSince(anonymousActor())()).toBe(true);
    expect(unmovedSince(actorWith({ plan: 'pro', seats: 3, until: null }))()).toBe(true);
  });
});

/** An actor each of whose facts is changed in place, which a frozen actor does not stop. */
const MOVED: readonly (readonly [string, () => { facts: Facts; move: () => unknown }])[] = [
  [
    'a Set loses a member',
    () => {
      const friends = new Set(['a', 'b']);
      return { facts: { friends }, move: () => friends.delete('b') };
    },
  ],
  [
    'a Map is set',
    () => {
      const levels = new Map([['a', 1]]);
      return { facts: { levels }, move: () => levels.set('a', 2) };
    },
  ],
  [
    'a list is sorted',
    () => {
      const path = ['b', 'a'];
      return { facts: { path }, move: () => path.sort() };
    },
  ],
  [
    'a row within a row',
    () => {
      const member = { of: { plan: 'free' } };
      return { facts: { member }, move: () => Object.assign(member.of, { plan: 'pro' }) };
    },
  ],
  [
    'one is put in for another',
    () => {
      const friends = new Set(['a']);
      const move = () => [friends.clear(), friends.add('b')];
      return { facts: { friends }, move };
    },
  ],
  [
    'an item goes from one to the next',
    () => {
      const [asked, friends] = [new Set(['a']), new Set<string>()];
      const move = () => [asked.clear(), friends.add('a')];
      return { facts: { asked, friends }, move };
    },
  ],
];

describe('the request memo of a read with no cache:', () => {
  test.each(MOVED)('is another read once %s', async (_what, made) => {
    const { facts, move } = made();
    const target = teamRows(undefined, false);
    const ctx = ctxOf({ actor: actorWith({ teamId: 't1', ...facts }) });
    for (let call = 0; call < 3; call += 1) await teamOf(target, ctx);
    expect(reads).toBe(1);
    move();
    for (let call = 0; call < 3; call += 1) await teamOf(target, ctx);
    expect(reads).toBe(2);
  });

  test('is one read per actor, and another once the facts were resolved again', async () => {
    const target = teamRows(undefined, false);
    const actor = actorWith({ teamId: 't1' });
    // One request object whose actor is replaced while it runs, as the HTTP pipeline replaces it.
    const ctx = Object.assign({}, ctxOf({ actor }));
    expect(await teamOf(target, ctx)).toBe('t1');
    expect(await teamOf(target, ctx)).toBe('t1');
    expect(reads).toBe(1);
    Object.assign(ctx, { actor: withFacts(actor, { teamId: 't2' } as ActorFactMap) });
    expect(await teamOf(target, ctx)).toBe('t2');
  });
});
