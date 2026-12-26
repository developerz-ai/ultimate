// A live query sends the columns its read selects, whatever the change carries: the change feed
// hands over the whole table row, so each path on which a row reaches a subscriber is asked here,
// the windows that hold no row among them.

import { beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, UltimateError, userActor, WRITE_DIGEST_LENGTH } from '@ultimat3/core';
import { from, type QueryPolicy, query, resetQueries, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import type { LiveCursor } from './cursor';
import type { LiveRow } from './json';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry } from './live-query';
import { matcherFor } from './matcher-bridge';
import { SyncSocket, type WsLike } from './socket';
import { decode, type Frame } from './sync-protocol';

interface Post extends LiveRow {
  readonly ownerId: string;
  readonly open: boolean;
  /** In the table and in every change, and in no `select` below. */
  readonly body: string;
}
const SELECTED = ['id', 'open', 'ownerId'];
const post = (id: string, ownerId = 'alice', open = true): Post => ({
  id,
  ownerId,
  open,
  body: `body of ${id}`,
});
const INPUT = { room: 'r1' };

/** The table a change is written to first, as the database is before its feed says so. */
let table: Post[] = [];
let reads = 0;
let failing = false;
let position = 1;

const unavailable = () =>
  new UltimateError({
    code: 'X_DB_UNAVAILABLE',
    cause: 'no connection',
    fix: 'x doctor --json',
  });

const everyone: QueryPolicy = {
  kind: 'allow',
  label: 'post:read',
  permissions: [],
  children: [],
  run: () => ({ allowed: true }),
};
const mine: QueryPolicy = {
  ...everyone,
  scope: (actor) => [{ column: 'ownerId', op: 'eq', value: actor?.id }],
};

const declared = (policy: QueryPolicy) =>
  registerQuery(
    'openPosts',
    query({
      input: t.object({ room: t.string }),
      policy,
      live: true,
      sql: () =>
        from<Omit<Post, 'body'>>('posts', async () => {
          reads += 1;
          if (failing) throw unavailable();
          return table
            .filter((row) => row.open)
            .map(({ id, ownerId, open }) => ({ id, ownerId, open }));
        })
          .where({ open: true })
          .orderBy('id')
          .limit(50),
    }),
  );

