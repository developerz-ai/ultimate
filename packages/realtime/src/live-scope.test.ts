// A subscriber's `scoped()` conditions on the shared live window: what each one is served at the first
// snapshot, on every change and after a re-auth, and which scopes are refused at subscribe.

import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { type Actor, ctxOf, logger, userActor } from '@ultimat3/core';
import { arrayOf, bigint, clearRegistry, entity, money, text, uuid } from '@ultimat3/entity';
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

interface FeedRow extends LiveRow {
  readonly orgId: string;
  readonly ownerId: string;
  readonly likes: number;
}

const ROWS: FeedRow[] = [
  { id: 'p1', orgId: 'o1', ownerId: 'alice', likes: 0 },
  { id: 'p2', orgId: 'o1', ownerId: 'bob', likes: 0 },
];
/** The table: `change` writes to it first, as a database is written before its feed says so. */
let stored: readonly FeedRow[] = ROWS;

/** Structural, as in `live-definition.test.ts`: this package reaches the policy through the query one. */
const ownRowsOnly: QueryPolicy = {
  kind: 'allow',
  label: 'post:read',
  permissions: [],
  children: [],
  run: ({ actor, row }) => {
    if (actor === null) return { allowed: false, reason: 'anonymous', code: 'X_UNAUTHENTICATED' };
    if (row === null) return { allowed: true };
    const owner = (row as FeedRow).ownerId;
    return owner === actor.id
      ? { allowed: true }
      : {
          allowed: false,
          reason: `${String(actor.id)} does not own ${owner}`,
          code: 'X_FORBIDDEN',
        };
  },
};

let reads = 0;

function declareFeed(
  policy: QueryPolicy,
  limit = 50,
  name = 'liveFeed',
): ReturnType<typeof registerQuery> {
  return registerQuery(
    name,
    query({
      input: t.object({ orgId: t.string }),
      policy,
      live: true,
      sql: ({ orgId }) =>
        from<FeedRow>('posts', async () => {
          reads += 1;
          return stored;
        })
          .where({ orgId })
          .orderBy('id')
          .limit(limit),
    }),
  );
}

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

function socketFor(id: string, actor: Actor | null): { socket: SyncSocket; ws: FakeWs } {
  const ws = new FakeWs();
  const socket = new SyncSocket({
    ws,
    id,
    clientBuildId: 'build-1',
    serverBuildId: 'build-1',
    ...(actor === null ? {} : { actor }),
  });
  return { socket, ws };
}

const INPUT: JsonValue = { orgId: 'o1' };

/** The node's own context: services and a clock, and deliberately nobody's authority. */
const nodeCtx = (): ReturnType<typeof ctxOf> => ctxOf({ role: 'sync', buildId: 'build-1' });
const registryOf = (target: ReturnType<typeof registerQuery>): LiveQueryRegistry =>
  new LiveQueryRegistry({ source: new RingChangeBuffer() }).register(
    liveQueryDefinition(target, { ctx: nodeCtx() }),
  );
const registryFor = (policy: QueryPolicy): LiveQueryRegistry => registryOf(declareFeed(policy));

function change(after: FeedRow, before: FeedRow | null): ChangeEvent {
  stored = stored.map((row) => (row.id === after.id ? after : row));
  return {
    table: 'posts',
    op: 'update',
    before,
    after,
    lsn: formatLsn(2),
    txid: '2',
    orgId: 'o1',
    at: 1_000,
    write: null,
  };
}

/** `ownRowsOnly` with a scope: what the actor may see, as the filter a paged read hands down. */
const scopedTo = (scope: NonNullable<QueryPolicy['scope']>): QueryPolicy => ({
  ...ownRowsOnly,
  scope,
});
/** Mine or a friend's for a member, everything for an admin: a tree for one actor and not another. */
const mineOrShared = scopedTo((actor) =>
  actor?.roles.includes('admin') === true
    ? []
    : [
        {
          or: [
            { column: 'ownerId', op: 'eq', value: actor?.id },
            { column: 'likes', op: 'gt', value: 10 },
          ],
        },
      ],
);

