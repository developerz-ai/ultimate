// What the reads behind live changes may cost a node: so many at once, one a change and window, and
// a window that moved whole is sent whole.

import { beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, userActor, WRITE_DIGEST_LENGTH } from '@ultimat3/core';
import { from, type QueryPolicy, query, resetQueries, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import { CURSOR_ID_LIMIT, type LiveCursor } from './cursor';
import type { LiveRow } from './json';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry } from './live-query';
import { QUERY_READ_WIDTH } from './read-places';
import { SyncSocket, type WsLike } from './socket';
import { decode, type Frame } from './sync-protocol';
import { FRAME_LIMITS } from './wire-version';

let table: LiveRow[] = [];
let position = 1;
let reads = 0;
let running = 0;
let most = 0;

/** Everyone, but for a row that says whose it is. */
const everyone: QueryPolicy = {
  kind: 'allow',
  label: 'event:read',
  permissions: [],
  children: [],
  run: ({ actor, row }) => {
    const owner: unknown = row === null || row === undefined ? null : Reflect.get(row, 'owner');
    if (owner === null || owner === undefined || owner === actor?.id) return { allowed: true };
    return { allowed: false, code: 'X_FORBIDDEN', reason: 'not theirs' };
  },
};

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

/** `positioned` false is a node whose reads claim no place in the change stream. */
function node(positioned = true, by = 'id'): LiveQueryRegistry {
  resetQueries();
  const target = registerQuery(
    'events',
    query({
      input: t.object({ room: t.string }),
      policy: everyone,
      live: true,
      sql: () =>
        from('run_events', async () => {
          reads += 1;
          running += 1;
          most = Math.max(most, running);
          // Past every read that starts in this turn, so those running together are counted together.
          await new Promise((resolve) => setImmediate(resolve));
          running -= 1;
          return [...table];
        })
          .orderBy(by)
          .limit(20_000),
    }),
  );
  const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
  return registry.register(
    liveQueryDefinition(target, {
      ctx: ctxOf({ role: 'sync', buildId: 'b' }),
      ...(positioned ? { lsn: () => registry.lastLsn } : {}),
    }),
  );
}

let sockets = 0;
async function open(registry: LiveQueryRegistry, room = 'r', cursor?: LiveCursor) {
  sockets += 1;
  const ws = new FakeWs();
  const socket = new SyncSocket({
    ws,
    id: `s-${String(sockets)}`,
    clientBuildId: 'b',
    serverBuildId: 'b',
    actor: userActor({ id: 'alice' }),
  });
  const { frame, subscription } = await registry.subscribe({
    socket,
    name: 'events',
    input: { room },
    ...(cursor === undefined ? {} : { cursor }),
  });
  return { ws, socket, frame, subscription };
}

const inserted = (id: string): ChangeEvent => {
  position += 1;
  const after = { id };
  table.push(after);
  return {
    table: 'run_events',
    op: 'insert',
    before: null,
    after,
    lsn: formatLsn(position),
    txid: String(position),
    orgId: null,
    at: 1_000,
    write: null,
  };
};
const typesOf = (ws: FakeWs) => ws.frames.map((frame) => frame.type);

beforeEach(() => {
  resetQueries();
  table = [];
  position = 1;
  reads = 0;
  running = 0;
  most = 0;
});

