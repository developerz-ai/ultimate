// The request is given another actor while a read of the first one is on its way: whoever the read's own
// functions ask `useContext()` for, on every surface, is the one it was admitted for.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Actor, ActorFactMap, Ctx } from '@ultimat3/core';
import { ctxOf, runWithContext, useContext, userActor } from '@ultimat3/core';
import type { ScopeCondition } from '@ultimat3/policy';
import { can, canActor, canInput, scoped } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { MAX_MOVED } from './cache';
import { query } from './query';
import { admittedCall, runQuery, sourceFor } from './read';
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
const person = (id: string, friends: readonly string[] = [], others: object = {}): Actor =>
  userActor({
    id,
    permissions: ['post:read'],
    facts: { friends: new Set(friends), ...others } as unknown as ActorFactMap,
  });
/** Beside the friends: nothing, or a fact no cache key can name. */
const BESIDE = [
  ['', {}],
  [' beside a function', { can: () => true }],
  [' beside a class instance', { service: new (class Service {})() }],
] as const;
const friendsOf = (actor: { readonly facts?: unknown } | null): Set<string> =>
  ((actor?.facts ?? {}) as { readonly friends: Set<string> }).friends;

beforeEach(() => resetQueries());
afterAll(() => resetQueries());

/** As an HTTP request's: one object, written to while it runs. */
const request = (id: string): { ctx: Ctx; become: (id: string) => void } => {
  const ctx = Object.assign({}, ctxOf({ actor: person(id) })) as Ctx & { actor: Actor };
  return {
    ctx,
    become: (next) => {
      ctx.actor = person(next);
    },
  };
};

const SURFACES = [
  ['a read', async (target, ctx) => runQuery(target, {}, { ctx })],
  ['a page', async (target, ctx) => (await target.page({}, { first: 5, ctx })).rows],
  ['a source', async (target, ctx) => (await sourceFor(target, {}, { ctx })).execute()],
] as const satisfies readonly (readonly [
  string,
  (target: ReturnType<typeof posts>, ctx: Ctx) => Promise<readonly object[]>,
])[];

/** Rows of whoever the provider finds in the context once it has waited, as a repository's are. */
const posts = (during: () => void) =>
  registerQuery(
    'posts',
    query({
      input: t.object({}),
      policy: can<unknown, Post>('post:read'),
      sql: () =>
        from<Post>('posts', async () => {
          during();
          await Promise.resolve();
          const { actor } = useContext();
          if (actor.id === 'eve') return expect.unreachable('asked as somebody who reads nothing');
          return POSTS.filter((post) => post.authorId === actor.id);
        }).orderBy('id'),
    }),
  );

describe.each(SURFACES)('%s whose request is given another actor', (_what, read) => {
  test('while its provider waits is answered for the one it admitted', async () => {
    const { ctx, become } = request('ann');
    let asked = 0;
    const target = posts(() => {
      asked += 1;
      if (asked === 1) become('bob');
    });
    expect(idsOf(await runWithContext(ctx, () => read(target, ctx)))).toEqual(['p1']);
    // Asked once more, and not a third time: nobody gives the child another.
    expect([asked, ctx.actor.id]).toEqual([2, 'bob']);
  });

  test('is not refused for what was said to that one', async () => {
    const { ctx, become } = request('ann');
    let asked = 0;
    const target = posts(() => {
      asked += 1;
      if (asked === 1) become('eve');
    });
    expect(idsOf(await read(target, ctx))).toEqual(['p1']);
  });

  test('before its provider is asked is of the first one too', async () => {
    const { ctx, become } = request('ann');
    const target = registerQuery(
      'late',
      query({
        input: {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate: async (value: unknown) => {
              await Promise.resolve();
              become('bob');
              return { value: value as object };
            },
          },
        },
        policy: can<unknown, Post>('post:read'),
        sql: () =>
          from<Post>('posts', () =>
            POSTS.filter((post) => post.authorId === useContext().actor.id),
          ).orderBy('id'),
      }),
    ) as unknown as ReturnType<typeof posts>;
    expect(idsOf(await read(target, ctx))).toEqual(['p1']);
  });

  test('is asked once where nobody changes it', async () => {
    let asked = 0;
    const target = posts(() => {
      asked += 1;
    });
    expect(idsOf(await read(target, request('bob').ctx))).toEqual(['p2']);
    expect(asked).toBe(1);
  });

  test.each(BESIDE)(
    'is of the facts its scope left, where that takes a friend away%s',
    async (_, others) => {
      const target = registerQuery(
        'fewer',
        query({
          input: t.object({}),
          policy: scoped(
            can<unknown, Post>('post:read'),
            (actor): readonly ScopeCondition<Post>[] => {
              const value = [...friendsOf(actor)];
              friendsOf(actor).delete('bob');
              return [{ column: 'authorId', op: 'in', value }];
            },
          ),
          sql: () => from<Post>('posts', () => POSTS).orderBy('id'),
        }),
      ) as ReturnType<typeof posts>;
      const ctx = ctxOf({ actor: person('me', ['ann', 'bob'], others) });
      expect(idsOf(await read(target, ctx))).toEqual(['p1']);
    },
  );
});

