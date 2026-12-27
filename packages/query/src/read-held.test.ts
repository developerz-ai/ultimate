// Single responsibility: what becomes of a read whose actor moves while it is made. The caller has its
// rows, no store keeps them, and whoever waited for them asks again under the key they have by then.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { isolateTiers, lruTier, registerTier, resetTiers } from '@ultimat3/cache';
import type { ActorFactMap, AuditRecord } from '@ultimat3/core';
import { ctxOf, userActor } from '@ultimat3/core';
import { installAuditSink, resetAuditSink } from '@ultimat3/core/adapter';
import { resetRateLimitStore } from '@ultimat3/http/adapter';
import { can, type ScopeCondition, scoped } from '@ultimat3/policy';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import { t } from '@ultimat3/schema';
import type { AnyQuery, QueryRateLimit } from './query';
import { query } from './query';
import { runQuery } from './read';
import { registerQuery, resetQueries } from './registry';
import { from } from './source';

let reads = 0;
/** Each read waits here, once it has begun, for the test to let it go on. */
let waiting: (() => void)[] = [];
let restore: (() => void) | undefined;
beforeEach(() => {
  resetQueries();
  resetAuditSink();
  resetRateLimitStore();
  [reads, waiting] = [0, []];
  restore?.();
  restore = isolateTiers();
  resetTiers();
  registerTier(lruTier());
});
afterAll(() => {
  restore?.();
  resetAuditSink();
});