function registryFor(policy: QueryPolicy = everyone, maxWindows?: number): LiveQueryRegistry {
  return new LiveQueryRegistry({ source: new RingChangeBuffer() }).register(
    liveQueryDefinition(declared(policy), {
      ctx: ctxOf({ role: 'sync', buildId: 'build-1' }),
      lsn: () => formatLsn(position),
      ...(maxWindows === undefined ? {} : { maxWindows }),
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

async function seated(
  registry: LiveQueryRegistry,
  id: string,
  options: { room?: string; cursor?: LiveCursor; sid?: string } = {},
) {
  const ws = new FakeWs();
  const socket = new SyncSocket({
    ws,
    id: `s-${id}-${position}`,
    clientBuildId: 'build-1',
    serverBuildId: 'build-1',
    actor: userActor({ id, orgId: 'o1' }),
  });
  const { frame, subscription } = await registry.subscribe({
    socket,
    name: 'openPosts',
    input: { room: options.room ?? INPUT.room },
    ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    ...(options.sid === undefined ? {} : { sid: options.sid }),
  });
  return { ws, socket, frame, subscription };
}

/** Every row a list of frames put on the wire, whole or the columns of it that changed. */
const rowsOf = (frames: readonly Frame[]): readonly LiveRow[] =>
  frames.flatMap((frame) => {
    if (frame.type === 'snapshot') return frame.rows as readonly LiveRow[];
    if (frame.type !== 'patch') return [];
    return frame.patches.flatMap((patch) => (patch.row === null ? [] : [patch.row as LiveRow]));
  });
const shown = (frames: readonly Frame[]) => ({
  ids: rowsOf(frames).map((row) => row.id),
  columns: [...new Set(rowsOf(frames).flatMap((row) => Object.keys(row)))].sort(),
});

const changed = (
  op: ChangeEvent['op'],
  before: Post | null,
  after: Post | null,
  write: string | null = null,
): ChangeEvent => {
  position += 1;
  if (op === 'truncate') table = [];
  if (before !== null) table = table.filter((row) => row.id !== before.id);
  if (after !== null) table = [...table, after];
  return {
    table: 'posts',
    op,
    before,
    after,
    lsn: formatLsn(position),
    txid: String(position),
    orgId: 'o1',
    at: 1_000,
    write,
  };
};

beforeEach(() => {
  resetQueries();
  table = [];
  reads = 0;
  failing = false;
  position = 1;
});

describe('a window that holds no row sends what the read selects', () => {
  test('the first insert after an empty snapshot, and on that change', async () => {
    const registry = registryFor();
    const { ws, frame } = await seated(registry, 'alice');
    expect(shown([frame]).ids).toEqual([]);
    await registry.deliver(changed('insert', null, post('p1')));
    expect(shown(ws.frames)).toEqual({ ids: ['p1'], columns: SELECTED });
    await registry.deliver(changed('insert', null, post('p2')));
    expect(shown(ws.frames)).toEqual({ ids: ['p1', 'p2'], columns: SELECTED });
    expect(ws.frames.map((frame) => frame.type)).toEqual(['patch', 'patch']);
  });

  test('an update that brings the first row in', async () => {
    table = [post('p1', 'alice', false)];
    const registry = registryFor();
    const { ws } = await seated(registry, 'alice');
    await registry.deliver(changed('update', post('p1', 'alice', false), post('p1')));
    expect(shown(ws.frames)).toEqual({ ids: ['p1'], columns: SELECTED });
  });

  test('a window emptied by deletes', async () => {
    table = [post('p1')];
    const registry = registryFor();
    const { ws } = await seated(registry, 'alice');
    await registry.deliver(changed('delete', post('p1'), null));
    await registry.deliver(changed('insert', null, post('p2')));
    expect(shown(ws.frames)).toEqual({ ids: ['p2'], columns: SELECTED });
    // The subscribe's and the insert's: a delete is answered by its id.
    expect(reads).toBe(2);
  });

  test('an update of a row it holds, in columns the read selects and in one it does not', async () => {
    table = [post('p1')];
    const registry = registryFor();
    const { ws } = await seated(registry, 'alice');
    const written = { ...post('p1', 'bob'), body: 'written anew' };
    await registry.deliver(changed('update', post('p1'), written));
    expect(shown(ws.frames)).toEqual({ ids: ['p1'], columns: ['id', 'ownerId'] });
    // The body alone: there is nothing to say of the row.
    await registry.deliver(changed('update', written, { ...written, body: 'and again' }));
    expect(JSON.stringify(ws.frames)).not.toContain('again');
    expect(shown(ws.frames).columns).not.toContain('body');
  });

  test('a truncate over a window that never held a row, then an insert', async () => {
    const registry = registryFor();
    const { ws } = await seated(registry, 'alice');
    await registry.deliver(changed('truncate', null, null));
    await registry.deliver(changed('insert', null, post('p1')));
    expect(shown(ws.frames)).toEqual({ ids: ['p1'], columns: SELECTED });
  });

  test('a truncate over a window that held one', async () => {
    table = [post('p1')];
    const registry = registryFor();
    const { ws } = await seated(registry, 'alice');
    await registry.deliver(changed('truncate', null, null));
    await registry.deliver(changed('insert', null, post('p2')));
    expect(shown(ws.frames)).toEqual({ ids: ['p2'], columns: SELECTED });
  });

  test('a row that enters the scope of a subscriber who held none', async () => {
    table = [post('p1', 'bob')];
    const registry = registryFor(mine);
    const { ws, frame } = await seated(registry, 'alice');
    expect(shown([frame]).ids).toEqual([]);
    await registry.deliver(changed('update', post('p1', 'bob'), post('p1', 'alice')));
    expect(shown(ws.frames)).toEqual({ ids: ['p1'], columns: SELECTED });
  });

  test('a cursor from the empty window, resumed after the first insert', async () => {
    const registry = registryFor();
    // Holds the window open, so what the ring kept is what a resume may replay.
    await seated(registry, 'bob');
    const alice = await seated(registry, 'alice', { sid: 'sid-1' });
    if (alice.frame.type !== 'snapshot') expect.unreachable('expected a snapshot');
    registry.unsubscribeSocket(alice.socket.id);
    await registry.deliver(changed('insert', null, post('p1')));
    const back = await seated(registry, 'alice', {
      sid: 'sid-1',
      cursor: alice.subscription.cursor,
    });
    expect(shown([back.frame])).toEqual({ ids: ['p1'], columns: SELECTED });
  });

  test('a window whose compiled source was evicted while it was empty', async () => {
    const registry = registryFor(everyone, 1);
    const { ws } = await seated(registry, 'alice');
    await seated(registry, 'bob', { room: 'r2' });
    await registry.deliver(changed('insert', null, post('p1')));
    await registry.deliver(changed('delete', post('p1'), null));
    await registry.deliver(changed('insert', null, post('p2')));
    expect(shown(ws.frames)).toEqual({ ids: ['p1', 'p2'], columns: SELECTED });
  });

  test('the write behind the first row is named, so the page that made it settles', async () => {
    const registry = registryFor();
    const { ws } = await seated(registry, 'alice');
    const write = 'a'.repeat(WRITE_DIGEST_LENGTH);
    await registry.deliver(changed('insert', null, post('p1'), write));
    expect(ws.frames.flatMap((frame) => ('writes' in frame ? (frame.writes ?? []) : []))).toEqual([
      write,
    ]);
  });

  test('and not to someone the read shows another row only', async () => {
    const registry = registryFor(mine);
    const { ws } = await seated(registry, 'alice');
    // Hers is in the table already when the change that is read for says somebody else's is.
    table = [post('p0')];
    await registry.deliver(
      changed('insert', null, post('p1', 'bob'), 'b'.repeat(WRITE_DIGEST_LENGTH)),
    );
    expect(shown(ws.frames).ids).toEqual(['p0']);
    expect(ws.frames.filter((frame) => 'writes' in frame)).toEqual([]);
  });

  test('a read that fails there sends nothing, and the sweep repairs it', async () => {
    const registry = registryFor();
    const { ws } = await seated(registry, 'alice');
    failing = true;
    await expect(registry.deliver(changed('insert', null, post('p1')))).rejects.toBeUltimateError(
      'X_DB_UNAVAILABLE',
    );
    expect(ws.frames).toEqual([]);
    failing = false;
    await registry.repairMarked();
    expect(shown(ws.frames)).toEqual({ ids: ['p1'], columns: SELECTED });
  });
});

test('a matcher sends a row out of a change only when its caller vouches for the columns', async () => {
  const live = await declared(everyone).live(INPUT, {
    ctx: ctxOf({ role: 'sync', buildId: 'build-1' }),
    enforce: false,
  });
  const change = changed('insert', null, post('p1'));
  expect(matcherFor(live).match(change, [])).toMatchObject({ patches: [], refill: true });
  // Nor out of the rows a window holds: they say what columns there are, not what is in them.
  expect(matcherFor(live).match(change, [post('p0')])).toMatchObject({ patches: [], refill: true });
  expect(matcherFor(live, () => new Set(SELECTED)).match(change, [])).toMatchObject({
    patches: [{ op: 'insert', id: 'p1', row: { id: 'p1', ownerId: 'alice', open: true } }],
    refill: false,
  });
});