describe.each(SURFACES)(
  '%s whose scope takes somebody away each time it is asked',
  (_what, read) => {
    test.each(BESIDE)(
      'is refused, for the last one it listed is one it took away%s',
      async (_, others) => {
        let asked = 0;
        let scoping = 0;
        const target = registerQuery(
          'fewer',
          query({
            input: t.object({}),
            policy: scoped(
              can<unknown, Post>('post:read'),
              (actor): readonly ScopeCondition<Post>[] => {
                scoping += 1;
                const value = [...friendsOf(actor)];
                friendsOf(actor).delete(value.at(-1) ?? '');
                return [{ column: 'authorId', op: 'in', value }];
              },
            ),
            sql: () =>
              from<Post>('posts', () => {
                asked += 1;
                return POSTS;
              }).orderBy('id'),
          }),
        ) as ReturnType<typeof posts>;
        const friends = ['ann', 'bob', 'c', 'd', 'e'];
        const ctx = ctxOf({ actor: person('me', friends, others) });
        await expect(read(target, ctx)).rejects.toMatchObject({
          code: 'X_QUERY_SCOPE_UNCOMPOSABLE',
          cause: expect.stringContaining('each time the actor'),
        });
        expect([scoping, asked]).toEqual([1 + MAX_MOVED, 0]);
        // One that has nobody left to take away is answered: that list is the actor's.
        const few = ctxOf({ actor: person('me', ['ann', 'bob', 'c'], others) });
        expect(idsOf(await read(target, few))).toEqual([]);
      },
    );
  },
);

test.each([
  ['as its input is parsed', true],
  ['as the file is made', false],
])(
  'a download whose request is given another actor %s is of the one it admitted',
  async (_, early) => {
    const { ctx, become } = request('ann');
    const seen: string[] = [];
    const target = registerQuery(
      'file',
      query({
        input: {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate: async (value: unknown) => {
              await Promise.resolve();
              if (early) become('bob');
              return { value: value as object };
            },
          },
        },
        policy: can<unknown, Post>('post:read', () => {
          seen.push(`rule ${useContext().actor.id}`);
          return true;
        }),
        sql: () => from<Post>('posts', POSTS),
      }),
    );
    const made = await admittedCall(target, {}, { ctx }, async (_input, held) => {
      seen.push(`made ${useContext().actor.id}`);
      become('eve');
      await Promise.resolve();
      return `${held.actor.id} ${useContext().actor.id}`;
    });
    expect(made).toBe('ann ann');
    expect(seen).toEqual(['rule ann', 'made ann']);
  },
);

// A page and a source are kept nowhere: each is of the moment it was admitted, as any request is.
test.each(BESIDE)(
  'a read is of who is a friend by the end, where one left as it waited%s',
  async (_, others) => {
    const me = person('me', ['ann', 'bob'], others);
    let left = false;
    const target = registerQuery(
      'left',
      query({
        input: t.object({}),
        policy: scoped(
          can<unknown, Post>('post:read'),
          (actor): readonly ScopeCondition<Post>[] => [
            { column: 'authorId', op: 'in', value: [...friendsOf(actor)] },
          ],
        ),
        sql: () =>
          from<Post>('posts', async () => {
            await Promise.resolve();
            if (!left) friendsOf(me).delete('bob');
            left = true;
            return POSTS;
          }).orderBy('id'),
      }),
    ) as unknown as ReturnType<typeof posts>;
    expect(idsOf(await runQuery(target, {}, { ctx: ctxOf({ actor: me }) }))).toEqual(['p1']);
  },
);