describe('an answer read while a fact changed', () => {
  interface Post {
    readonly id: string;
    readonly authorId: string;
  }
  const POSTS: readonly Post[] = [
    { id: 'p1', authorId: 'ann' },
    { id: 'p2', authorId: 'bob' },
  ];
  const friendsOf = (actor: { readonly facts?: unknown } | null): ReadonlySet<string> =>
    ((actor?.facts ?? {}) as { readonly friends: ReadonlySet<string> }).friends;
  const friendPosts = (
    cached: boolean,
    more: {
      readonly validated?: () => Promise<void>;
      readonly admits?: () => boolean;
      readonly query?: { readonly audit: true; readonly rateLimit: QueryRateLimit };
    } = {},
  ) =>
    registerQuery(
      'friendPosts',
      query({
        // A schema of the app's own, which may ask something before it answers.
        input: {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate: async (value: unknown) => {
              await more.validated?.();
              return { value: value as object };
            },
          },
        } satisfies StandardSchemaV1<object, object>,
        live: true,
        policy: can<unknown, Post>('post:read', ({ actor, row }) =>
          row === null ? (more.admits?.() ?? true) : friendsOf(actor).has(row.authorId),
        ),
        ...more.query,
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
  const ask = async (target: AnyQuery, ctx: ReturnType<typeof ctxOf>) =>
    (await runQuery(target, {}, { ctx })).map((row) => (row as Post).id);
  const begun = async (count: number): Promise<void> => {
    for (let turn = 0; waiting.length < count && turn < 200; turn += 1) await Promise.resolve();
    expect(waiting).toHaveLength(count);
  };
  /** Until `count` reads have begun, each then let go on. */
  const release = async (count: number): Promise<void> => {
    await begun(count);
    for (const go of waiting.splice(0)) go();
  };
  test.each([true, false])(
    'is kept nowhere, and read again for its own caller (cache: %s)',
    async (cached) => {
      const target = friendPosts(cached);
      const friends = new Set(['ann']);
      const ctx = person(friends);
      const first = ask(target, ctx);
      await begun(1);
      friends.add('bob');
      await release(1);
      // The caller has the rows of who they are by now, of a read made for that one.
      await release(1);
      expect(await first).toEqual(['p1', 'p2']);
      // Taken back, it is the first set again: not the answer that was read under the other one.
      friends.delete('bob');
      const [again, elsewhere] = [ask(target, ctx), ask(target, person(new Set(['ann'])))];
      await release(cached ? 1 : 2);
      expect(await Promise.all([again, elsewhere])).toEqual([['p1'], ['p1']]);
      expect(reads).toBe(cached ? 3 : 4);
    },
  );

  test('nor is an answer from before it found by a read whose input was being validated', async () => {
    let validated = async (): Promise<void> => undefined;
    const target = friendPosts(true, { validated: () => validated() });
    const first = ask(target, person(new Set(['ann', 'bob'])));
    await release(1);
    expect(await first).toEqual(['p1', 'p2']);

    const friends = new Set(['ann', 'bob']);
    validated = async () => {
      await Promise.resolve();
      friends.delete('bob');
    };
    const second = ask(target, person(friends));
    await release(1);
    expect(await second).toEqual(['p1']);
  });

  test('nor is a scope of one moment kept under the facts of another', async () => {
    let built = (): void => undefined;
    const target = registerQuery(
      'scopedPosts',
      query({
        input: t.object({}),
        policy: scoped(
          can<unknown, Post>('post:read'),
          (actor): readonly ScopeCondition<Post>[] => {
            built();
            return [{ column: 'authorId', op: 'in', value: [...friendsOf(actor)] }];
          },
        ),
        cache: { tags: [{ entity: 'posts' }], ttlMs: 60_000 },
        sql: () => from<Post>('posts', async () => POSTS).orderBy('id'),
      }),
    );
    // A friend for as long as the scope is built, and neither before the read nor after it.
    const friends = new Set(['ann']);
    const ctx = person(friends);
    const reading = runQuery(target, {}, { ctx });
    friends.add('bob');
    built = () => queueMicrotask(() => friends.delete('bob'));
    await reading;
    built = () => undefined;
    const ids = (await runQuery(target, {}, { ctx: person(new Set(['ann'])) })).map(
      (row) => (row as Post).id,
    );
    expect(ids).toEqual(['p1']);
  });

  /** Bob is a friend from the rows' arrival until the rule has been asked, or until `from()` has read. */
  const betweenLooks = (where: 'the rule' | 'from()') => {
    const friends = new Set(['ann']);
    let [begin, end] = [(): void => undefined, (): void => undefined];
    const target = registerQuery(
      'lookedPosts',
      query({
        input: t.object({}),
        live: true,
        policy: can<unknown, Post>('post:read', ({ actor, row }) => {
          if (row === null) return true;
          const seen = where === 'from()' || friendsOf(actor).has(row.authorId);
          if (where === 'the rule') queueMicrotask(end);
          return seen;
        }),
        cache: { tags: [{ entity: 'posts' }], ttlMs: 60_000 },
        sql: (_input, ctx) => {
          if (where === 'from()') queueMicrotask(begin);
          return from<Post>('posts', async () => {
            reads += 1;
            const mine = [...friendsOf(ctx.actor)];
            await Promise.resolve();
            if (where === 'the rule') begin();
            else end();
            return where === 'the rule'
              ? POSTS
              : POSTS.filter((post) => mine.includes(post.authorId));
          })
            .orderBy('id')
            .limit(10);
        },
      }),
    );
    return {
      target,
      ctx: person(friends),
      arm: () => {
        begin = () => void friends.add('bob');
        end = () => {
          friends.delete('bob');
          [begin, end] = [() => undefined, () => undefined];
        };
      },
    };
  };

  test.each(['the rule', 'from()'] as const)(
    'is kept nowhere either where the change was taken back once %s had seen it',
    async (where) => {
      const { target, ctx, arm } = betweenLooks(where);
      arm();
      expect(await ask(target, ctx)).toEqual(['p1']);
      // The one that saw Bob, and the one after it.
      expect(reads).toBe(2);
      expect(await ask(target, person(new Set(['ann'])))).toEqual(['p1']);
      expect(await ask(target, ctx)).toEqual(['p1']);
    },
  );

  test('nor where no rule is asked about rows, and from() met the change after a wait of its own', async () => {
    const target = registerQuery(
      'readLate',
      query({
        input: t.object({}),
        policy: can<unknown, Post>('post:read'),
        cache: { tags: [{ entity: 'posts' }], ttlMs: 60_000 },
        sql: (_input, ctx) =>
          from<Post>('posts', async () => {
            await new Promise<void>((go) => waiting.push(go));
            return POSTS.filter((post) => friendsOf(ctx.actor).has(post.authorId));
          }).orderBy('id'),
      }),
    );
    const friends = new Set(['ann']);
    const first = ask(target, person(friends));
    await begun(1);
    friends.add('bob');
    await release(1);
    await release(1);
    expect(await first).toEqual(['p1', 'p2']);
    const later = ask(target, person(new Set(['ann'])));
    await release(1);
    expect(await later).toEqual(['p1']);
  });

  test('is handed to nobody who is another by then: not to who waited, nor to who read it', async () => {
    const target = friendPosts(true);
    const [mine, theirs] = [new Set(['ann', 'bob']), new Set(['ann', 'bob'])];
    const first = ask(target, person(mine));
    await begun(1);
    const waited = ask(target, person(theirs));
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    expect(reads).toBe(1);
    // Of the one who waited, while the facts of the one who reads stay as they are.
    theirs.delete('bob');
    await release(1);
    expect(await first).toEqual(['p1', 'p2']);
    await release(1);
    expect(await waited).toEqual(['p1']);

    const own = ask(target, person(new Set(['ann', 'bob', 'eve'])));
    await release(1);
    expect(await own).toEqual(['p1', 'p2']);
    const lost = new Set(['bob']);
    const losing = ask(target, person(lost));
    await begun(1);
    lost.delete('bob');
    lost.add('ann');
    await release(1);
    // By now it is the one above, whose answer is kept: no third read.
    expect(await losing).toEqual(['p1']);
    expect(reads).toBe(4);
  });

  test('a page is kept nowhere, so nor is one refilled between a change and its return', async () => {
    const friends = new Set(['ann']);
    let windows = 0;
    const target = registerQuery(
      'pagedPosts',
      query({
        input: t.object({}),
        policy: scoped(
          can<unknown, Post>(
            'post:read',
            ({ actor, row }) => row === null || friendsOf(actor).has(row.authorId),
          ),
          () => [],
        ),
        cache: { tags: [{ entity: 'posts' }], ttlMs: 60_000 },
        sql: () =>
          from<Post>('posts', async ({ after }) => {
            windows += 1;
            if (after !== null) friends.add('bob');
            return [{ id: 'p0', authorId: 'eve' }, ...POSTS];
          }).orderBy('id'),
      }),
    );
    const pageOf = async (ctx: ReturnType<typeof person>) =>
      (await target.page({}, { first: 1, ctx })).rows.map((row) => (row as Post).id);
    expect(await pageOf(person(friends))).toEqual(['p1']);
    expect(windows).toBe(2);
    friends.delete('bob');
    expect(await pageOf(person(new Set(['ann'])))).toEqual(['p1']);
    expect(await ask(target, person(new Set(['ann'])))).toEqual(['p1']);
  });

  test('is read once more for who read it and all who waited, and not once for each', async () => {
    const target = friendPosts(true);
    const friends = new Set(['ann']);
    const [ctx, other] = [person(friends), person(new Set(['ann']))];
    const first = ask(target, ctx);
    await begun(1);
    const waiters = Array.from({ length: 10 }, () => ask(target, ctx));
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    friends.add('bob');
    await release(1);
    await release(1);
    for (const ids of await Promise.all([first, ...waiters])) expect(ids).toEqual(['p1', 'p2']);
    expect(reads).toBe(2);

    // Over the tier: another request, whose own facts never moved, waits under the first key.
    friends.delete('bob');
    const again = ask(target, ctx);
    await begun(1);
    const elsewhere = Array.from({ length: 10 }, (_, at) =>
      ask(target, at % 2 === 0 ? other : person(new Set(['ann']))),
    );
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    friends.add('bob');
    await release(1);
    // Who moved finds the answer of the ones above; the ten are one read, under the first key.
    expect(await again).toEqual(['p1', 'p2']);
    await release(1);
    for (const ids of await Promise.all(elsewhere)) expect(ids).toEqual(['p1']);
    expect(reads).toBe(4);
  });

  /** One read, moved while ten more of its request wait for it: the first, and the ten. */
  const elevenOf = async (
    target: AnyQuery,
    ctx: ReturnType<typeof ctxOf>,
    friends: Set<string>,
  ) => {
    const read = () => runQuery(target, {}, { ctx, surface: 'mcp' });
    const first = read();
    await begun(1);
    const waiters = Array.from({ length: 10 }, read);
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    friends.add('bob');
    return { first, waiters };
  };

  test('who waited is not counted by the limiter again, nor recorded twice', async () => {
    const records: AuditRecord[] = [];
    installAuditSink({ write: (record) => void records.push(record) });
    // One take more than the eleven and the read is refused.
    const rateLimit = { limit: 11, windowMs: 600_000 };
    const target = friendPosts(true, { query: { audit: true, rateLimit } });
    const friends = new Set(['ann']);
    const { first, waiters } = await elevenOf(target, person(friends), friends);
    await release(1);
    await release(1);
    for (const rows of await Promise.all([first, ...waiters])) expect(rows).toHaveLength(2);
    expect(records.map((record) => record.outcome)).toEqual(Array(11).fill('allowed'));
    // Ten were handed what one of the eleven read, whose own rows are of that read.
    expect(records.filter((record) => !record.replayed)).toHaveLength(1);
  });

  test('who waited is asked by the rule again, and refused where it says no by now', async () => {
    const records: AuditRecord[] = [];
    installAuditSink({ write: (record) => void records.push(record) });
    let admits = true;
    const target = friendPosts(true, {
      admits: () => admits,
      query: { audit: true, rateLimit: { limit: 11, windowMs: 600_000 } },
    });
    const friends = new Set(['ann']);
    const { first, waiters } = await elevenOf(target, person(friends), friends);
    admits = false;
    const refused = Promise.allSettled([first, ...waiters]);
    await release(1);
    for (const one of await refused) {
      expect(one.status === 'rejected' ? one.reason : undefined).toBeUltimateError('X_FORBIDDEN');
    }
    expect(reads).toBe(1);
    expect(records.filter((record) => record.outcome === 'denied')).toHaveLength(11);
    expect(records.filter((record) => record.replayed)).toHaveLength(0);
  });

  test('who waited for three that moved reads for itself, and that is kept nowhere', async () => {
    const target = friendPosts(true);
    const friends = new Set(['ann']);
    const asked = Array.from({ length: 5 }, () => ask(target, person(friends)));
    for (let flight = 1; flight <= 3; flight += 1) {
      await begun(1);
      for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
      expect(reads).toBe(flight);
      friends.add(`new-${String(flight)}`);
      await release(1);
    }
    // Each of the five by itself, and nobody waits for anybody any more.
    await release(5);
    expect(await Promise.all(asked)).toEqual(Array(5).fill(['p1']));
    expect(reads).toBe(8);
    const later = ask(target, person(friends));
    await release(1);
    expect(await later).toEqual(['p1']);
  });

  test('is not handed to another request that waited for it with the first facts', async () => {
    const target = friendPosts(true);
    const friends = new Set(['ann']);
    const first = ask(target, person(friends));
    await begun(1);
    const joined = ask(target, person(new Set(['ann'])));
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    expect(reads).toBe(1);
    friends.add('bob');
    await release(1);
    await release(2);
    expect(await Promise.all([first, joined])).toEqual([['p1', 'p2'], ['p1']]);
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