describe('the reads behind a live change', () => {
  test('two in a row, both ahead of the feed: a write of before either is still named', async () => {
    const registry = node();
    const { ws } = await open(registry);
    const wrote = (id: string, write: string): ChangeEvent => ({ ...inserted(id), write });
    const early = 'a'.repeat(WRITE_DIGEST_LENGTH);
    const late = 'b'.repeat(WRITE_DIGEST_LENGTH);
    await registry.deliver(inserted('x'));
    ws.frames.length = 0;
    const begun = async (count: number): Promise<void> => {
      while (reads < count) await new Promise((resolve) => setImmediate(resolve));
      registry.invalidate();
    };
    // Three stand in the lane before the changes that the second and the third return.
    registry.invalidate();
    const repairs = [1, 2, 3].map(() => registry.repairMarked());
    reads = 0;
    await begun(1);
    const told = [registry.deliver(wrote('y', early))];
    await begun(2);
    told.push(registry.deliver(wrote('z', late)));
    await Promise.all([...repairs, ...told]);
    expect(reads).toBe(3);
    const named = ws.frames.flatMap((frame) =>
      frame.type === 'patch' || frame.type === 'snapshot' ? (frame.writes ?? []) : [],
    );
    expect(named).toEqual([early, late]);
    expect(registry.staleChanges).toBe(0);
  });

  test('are so many at once a query, however many of its windows it moved', async () => {
    const registry = node();
    const rooms = Array.from({ length: QUERY_READ_WIDTH * 3 }, (_, at) => `r${String(at)}`);
    const pages = [];
    for (const room of rooms) pages.push(await open(registry, room));
    reads = 0;
    most = 0;
    await registry.deliver(inserted('a'));
    expect(reads).toBe(rooms.length);
    expect(most).toBe(QUERY_READ_WIDTH);
    for (const { ws } of pages) expect(typesOf(ws)).toEqual(['patch']);
  });

  test.each([[true], [false]])(
    'are one for a window that has to be replaced, and it is sent whole (positioned %p)',
    async (positioned) => {
      const registry = node(positioned);
      const { ws, socket } = await open(registry);
      registry.invalidate();
      reads = 0;
      await registry.deliver(inserted('a'));
      expect(reads).toBe(1);
      expect(ws.frames).toEqual([
        expect.objectContaining({ type: 'snapshot', rows: [{ id: 'a' }] }),
      ]);
      expect(socket.desynced.size).toBe(0);
    },
  );

  test.each([[true], [false]])(
    'leave no hole a page away meanwhile could resume over (positioned %p)',
    async (positioned) => {
      const registry = node(positioned);
      // The first change gives the window a position a cursor can name.
      const kept = await open(registry);
      await registry.deliver(inserted('a'));
      const away = await open(registry);
      registry.unsubscribeSocket(away.socket.id);
      registry.invalidate();
      await registry.deliver(inserted('b'));
      const back = await open(registry, 'r', away.subscription.cursor);
      expect(back.frame).toMatchObject({ type: 'snapshot', rows: [{ id: 'a' }, { id: 'b' }] });
      expect(kept.ws.frames.at(-1)?.type).toBe('snapshot');
    },
  );

  test('nor one that comes over from a node which heard what this one missed', async () => {
    const [here, there] = [node(false), node(false)];
    await open(here);
    await open(there);
    const missed = inserted('a');
    await there.deliver(missed);
    const away = await open(there);
    here.invalidate();
    await here.deliver(inserted('b'));
    const back = await open(here, 'r', away.subscription.cursor);
    expect(back.frame).toMatchObject({ type: 'snapshot', rows: [{ id: 'a' }, { id: 'b' }] });
  });

  test.each([[true], [false]])(
    'are not made for a change that was read for already (positioned %p)',
    async (positioned) => {
      const registry = node(positioned);
      const { ws } = await open(registry);
      const change = inserted('a');
      await registry.deliver(change);
      reads = 0;
      await registry.deliver(change);
      expect(reads).toBe(0);
      expect(typesOf(ws)).toEqual(['patch']);
      expect(registry.staleChanges).toBe(1);
    },
  );
});

test('a row that passes a page’s own in the window is no news to a page that may not see it', async () => {
  const registry = node(true, 'rank');
  const own = { id: 'm', rank: 2 };
  const [above, below] = [1, 3].map((rank) => ({ id: 'h', rank, owner: 'bob' }));
  if (above === undefined || below === undefined) return expect.unreachable('two places');
  const reads = async (rows: LiveRow[], about: LiveRow, write: string | null): Promise<void> => {
    const change: ChangeEvent = { ...inserted('n'), op: 'update', before: about, after: about };
    table = rows;
    await registry.deliver({ ...change, write });
  };
  table = [above, own];
  const { ws } = await open(registry);
  ws.frames.length = 0;
  await reads([own, below], below, null);
  await reads([above, own], above, null);
  expect(ws.frames).toEqual([]);
  // The page's own write is answered by its name, wherever the row stands.
  const write = 'a'.repeat(WRITE_DIGEST_LENGTH);
  await reads([own, below], own, write);
  const said = ws.frames.flatMap((frame) => (frame.type === 'patch' ? (frame.writes ?? []) : []));
  expect(said).toEqual([write]);
});

test('a page that holds more rows than its cursor names is told of each move', async () => {
  const registry = node(true, 'rank');
  const all = Array.from({ length: CURSOR_ID_LIMIT + 2 }, (_, rank) => ({ id: `r${rank}`, rank }));
  table = [...all];
  const { ws } = await open(registry);
  ws.frames.length = 0;
  // Two that it does not name rise past the last one that it does.
  const change = inserted('n');
  const last = CURSOR_ID_LIMIT - 1;
  table = all.map((row) => (row.rank > last ? { ...row, rank: row.rank / 1_000 + last - 1 } : row));
  const after = table.at(-1) ?? { id: 'none' };
  await registry.deliver({ ...change, op: 'update', before: after, after });
  const patches = ws.frames.flatMap((frame) => (frame.type === 'patch' ? frame.patches : []));
  const told = patches.filter(({ id }) => id === `r${last}`).map(({ op }) => op);
  expect(told).toEqual(['delete', 'insert']);
});

test('more patches than one frame holds are the window itself', async () => {
  const registry = node();
  const { ws, socket } = await open(registry);
  const late = Array.from({ length: FRAME_LIMITS.patches }, (_, at) => ({ id: `n${String(at)}` }));
  table.push(...late);
  await registry.deliver(inserted('z'));
  expect(typesOf(ws)).toEqual(['snapshot']);
  const [frame] = ws.frames;
  expect(frame?.type === 'snapshot' && frame.rows.length).toBe(FRAME_LIMITS.patches + 1);
  expect(socket.desynced.size).toBe(0);
  await registry.deliver(inserted('zz'));
  expect(ws.frames.at(-1)).toMatchObject({ type: 'patch', patches: [{ op: 'insert', id: 'zz' }] });
});
