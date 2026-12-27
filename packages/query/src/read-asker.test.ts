// Single responsibility: every callback of one read sees the actor it admitted, and the rule of a live
// read is asked about each row, whatever the app's own functions do while they run or are waited for.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { isolateTiers, lruTier, registerTier, resetTiers } from '@ultimat3/cache';
import type { Actor, ActorFactMap, Ctx } from '@ultimat3/core';
import {
  ctxOf,
  defineService,
  parentContext,
  resetServices,
  runWithContext,
  useContext,
  userActor,
} from '@ultimat3/core';
import { recordingClient, setDbClient, withTransaction } from '@ultimat3/db';
import { and, can, type Policy, type ScopeCondition, scoped } from '@ultimat3/policy';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import { t } from '@ultimat3/schema';
import { query } from './query';
import { overrideRows, runQuery, sourceFor } from './read';
import { registerQuery, resetQueries } from './registry';
import type { RowWindow } from './source';
import { from } from './source';

interface Post {
  readonly id: string;
  readonly authorId: string;
}
const POSTS: readonly Post[] = [
  { id: 'p1', authorId: 'ann' },
  { id: 'p2', authorId: 'bob' },
];
const idsOf = (rows: readonly object[]): readonly string[] => rows.map((row) => (row as Post).id);
const person = (id: string, friends?: Set<string>): Actor =>
  userActor({
    id,
    permissions: ['post:read'],
    ...(friends === undefined ? {} : { facts: { friends } as unknown as ActorFactMap }),
  });
const friendsOf = (actor: { readonly facts?: unknown } | null): Set<string> =>
  ((actor?.facts ?? {}) as { readonly friends: Set<string> }).friends;

let reads = 0;
let restore: (() => void) | undefined;
beforeEach(() => {
  resetQueries();
  resetServices();
  reads = 0;
  restore?.();
  restore = isolateTiers();
  resetTiers();
  registerTier(lruTier());
});
afterAll(() => {
  restore?.();
  resetServices();
});

const live = (policy: Policy<unknown, Post>, rows: readonly Post[] = POSTS) =>
  registerQuery(
    'livePosts',
    query({
      input: t.object({}),
      live: true,
      policy,
      sql: () =>
        from<Post>('posts', () => {
          reads += 1;
          return rows;
        })
          .orderBy('id')
          .limit(10),
    }),
  );

describe('the rule of a live read', () => {
  const ann = () => ctxOf({ actor: person('ann') });

  test.each<[string, Policy<unknown, Post>]>([
    [
      'looks at the property and not at the row',
      can<unknown, Post>('post:read', (args) => {
        const row = Object.getOwnPropertyDescriptor(args, 'row')?.value as Post | null | undefined;
        return row === undefined || row === null || row.authorId === args.actor?.id;
      }),
    ],
    [
      'asks what kind of property it is',
      can<unknown, Post>('post:read', (args) => {
        const { get } = Object.getOwnPropertyDescriptor(args, 'row') ?? {};
        return get !== undefined || args.row?.authorId === args.actor?.id;
      }),
    ],
    [
      'is a policy the app put together by hand',
      {
        ...can<unknown, Post>('post:read'),
        run: ({ row, actor }) =>
          row === null || row.authorId === actor?.id
            ? { allowed: true }
            : { allowed: false, code: 'X_FORBIDDEN', reason: 'not theirs' },
      },
    ],
  ])('is asked about every row where it %s', async (_how, policy) => {
    const target = live(policy);
    expect(idsOf(await runQuery(target, {}, { ctx: ann() }))).toEqual(['p1']);
    expect(idsOf((await target.page({}, { first: 5, ctx: ann() })).rows)).toEqual(['p1']);
  });

  test('is asked once where the framework built all of it and none reads a row', async () => {
    let asked = 0;
    const counted = { ...person('ann') };
    const permissions = counted.permissions;
    Object.defineProperty(counted, 'permissions', {
      get: () => {
        asked += 1;
        return permissions;
      },
      enumerable: true,
    });
    const rows = Array.from({ length: 50 }, (_, at) => ({ id: `r${String(at)}`, authorId: 'x' }));
    const target = live(
      and(can<unknown, Post>('post:read'), can<unknown, Post>('post:read')),
      rows,
    );
    expect(await runQuery(target, {}, { ctx: ctxOf({ actor: counted }) })).toHaveLength(10);
    expect(asked).toBeLessThan(20);
  });
});

