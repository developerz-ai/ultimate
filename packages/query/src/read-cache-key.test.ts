// Single responsibility: a read's cache key is the PARSED input the policy decided about, never
// the raw payload. Keyed raw, an unknown search key (`?junk=N`) that the schema strips was a new
// tier entry and a database read per N — and every one of them evicted a hot entry. Now
// (#1281) such a key is refused before any read: no entry, no execution, `X_INPUT_INVALID`.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  declareTags,
  isolateDeclaredTags,
  isolateTiers,
  lruTier,
  registerTier,
  resetTiers,
  tag,
} from '@ultimat3/cache';
import { ctxOf, userActor } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { allow, can } from '@ultimat3/policy';
import { checkOf, makeSchema, pass, t } from '@ultimat3/schema';
import { cacheKeyFor, readAuthority } from './cache';
import { toQueryRoute } from './http';
import { toLiveQuery } from './live';
import { parsedQueryInput } from './parsed-input';
import { query, queryHash } from './query';
import { runQuery } from './read';
import { from } from './source';

let restore: (() => void) | undefined;
const restoreTags = isolateDeclaredTags();
declareTags(['post']);

beforeEach(() => {
  restore?.();
  restore = isolateTiers();
  resetTiers();
  registerTier(lruTier());
});

afterAll(() => {
  restore?.();
  restore = undefined;
  restoreTags();
});

test('a read whose rule is asked about its rows is not answered by an entry from before it was', async () => {
  interface Draft {
    readonly id: string;
    readonly ownerId: string;
  }
  const rows: readonly Draft[] = [
    { id: 'd1', ownerId: 'me' },
    { id: 'd2', ownerId: 'other' },
  ];
  const drafts = query({
    input: t.object({}),
    policy: can<unknown, Draft>('post:read', ({ actor, row }) => !row || row.ownerId === actor?.id),
    live: true,
    cache: { tags: [tag('post')], ttlMs: 60_000 },
    sql: () => from<Draft>('drafts', rows).orderBy('id').limit(10),
  }).named('drafts');
  const actor = userActor({ id: 'me', permissions: ['post:read'] });
  // What 33.3 filed under the actor: every row its `sql` returned.
  const old = cacheKeyFor('drafts', {}, [tag('post')], readAuthority(actor, 'actor'));
  const tier = lruTier();
  resetTiers();
  registerTier(tier);
  await tier.set(old, rows, { tags: [tag('post')], ttlMs: 60_000 });
  const ids = async () =>
    (await runQuery(drafts, {}, { ctx: ctxOf({ actor }) })).map((row) => (row as Draft).id);
  expect(await ids()).toEqual(['d1']);
  expect(await ids()).toEqual(['d1']);
});

function counted(name: string) {
  const counts = { executed: 0 };
  const target = query({
    input: t.object({ q: t.string }),
    policy: allow(),
    cache: { tags: [tag('post')], ttlMs: 60_000, scope: 'global' },
    sql: (input: { q: string }) =>
      from<{ readonly id: string }>('rows', async () => {
        counts.executed += 1;
        return [{ id: input.q }];
      }),
  }).named(name);
  return { target, counts };
}

const asReader = () => ({ ctx: ctxOf({ actor: userActor({ id: 'u-1' }) }) });

describe('the read cache key', () => {
  test('{ q, junk } is refused before it can be an entry or a read', async () => {
    const { target, counts } = counted('junkFeed');

    await runQuery(target, { q: 'a' }, asReader());
    for (const junk of [1, 2]) {
      await expect(runQuery(target, { q: 'a', junk }, asReader())).rejects.toMatchObject({
        code: 'X_INPUT_INVALID',
      });
    }

    expect(counts.executed).toBe(1);
  });

  test('a different declared value is still a different entry', async () => {
    const { target, counts } = counted('distinctFeed');

    await runQuery(target, { q: 'a' }, asReader());
    await runQuery(target, { q: 'b' }, asReader());

    expect(counts.executed).toBe(2);
  });

  test('over HTTP, ?junk= is a 400 that reaches neither the tier nor the source', async () => {
    const { target, counts } = counted('junkRoute');
    const server = httpServer({
      routes: [toQueryRoute(target)],
      config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
      hooks: { authenticate: () => userActor({ id: 'u-1' }) },
    });
    const get = (search: string): Promise<Response> =>
      server.fetch(new Request(`http://dev.test/_x/query/junk-route${search}`));

    expect((await get('?q=a')).status).toBe(200);
    for (const search of ['?q=a&junk=1', '?q=a&junk=2', '?junk=3&q=a']) {
      expect((await get(search)).status).toBe(400);
    }

    expect(counts.executed).toBe(1);
  });
});

describe('parsedQueryInput', () => {
  test('answers the input the schema keeps, and refuses a key it does not declare', async () => {
    const { target } = counted('parsedFeed');

    expect(await parsedQueryInput(target, { q: 'a' })).toEqual({ q: 'a' });
    await expect(parsedQueryInput(target, { q: 'a', junk: 1 })).rejects.toMatchObject({
      code: 'X_INPUT_INVALID',
    });
  });

  test('refuses an input the schema refuses, with the read path’s own code', async () => {
    const { target } = counted('refusedFeed');

    await expect(parsedQueryInput(target, { q: 1 })).rejects.toMatchObject({
      code: 'X_INPUT_INVALID',
    });
  });
});

describe('a live read’s identity', () => {
  test('`.live()` hashes the parsed input, and an undeclared key opens no window', async () => {
    const checkString = checkOf(t.string);
    const normalizedString = makeSchema<string, string>({ kind: 'string' }, (raw, path) => {
      const checked = checkString(raw, path);
      return checked.ok ? pass(checked.value.trim()) : checked;
    });
    const feed = query({
      input: t.object({ q: normalizedString }),
      policy: allow(),
      live: true,
      sql: (input: { q: string }) =>
        from<{ readonly id: string; readonly q: string }>('rows', [{ id: 'a', q: input.q }])
          .where({ q: input.q })
          .orderBy('id')
          .limit(10),
    }).named('liveJunk');
    const { ctx } = asReader();

    const plain = await toLiveQuery(feed, { q: 'a' }, { ctx, epoch: 'e' });
    const normalized = await toLiveQuery(feed, { q: ' a ' }, { ctx, epoch: 'e' });
    await expect(toLiveQuery(feed, { q: 'a', junk: 1 }, { ctx, epoch: 'e' })).rejects.toMatchObject(
      { code: 'X_INPUT_INVALID' },
    );

    expect(plain.queryHash).toBe(queryHash('liveJunk', { q: 'a' }));
    expect(normalized.queryHash).toBe(plain.queryHash);
  });
});
