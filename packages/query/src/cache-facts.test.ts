// Single responsibility: the actor's facts are part of who a cached read is kept for. Two fact sets
// are two entries, the same facts are one, and an actor with a fact no key can name has no entry.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { isolateTiers, lruTier, registerTier, resetTiers } from '@ultimat3/cache';
import type { ActorFactMap } from '@ultimat3/core';
import { ctxOf, userActor, withFacts } from '@ultimat3/core';
import { allow, can } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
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

  test.each<[string, () => unknown]>([
    [
      'a list with an item that throws when it is read',
      () =>
        Object.defineProperty(['a'], 0, {
          enumerable: true,
          get: () => expect.unreachable('a key read an accessor'),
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

describe('an answer read while a fact changed', () => {
  interface Post {
    readonly id: string;
    readonly authorId: string;
  }
  const POSTS: readonly Post[] = [
    { id: 'p1', authorId: 'ann' },
    { id: 'p2', authorId: 'bob' },
  ];
  /** Each read waits here, once it has begun, for the test to let it go on. */
  let waiting: (() => void)[] = [];
  const friendPosts = (cached: boolean) =>
    registerQuery(
      'friendPosts',
      query({
        input: t.object({}),
        live: true,
        policy: can<unknown, Post>('post:read', ({ actor, row }) => {
          const { friends } = (actor?.facts ?? {}) as { readonly friends: ReadonlySet<string> };
          return row === null || friends.has(row.authorId);
        }),
        ...(cached ? { cache: { tags: [{ entity: 'posts' }], ttlMs: 60_000 } } : {}),
        sql: () =>
          from<Post>('posts', async () => {
            reads += 1;
            await new Promise<void>((go) => waiting.push(go));
            return POSTS;
          })
            .orderBy('id')
            .limit(10),
      }),
    );
  const person = (friends: Set<string>) =>
    ctxOf({
      actor: userActor({
        id: 'me',
        permissions: ['post:read'],
        facts: { friends } as unknown as ActorFactMap,
      }),
    });
  const ask = async (target: ReturnType<typeof friendPosts>, ctx: ReturnType<typeof ctxOf>) =>
    (await runQuery(target, {}, { ctx })).map((row) => (row as Post).id);
  /** Until `count` reads have begun, each then let go on. */
  const release = async (count: number): Promise<void> => {
    for (let turn = 0; waiting.length < count && turn < 200; turn += 1) await Promise.resolve();
    expect(waiting).toHaveLength(count);
    for (const go of waiting.splice(0)) go();
  };
  beforeEach(() => {
    waiting = [];
  });

  test.each([true, false])('is served and kept nowhere (cache: %s)', async (cached) => {
    const target = friendPosts(cached);
    const friends = new Set(['ann']);
    const ctx = person(friends);
    const first = ask(target, ctx);
    for (let turn = 0; waiting.length < 1 && turn < 200; turn += 1) await Promise.resolve();
    friends.add('bob');
    await release(1);
    // The caller has the rows of who they are by now.
    expect(await first).toEqual(['p1', 'p2']);
    // Taken back, it is the first set again: not the answer that was read under the other one.
    friends.delete('bob');
    const [again, elsewhere] = [ask(target, ctx), ask(target, person(new Set(['ann'])))];
    await release(cached ? 1 : 2);
    expect(await Promise.all([again, elsewhere])).toEqual([['p1'], ['p1']]);
    expect(reads).toBe(cached ? 2 : 3);
  });

  test('is not handed to another request that waited for it with the first facts', async () => {
    const target = friendPosts(true);
    const friends = new Set(['ann']);
    const first = ask(target, person(friends));
    for (let turn = 0; waiting.length < 1 && turn < 200; turn += 1) await Promise.resolve();
    const joined = ask(target, person(new Set(['ann'])));
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    expect(reads).toBe(1);
    friends.add('bob');
    await release(1);
    expect(await first).toEqual(['p1', 'p2']);
    await release(1);
    expect(await joined).toEqual(['p1']);
  });

  test('is kept as before where nothing changed', async () => {
    const target = friendPosts(true);
    const first = ask(target, person(new Set(['ann'])));
    await release(1);
    expect(await first).toEqual(['p1']);
    expect(await ask(target, person(new Set(['ann'])))).toEqual(['p1']);
    expect(reads).toBe(1);
  });
});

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