describe('the actor a read admitted', () => {
  const [alice, bob] = [person('ann'), person('bob')];
  /** As an HTTP request's: written to while it runs, its services made for whoever it holds. */
  const request = (actor: Actor): { ctx: Ctx; become: (next: Actor) => void } => {
    const held = Object.assign({}, ctxOf({ actor })) as Ctx & { actor: Actor };
    const made = (): Ctx => ctxOf({ actor: held.actor });
    Object.defineProperty(held, 'services', { get: () => made().services });
    return {
      ctx: held,
      become: (next) => {
        held.actor = next;
      },
    };
  };

  test('is the one its rule, its sql and its services see, whoever the request holds by then', async () => {
    const seen: string[] = [];
    const target = registerQuery(
      'mine',
      query({
        input: t.object({}),
        policy: scoped(
          can<unknown, Post>(
            'post:read',
            ({ row, ctx }) => row === null || row.authorId === ctx?.actor.id,
          ),
          () => [],
        ),
        sql: (_input, ctx) =>
          from<Post>('posts', () => {
            seen.push(ctx.actor.id, String(ctx.services['whose']));
            return POSTS;
          }).orderBy('id'),
      }),
    );
    defineService('whose', ({ actor }) => actor.id);
    const { ctx, become } = request(alice);
    const source = await sourceFor(target, {}, { ctx });
    become(bob);
    expect(idsOf(await source.execute())).toEqual(['p1']);
    expect(seen).toEqual(['ann', 'ann']);
    // The caller's own object is as the caller left it.
    expect(ctx.actor.id).toBe('bob');
    expect(ctx.services['whose']).toBe('bob');
  });

  test('and a read made as somebody else with the context it was handed is still of that request', async () => {
    const { ctx } = request(alice);
    const parents: unknown[] = [];
    const inner = registerQuery(
      'inner',
      query({
        input: t.object({}),
        policy: can<unknown, Post>('post:read'),
        sql: () => {
          parents.push(parentContext(useContext()));
          return from<Post>('posts', POSTS);
        },
      }),
    );
    const outer = registerQuery(
      'outer',
      query({
        input: t.object({}),
        policy: can<unknown, Post>('post:read'),
        sql: (_input, handed) =>
          from<Post>('posts', async () => {
            await runQuery(inner, {}, { ctx: handed, actor: bob });
            return POSTS;
          }),
      }),
    );
    await runQuery(outer, {}, { ctx });
    expect(parents).toHaveLength(1);
    expect(parents[0]).toBe(ctx);
  });

  test('is the one that is asked about after the input was waited for', async () => {
    const { ctx, become } = request(alice);
    const target = registerQuery(
      'validated',
      query({
        input: {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate: async (value: unknown) => {
              await Promise.resolve();
              become(bob);
              return { value: value as object };
            },
          },
        } satisfies StandardSchemaV1<object, object>,
        policy: can<unknown, Post>('post:read'),
        sql: (_input, held) =>
          from<Post>('posts', () => POSTS.filter((post) => post.authorId === held.actor.id)),
      }),
    );
    expect(idsOf(await runQuery(target, {}, { ctx }))).toEqual(['p1']);
  });
});

describe('a scope or a rule that changes the actor it is asked about', () => {
  test('leaves nothing kept, and is answered from nothing kept', async () => {
    let takes = true;
    const target = registerQuery(
      'takenPosts',
      query({
        input: t.object({}),
        policy: scoped(
          can<unknown, Post>('post:read'),
          (actor): readonly ScopeCondition<Post>[] => {
            const value = [...friendsOf(actor)];
            if (takes) friendsOf(actor).delete('bob');
            return [{ column: 'authorId', op: 'in', value }];
          },
        ),
        cache: { tags: [{ entity: 'posts' }], ttlMs: 60_000 },
        sql: () =>
          from<Post>('posts', () => {
            reads += 1;
            return POSTS;
          }).orderBy('id'),
      }),
    );
    const ask = async (...friends: readonly string[]) =>
      idsOf(await runQuery(target, {}, { ctx: ctxOf({ actor: person('me', new Set(friends)) }) }));
    await ask('ann', 'bob');
    takes = false;
    expect(await ask('ann')).toEqual(['p1']);
    expect(await ask('ann', 'bob')).toEqual(['p1', 'p2']);
    expect(reads).toBe(3);
  });

  test('nor is one that lets somebody in for as long as it is asked', async () => {
    let lets = true;
    const target = registerQuery(
      'letIn',
      query({
        input: t.object({}),
        policy: scoped(
          can<unknown, Post>('post:read'),
          (actor): readonly ScopeCondition<Post>[] => {
            const friends = friendsOf(actor);
            if (lets) {
              friends.add('bob');
              queueMicrotask(() => friends.delete('bob'));
            }
            return [{ column: 'authorId', op: 'in', value: [...friends] }];
          },
        ),
        cache: { tags: [{ entity: 'posts' }], ttlMs: 60_000 },
        sql: () => from<Post>('posts', () => POSTS).orderBy('id'),
      }),
    );
    const ask = async () =>
      idsOf(await runQuery(target, {}, { ctx: ctxOf({ actor: person('me', new Set(['ann'])) }) }));
    await ask();
    lets = false;
    expect(await ask()).toEqual(['p1']);
  });
});