beforeEach(() => {
  resetQueries();
  stored = ROWS;
  reads = 0;
});

describe('which scopes a live window serves', () => {
  test('a scope the live window cannot serve is refused to the subscriber it holds for', async () => {
    const registry = registryFor(mineOrShared);
    const member = socketFor('s-member', userActor({ id: 'alice', orgId: 'o1' }));
    await expect(
      registry.subscribe({ socket: member.socket, name: 'liveFeed', input: INPUT }),
    ).rejects.toBeUltimateError('X_QUERY_SCOPE_UNCOMPOSABLE');
    // Refused before the window was read: nothing was served and then withdrawn.
    expect(reads).toBe(0);

    // The admin's scope is the empty conjunction, which every live window serves.
    const admin = socketFor('s-admin', userActor({ id: 'bob', orgId: 'o1', roles: ['admin'] }));
    const seated = await registry.subscribe({
      socket: admin.socket,
      name: 'liveFeed',
      input: INPUT,
    });
    expect(seated.frame.type).toBe('snapshot');
  });

  test('and a socket that becomes that subscriber is refused under its sid, not left subscribed', async () => {
    const registry = registryFor(mineOrShared);
    const viewer = socketFor('s-moving', userActor({ id: 'bob', orgId: 'o1', roles: ['admin'] }));
    const { subscription } = await registry.subscribe({
      socket: viewer.socket,
      name: 'liveFeed',
      input: INPUT,
    });
    viewer.ws.frames.length = 0;

    viewer.socket.actor = userActor({ id: 'alice', orgId: 'o1' });
    // Not in the answer: those are the sids a policy denied, and nothing was denied here.
    expect(await registry.reauthorize(viewer.socket)).toEqual([]);
    expect(viewer.socket.queries.size).toBe(0);
    expect(viewer.ws.frames).toEqual([
      expect.objectContaining({
        type: 'ack',
        ref: subscription.sid,
        error: expect.objectContaining({ code: 'X_QUERY_SCOPE_UNCOMPOSABLE' }),
      }),
    ]);

    const owned = ROWS[0] as FeedRow;
    await registry.deliver(change({ ...owned, likes: 9 }, owned));
    expect(viewer.ws.frames).toHaveLength(1);
  });

  test('a subscriber the policy refuses hears that first, whatever its scope', async () => {
    const registry = registryFor(mineOrShared);
    const nobody = socketFor('s-anon', null);
    await expect(
      registry.subscribe({ socket: nobody.socket, name: 'liveFeed', input: INPUT }),
    ).rejects.toBeUltimateError('X_UNAUTHENTICATED');
  });

  test('a scope of conditions alone, and-grouped or not, subscribes: the rule decides each row', async () => {
    const registry = registryFor(
      scopedTo((actor) => [{ and: [{ column: 'ownerId', op: 'eq', value: actor?.id }] }]),
    );
    const alice = socketFor('s-alice', userActor({ id: 'alice', orgId: 'o1' }));
    const { frame } = await registry.subscribe({
      socket: alice.socket,
      name: 'liveFeed',
      input: INPUT,
    });
    if (frame.type !== 'snapshot') expect.unreachable('expected a snapshot');
    expect(frame.rows.map((row) => row.id)).toEqual(['p1']);
  });
});

