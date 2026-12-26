// What a live query's rule is told, it is told as the same read over HTTP tells it: the input as the
// query parsed it, and the row its `sql` returned, the object itself. And what a shared window cannot
// answer as HTTP does, it says.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  ctxOf,
  resetInstrumentation,
  subscribe,
  useContext,
  userActor,
  uuidV7,
} from '@ultimat3/core';
import { from, type QueryPolicy, query, resetQueries, runQuery, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { applyPatches } from './apply-patches';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import type { JsonValue, LiveRow } from './json';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry } from './live-query';
import { SyncSocket, type WsLike } from './socket';
import { decode, type Frame } from './sync-protocol';

class FakeWs implements WsLike {
  readonly frames: Frame[] = [];
  send(data: string): number {
    this.frames.push(decode(data));
    return data.length;
  }
  close(): void {}
  subscribe(): void {}
  unsubscribe(): void {}
  getBufferedAmount(): number {
    return 0;
  }
}

type Stored = { readonly id: string | number; readonly rank: number; readonly ownerId: string };
type Rule = (asked: { row: Stored | null; input: Record<string, unknown> }) => boolean;

const alice = userActor({ id: 'alice', orgId: 'o1' });
const FORBIDDEN = { allowed: false, reason: 'refused', code: 'X_FORBIDDEN' } as const;
const by = (rule: Rule, scope?: QueryPolicy['scope']): QueryPolicy => ({
  kind: 'allow',
  label: 'post:read',
  permissions: [],
  children: [],
  run: ({ row, input }) =>
    rule({ row: row as Stored | null, input: input as Record<string, unknown> })
      ? { allowed: true }
      : FORBIDDEN,
  ...(scope === undefined ? {} : { scope }),
});

let name = '';
let warned: Readonly<Record<string, unknown>>[] = [];
beforeEach(() => {
  resetQueries();
  name = `posts${uuidV7().replaceAll('-', '')}`;
  warned = [];
  subscribe('log.record', ({ payload }) => {
    if (payload.message.startsWith('query.policy.')) {
      warned.push({ message: payload.message, ...payload.fields });
    }
  });
});
afterEach(() => resetInstrumentation());

/** One page on the query, folded as a browser folds it, beside the same read over HTTP. */
async function screen(
  policy: QueryPolicy,
  first: readonly Stored[],
  { input = {}, limit = 10 }: { readonly input?: JsonValue; readonly limit?: number } = {},
) {
  let rows = first;
  const target = registerQuery(
    name,
    query({
      input: t.object({ least: t.number.default(3), open: t.boolean.default(true) }),
      policy,
      live: true,
      sql: () =>
        from<Stored>('rule_posts', async () => rows)
          .orderBy('rank')
          .limit(limit),
    }),
  );
  const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() }).register(
    liveQueryDefinition(target, { ctx: ctxOf({ role: 'sync', buildId: 'build-1' }) }),
  );
  const ws = new FakeWs();
  const about = { ws, id: 's-1', clientBuildId: 'build-1', serverBuildId: 'build-1' };
  const socket = new SyncSocket({ ...about, actor: alice });
  const { frame } = await registry.subscribe({ socket, name, input });
  if (frame.type !== 'snapshot') return expect.unreachable('expected a snapshot');
  let at = 1;
  return {
    shown: () =>
      ws.frames
        .reduce<readonly LiveRow[]>(
          (held, each) => (each.type === 'patch' ? applyPatches(held, each.patches) : held),
          frame.rows as readonly LiveRow[],
        )
        .map((row) => row.id),
    http: async () =>
      (await runQuery(target, input, { ctx: ctxOf({ actor: alice }), surface: 'http' })).map(
        (row) => String((row as Stored).id),
      ),
    /** `stored`: the table as the write left it, where it wrote more rows than the feed has told yet. */
    write: async (after: Stored, stored?: readonly Stored[]) => {
      at += 1;
      rows = stored ?? [...rows.filter((row) => row.id !== after.id), after];
      const event: ChangeEvent = {
        table: 'rule_posts',
        op: 'update',
        before: null,
        after: { ...after, id: String(after.id) },
        lsn: formatLsn(at),
        txid: String(at),
        orgId: 'o1',
        at,
        write: null,
      };
      await registry.deliver(event);
    },
  };
}

const post = (id: string | number, rank: number): Stored => ({ id, rank, ownerId: 'alice' });

describe('the input a rule reads', () => {
  test('holds the default the schema gives it, for the first rows and for a change', async () => {
    const page = await screen(
      by(({ row, input }) => row === null || row.rank >= (input['least'] as number)),
      [post('a', 1), post('b', 5)],
    );
    expect(page.shown()).toEqual(['b']);
    await page.write(post('c', 2));
    await page.write(post('b', 6));
    expect(page.shown()).toEqual(await page.http());
    expect(page.shown()).toEqual(['b']);
  });

  test('is the parsed one where the subscription is decided about, too', async () => {
    const asked: unknown[] = [];
    const page = await screen(
      by(({ row, input }) => {
        if (row === null) asked.push(input['open']);
        return input['open'] === true;
      }),
      [post('a', 1)],
    );
    expect(page.shown()).toEqual(['a']);
    expect(asked).toEqual([true]);
  });
});