describe('the window a provider is handed', () => {
  test('can be cloned, spread and written as JSON before the hop in it is applied', async () => {
    const hop = {
      via: { column: 'authorId' as const, entity: 'friends', target: 'friendId' },
      where: [{ column: 'userId', op: 'eq' as const, value: 'me' }],
    };
    const applied: unknown[] = [];
    for (const copy of [
      (window: RowWindow) => structuredClone(window),
      (window: RowWindow) => ({ ...window }),
      (window: RowWindow) => JSON.parse(JSON.stringify(window)) as RowWindow,
      (window: RowWindow) => window,
    ]) {
      resetQueries();
      const target = registerQuery(
        'friendPosts',
        query({
          input: t.object({}),
          policy: scoped(can<unknown, Post>('post:read'), () => [hop]),
          sql: () =>
            from<Post>('posts', (window) => {
              expect(Array.isArray(window.nodes)).toBe(true);
              for (const node of copy(window).nodes ?? []) applied.push(node);
              return POSTS.slice(0, 1);
            }).orderBy('id'),
        }),
      );
      expect(idsOf(await runQuery(target, {}, { ctx: ctxOf({ actor: person('me') }) }))).toEqual([
        'p1',
      ]);
    }
    expect(applied).toEqual([hop, hop, hop, hop]);
  });
});

test('a read that keeps nothing still tells the request which transaction it was made in', async () => {
  setDbClient(recordingClient());
  let price = 10;
  const target = registerQuery(
    'plan',
    query({
      input: t.object({}),
      policy: can<unknown, Post>('post:read'),
      sql: () => from<Post>('posts', () => [{ id: String(price), authorId: 'x' }]),
    }),
  );
  // No key can name a function, so nothing keeps what this one reads.
  const nameless = userActor({
    id: 'me',
    permissions: ['post:read'],
    facts: { may: () => true } as unknown as ActorFactMap,
  });
  const ctx = ctxOf({ actor: person('ann') });
  const seen = await runWithContext(ctx, async () => {
    const before = idsOf(await runQuery(target, {}));
    await withTransaction(async () => {
      price = 20;
      await runQuery(target, {}, { actor: nameless });
    });
    return [before, idsOf(await runQuery(target, {}))];
  });
  setDbClient(undefined);
  expect(seen).toEqual([['10'], ['20']]);
});

test('a list handed to compare() is the one of then, whatever becomes of it while the rows are read', async () => {
  const friends = ['ann'];
  const target = registerQuery(
    'compared',
    query({
      input: t.object({}),
      policy: can<unknown, Post>('post:read'),
      sql: () =>
        from<Post>('posts', async () => {
          friends.push('bob');
          return POSTS;
        }).compare('authorId', 'in', friends),
    }),
  );
  const ctx = ctxOf({ actor: person('me') });
  expect(idsOf(await runQuery(target, {}, { ctx }))).toEqual(['p1']);
});

test('rows put in for a query while its input was validated are kept nowhere', async () => {
  let validated = (): void => undefined;
  const target = registerQuery(
    'overridden',
    query({
      input: {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: async (value: unknown) => {
            await Promise.resolve();
            validated();
            return { value: value as object };
          },
        },
      } satisfies StandardSchemaV1<object, object>,
      policy: can<unknown, Post>('post:read'),
      cache: { tags: [{ entity: 'posts' }], ttlMs: 60_000 },
      sql: () => from<Post>('posts', () => POSTS).orderBy('id'),
    }),
  );
  const ask = async () =>
    idsOf(await runQuery(target, {}, { ctx: ctxOf({ actor: person('ann') }) }));
  validated = () => overrideRows(target, [{ id: 'canned', authorId: 'x' }]);
  expect(await ask()).toEqual(['canned']);
  validated = () => overrideRows(target, undefined);
  expect(await ask()).toEqual(['p1', 'p2']);
});