describe('a scope of conditions narrows the socket as it narrows HTTP, whatever the rule admits', () => {
  const { run: _own, ...shape } = ownRowsOnly;
  /** Any signed-in member may read any post: only the scope says whose. */
  const memberMayRead: QueryPolicy = {
    ...shape,
    run: ({ actor }) =>
      actor === null
        ? { allowed: false, reason: 'anonymous', code: 'X_UNAUTHENTICATED' }
        : { allowed: true },
  };
  const mine: QueryPolicy = {
    ...memberMayRead,
    scope: (actor) =>
      actor?.roles.includes('admin') === true
        ? []
        : [{ column: 'ownerId', op: 'eq', value: actor?.id }],
  };
  const memberOf = (id: string, roles: readonly string[] = []) =>
    userActor({ id, orgId: 'o1', roles });
  const subscribed = async (registry: LiveQueryRegistry, id: string, roles?: readonly string[]) => {
    const seat = socketFor(`s-${id}`, memberOf(id, roles));
    const { frame } = await registry.subscribe({
      socket: seat.socket,
      name: 'liveFeed',
      input: INPUT,
    });
    if (frame.type !== 'snapshot') expect.unreachable('expected a snapshot');
    return { ...seat, ids: frame.rows.map((row) => row.id) };
  };
  const patchesOf = (ws: FakeWs) =>
    ws.frames.flatMap((frame) => (frame.type === 'patch' ? frame.patches : []));

  test('on the first snapshot, per subscriber of one window', async () => {
    const registry = registryFor(mine);
    expect((await subscribed(registry, 'alice')).ids).toEqual(['p1']);
    expect((await subscribed(registry, 'bob')).ids).toEqual(['p2']);
    expect((await subscribed(registry, 'root', ['admin'])).ids).toEqual(['p1', 'p2']);
  });

  test('on every change: a row that leaves the scope is removed, one that enters it arrives', async () => {
    const registry = registryFor(mine);
    const alice = await subscribed(registry, 'alice');
    const bob = await subscribed(registry, 'bob');
    const carol = await subscribed(registry, 'carol');
    expect(carol.ids).toEqual([]);
    const owned = ROWS[0] as FeedRow;
    await registry.deliver(change({ ...owned, ownerId: 'carol' }, owned));
    expect(patchesOf(alice.ws)).toMatchObject([{ op: 'delete', id: 'p1' }]);
    expect(patchesOf(carol.ws)).toMatchObject([
      { op: 'insert', id: 'p1', row: { ownerId: 'carol' } },
    ]);
    // The row was never Bob's, and nothing says to him that it moved.
    expect(bob.ws.frames).toEqual([]);
  });

  test('after a re-auth the window is the new actor’s', async () => {
    const registry = registryFor(mine);
    const seat = await subscribed(registry, 'alice');
    seat.socket.actor = memberOf('bob');
    expect(await registry.reauthorize(seat.socket)).toEqual([]);
    await registry.repair(seat.socket);
    const [frame] = seat.ws.frames;
    if (frame?.type !== 'snapshot') expect.unreachable('expected the new actor’s snapshot');
    expect(frame.rows.map((row) => row.id)).toEqual(['p2']);
  });

  test('a condition on a column the rows lack is refused, as the same read is over HTTP', async () => {
    const target = declareFeed({
      ...memberMayRead,
      scope: () => [{ column: 'archived', op: 'neq', value: true }],
    });
    const registry = registryOf(target);
    await expect(subscribed(registry, 'alice')).rejects.toBeUltimateError(
      'X_QUERY_COLUMN_UNSELECTED',
    );
    await expect(
      runQuery(target, INPUT, { ctx: ctxOf({ actor: memberOf('alice') }) }),
    ).rejects.toBeUltimateError('X_QUERY_COLUMN_UNSELECTED');
  });

  test('compares by the declared kind of the column, as the read does', async () => {
    entity('live_scope_amounts', {
      columns: { id: text({ max: 8 }).primaryKey(), amount: bigint() },
    });
    const target = registerQuery(
      'liveFeed',
      query({
        input: t.object({ orgId: t.string }),
        policy: { ...memberMayRead, scope: () => [{ column: 'amount', op: 'gte', value: '10' }] },
        live: true,
        sql: () =>
          from('live_scope_amounts', [
            { id: 'a', amount: '9' },
            { id: 'b', amount: '10' },
          ])
            .orderBy('amount')
            .limit(10),
      }),
    );
    const registry = registryOf(target);
    // As text '9' comes after '10'; as the number the column holds it does not.
    expect((await subscribed(registry, 'alice')).ids).toEqual(['b']);
    clearRegistry();
  });

  test('one over a whole money or an array is refused at subscribe, to whom it holds for', async () => {
    entity('live_scope_offers', {
      columns: { id: uuid().primaryKey(), price: money(), tags: arrayOf(text()) },
    });
    const offers = [{ id: 'a', price: { minor: 900, currency: 'EUR' }, tags: ['a'] }];
    const conditions = [
      { column: 'price', op: 'lte', value: { minor: 100, currency: 'EUR' } },
      { column: 'tags', op: 'neq', value: ['a'] },
      // A plain number: only the column's declared kind says that nothing compares with it.
      { column: 'price', op: 'neq', value: 100 },
    ] as const;
    for (const condition of conditions) {
      resetQueries();
      const registry = registryOf(
        registerQuery(
          'liveFeed',
          query({
            input: t.object({ orgId: t.string }),
            policy: {
              ...memberMayRead,
              scope: (actor) => (actor?.roles.includes('admin') === true ? [] : [condition]),
            },
            live: true,
            sql: () => from('live_scope_offers', offers).orderBy('id').limit(10),
          }),
        ),
      );
      await expect(subscribed(registry, 'alice')).rejects.toBeUltimateError(
        'X_QUERY_SCOPE_UNCOMPOSABLE',
      );
      expect((await subscribed(registry, 'root', ['admin'])).ids).toEqual(['a']);
    }
    clearRegistry();
  });

  test('is asked anew of each row that changes and of a window sent whole, not as time goes by', async () => {
    let least = 0;
    const registry = registryFor({
      ...memberMayRead,
      scope: () => [{ column: 'likes', op: 'gte', value: least }],
    });
    const alice = await subscribed(registry, 'alice');
    expect(alice.ids).toEqual(['p1', 'p2']);
    least = 5;
    const owned = ROWS[0] as FeedRow;
    await registry.deliver(change({ ...owned, likes: 1 }, owned));
    expect(patchesOf(alice.ws)).toMatchObject([{ op: 'delete', id: 'p1' }]);
    // Nothing happened to the other row: it is out of the scope by now, and on that screen still.
    const shown = applyPatches(ROWS, patchesOf(alice.ws));
    expect(shown.map((row) => row.id)).toEqual(['p2']);
    // Whoever reads now is given what the scope says now, and so is that page with its next window.
    expect((await subscribed(registry, 'bob')).ids).toEqual([]);
    for (const sid of alice.socket.queries.keys()) alice.socket.markDesynced(sid);
    await registry.repair(alice.socket);
    expect(alice.ws.frames.at(-1)).toMatchObject({ type: 'snapshot', rows: [] });
  });
});

test('a window compiled again after it was forgotten is asked whether its limit cut it now', async () => {
  const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
  try {
    const target = declareFeed(
      scopedTo((actor) => [{ column: 'ownerId', op: 'eq', value: actor?.id }]),
      1,
      // Told once for a query, by its name: a repeat of this test is another one's.
      `cut${crypto.randomUUID().replaceAll('-', '')}`,
    );
    const definition = liveQueryDefinition(target, { ctx: nodeCtx(), maxWindows: 1 });
    const actor = userActor({ id: 'bob', orgId: 'o1' });
    const other: JsonValue = { orgId: 'o2' };
    await definition.authorize?.({ actor, input: INPUT });
    await definition.snapshot({ input: other, tenant: 'o1' });
    const { rows } = await definition.snapshot({ input: INPUT, tenant: 'o1' });
    expect(rows.map(({ id }) => id)).toEqual(['p1']);
    for (const row of rows)
      expect(await definition.visible({ actor, row, input: INPUT })).toBe(false);
    expect(warn.mock.calls.map(([said]) => said)).toEqual(['query.policy.live_scope_after_cut']);
  } finally {
    warn.mockRestore();
  }
});