describe('the row a rule reads', () => {
  test('is the object the read returned, for the first rows and for a change', async () => {
    const closed = new WeakSet<object>();
    const kept = (row: Stored): Stored => {
      closed.add(row);
      return row;
    };
    const page = await screen(
      by(({ row }) => row === null || !closed.has(row)),
      [post('a', 1), kept(post('b', 2))],
    );
    expect(page.shown()).toEqual(['a']);
    await page.write(kept(post('a', 3)));
    expect(page.shown()).toEqual(await page.http());
    expect(page.shown()).toEqual([]);
  });

  test('has the id its table has: a page names rows by text, a rule need not', async () => {
    const page = await screen(
      by(({ row }) => row === null || row.id !== 2),
      [post(1, 1), post(2, 2)],
    );
    expect(page.shown()).toEqual(['1']);
    await page.write(post(2, 3));
    await page.write(post(1, 4));
    expect(page.shown()).toEqual(await page.http());
    expect(page.shown()).toEqual(['1']);
  });
});

describe('a scope over a window its limit cut', () => {
  const owned = (id: string, rank: number, ownerId: string): Stored => ({ id, rank, ownerId });
  const mine: QueryPolicy['scope'] = (actor) => [{ column: 'ownerId', op: 'eq', value: actor?.id }];
  const cut = () =>
    warned.filter((each) => each['message'] === 'query.policy.live_scope_after_cut');

  test('is said once for the query, with the edit that gives each reader a window', async () => {
    const page = await screen(
      by(() => true, mine),
      [owned('a', 1, 'bob'), owned('b', 2, 'bob'), owned('c', 3, 'alice')],
      { limit: 2 },
    );
    // One window is read for every subscriber and cut first; the paged read scopes first.
    expect(page.shown()).toEqual([]);
    expect(await page.http()).toEqual(['c']);
    await page.write(owned('a', 0, 'bob'));
    expect(cut()).toHaveLength(1);
    expect(cut()[0]).toMatchObject({ query: name, rule: 'post:read', limit: 2 });
    expect(String(cut()[0]?.['fix'])).toContain('.where({ ownerId })');
  });

  test('is not said of one that was cut before, and holds all there is by now', async () => {
    const page = await screen(
      by(() => true, mine),
      [owned('a', 1, 'alice'), owned('b', 2, 'alice')],
      { limit: 2 },
    );
    expect(page.shown()).toEqual(['a', 'b']);
    await page.write(owned('a', 1, 'bob'), [owned('a', 1, 'bob')]);
    expect(page.shown()).toEqual(await page.http());
    expect(cut()).toEqual([]);
  });

  test.each([
    ['said of a tenant’s that is cut, though another’s read since was not', 'o1', 1],
    ['not said of one that is not, though another’s was', 'o2', 0],
  ])('is %s', async (_what, orgId, times) => {
    const rows: Readonly<Record<string, readonly Stored[]>> = {
      o1: [owned('a', 1, 'bob'), owned('b', 2, 'bob')],
      o2: [owned('c', 1, 'bob')],
    };
    const target = query({
      input: t.object({}),
      policy: by(() => true, mine),
      live: true,
      sql: () =>
        from<Stored>('rule_posts', async () => rows[useContext().actor.orgId ?? ''] ?? [])
          .orderBy('rank')
          .limit(2),
    });
    const definition = liveQueryDefinition(registerQuery(name, target), { ctx: ctxOf() });
    for (const tenant of ['o1', 'o2']) await definition.snapshot({ input: {}, tenant });
    const [row] = rows[orgId] ?? [];
    const asked = { actor: userActor({ id: 'alice', orgId }), row: row as LiveRow, input: {} };
    expect(await definition.visible(asked)).toBe(false);
    expect(cut()).toHaveLength(times);
  });

  test('is not said of a window that holds all there is: then both show the same rows', async () => {
    const page = await screen(
      by(() => true, mine),
      [owned('a', 1, 'bob'), owned('c', 3, 'alice')],
      { limit: 3 },
    );
    expect(page.shown()).toEqual(await page.http());
    expect(page.shown()).toEqual(['c']);
    expect(cut()).toEqual([]);
  });
});

test('many rows a rule throws on, moved at once, have the window asked about once', async () => {
  const many = Array.from({ length: 200 }, (_, at) => post(`n${String(at).padStart(3, '0')}`, at));
  let asked = 0;
  // Every other one is a row nobody gave an author.
  const author = (row: object) => (row as { readonly author: { readonly id: string } }).author;
  const rule = by(({ row }) => {
    if (row === null) return true;
    asked += 1;
    return row.rank % 2 === 1 || author(row).id === 'alice';
  });
  const page = await screen(rule, many, { limit: 500 });
  expect(page.shown()).toHaveLength(100);
  asked = 0;
  const written = many.map((each) => ({ ...each, ownerId: 'someone' }));
  await page.write(written[1] as Stored, written);
  // Each moved row, and then the window: not the window again for each row it throws on.
  expect(asked).toBeGreaterThanOrEqual(2 * many.length);
  expect(asked).toBeLessThan(3 * many.length);
  expect(page.shown()).toEqual(await page.http());
});