test.each(BESIDE)(
  'a read whose provider takes somebody away each time it runs is refused at the last%s',
  async (_, others) => {
    const me = person('me', ['ann', 'bob', 'c', 'd', 'e'], others);
    let ran = 0;
    const target = registerQuery(
      'takes',
      query({
        input: t.object({}),
        policy: scoped(
          can<unknown, Post>('post:read'),
          (actor): readonly ScopeCondition<Post>[] => [
            { column: 'authorId', op: 'in', value: [...friendsOf(actor)] },
          ],
        ),
        sql: () =>
          from<Post>('posts', async () => {
            await Promise.resolve();
            ran += 1;
            friendsOf(me).delete([...friendsOf(me)].at(-1) ?? '');
            return POSTS;
          }).orderBy('id'),
      }),
    ) as unknown as ReturnType<typeof posts>;
    // The fourth run took bob away, and its rows are of a scope that still names him.
    await expect(runQuery(target, {}, { ctx: ctxOf({ actor: me }) })).rejects.toMatchObject({
      code: 'X_QUERY_SCOPE_UNCOMPOSABLE',
    });
    expect([ran, [...friendsOf(me)]]).toEqual([1 + MAX_MOVED, ['ann']]);
    // Then he stays away, and there is one more to go: ann. Nobody after that.
    expect(idsOf(await runQuery(target, {}, { ctx: ctxOf({ actor: me }) }))).toEqual([]);
  },
);

test.each(BESIDE)(
  'a read whose provider leaves the facts alone at the last try is served by it%s',
  async (_, others) => {
    const me = person('me', ['ann', 'bob', 'c', 'd', 'e'], others);
    let ran = 0;
    const target = registerQuery(
      'settles',
      query({
        input: t.object({}),
        policy: scoped(
          can<unknown, Post>('post:read'),
          (actor): readonly ScopeCondition<Post>[] => [
            { column: 'authorId', op: 'in', value: [...friendsOf(actor)] },
          ],
        ),
        sql: () =>
          from<Post>('posts', async () => {
            await Promise.resolve();
            ran += 1;
            if (ran <= MAX_MOVED) friendsOf(me).delete([...friendsOf(me)].at(-1) ?? '');
            return [...POSTS, { id: 'p9', authorId: 'c' }];
          }).orderBy('id'),
      }),
    ) as unknown as ReturnType<typeof posts>;
    // Three went, ann and bob stayed: the fourth is of a scope that names who is there by its end. The
    // third's still named c, who has a post.
    expect(idsOf(await runQuery(target, {}, { ctx: ctxOf({ actor: me }) }))).toEqual(
      POSTS.filter((post) => ['ann', 'bob'].includes(post.authorId)).map((post) => post.id),
    );
    expect([ran, [...friendsOf(me)]]).toEqual([1 + MAX_MOVED, ['ann', 'bob']]);
  },
);

describe('a rule that is handed no row', () => {
  const many = Array.from({ length: 50 }, (_, at) => ({
    id: `r${String(at + 10)}`,
    authorId: 'x',
  }));

  test.each([
    [
      'canActor',
      (count: () => void) =>
        canActor<{ org: string }, Post>('post:read', () => {
          count();
          return true;
        }),
    ],
    [
      'canInput',
      (count: () => void) =>
        canInput<{ org: string }, Post>('post:read', ({ input }) => {
          count();
          return input.org === 'o1';
        }),
    ],
  ])('%s is asked once by a live read, and a page seeks the rows it serves', async (name, rule) => {
    let asked = 0;
    const windows: (number | null)[] = [];
    const target = registerQuery(
      'live',
      query({
        input: t.object({ org: t.string }),
        live: true,
        policy: rule(() => {
          asked += 1;
        }),
        sql: () =>
          from<Post>('posts', ({ limit }: RowWindow) => {
            windows.push(limit);
            return many;
          })
            .orderBy('id')
            .limit(40),
      }),
    );
    const ctx = ctxOf({ actor: person('ann') });
    expect(await runQuery(target, { org: 'o1' }, { ctx })).toHaveLength(40);
    const forAll = asked;
    windows.length = 0;
    asked = 0;
    expect((await target.page({ org: 'o1' }, { first: 1, ctx })).rows).toHaveLength(1);
    expect(windows).toEqual([2]);
    // `canActor()` is asked before the input is parsed, and with the rest of the rule after it.
    const once = name === 'canActor' ? 2 : 1;
    expect([forAll, asked]).toEqual([once, once]);
  });
});
