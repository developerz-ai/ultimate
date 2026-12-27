// What the reads behind live changes may cost a node: so many at once, one a change and window, and
// a window that moved whole is sent whole.

import { beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, userActor, WRITE_DIGEST_LENGTH } from '@ultimat3/core';
import { from, type QueryPolicy, query, resetQueries, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { applyPatches } from './apply-patches';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import { advance, CURSOR_ID_LIMIT, type LiveCursor } from './cursor';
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
function node(positioned = true, by = 'id', rowKey?: (row: LiveRow) => string): LiveQueryRegistry {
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
  const definition = liveQueryDefinition(target, {
    ctx: ctxOf({ role: 'sync', buildId: 'b' }),
    ...(positioned ? { lsn: () => registry.lastLsn } : {}),
  });
  if (rowKey === undefined) return registry.register(definition);
  return registry.register({
    ...definition,
    prepare: async (input) => {
      const prepared = await definition.prepare?.(input);
      return prepared === undefined ? expect.unreachable('no window') : { ...prepared, rowKey };
    },
  });
}

let sockets = 0;
async function open(registry: LiveQueryRegistry, room = 'r', cursor?: LiveCursor, sid?: string) {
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
    ...(sid === undefined ? {} : { sid }),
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

describe('a page that holds more rows than its cursor names', () => {
  const ranked = (rank: number, more: object = {}): LiveRow => ({ id: `r${rank}`, rank, ...more });
  const many = (count: number): LiveRow[] => Array.from({ length: count }, (_, at) => ranked(at));
  const byRank = (rows: readonly LiveRow[]): LiveRow[] =>
    [...rows].sort((a, b) => Number(a['rank']) - Number(b['rank']));
  /** The table becomes `rows`, told as one change to a row. */
  const become = async (
    registry: LiveQueryRegistry,
    rows: readonly LiveRow[],
    after: LiveRow = rows[0] ?? { id: 'none' },
  ): Promise<void> => {
    const change = inserted('n');
    table = [...rows];
    await registry.deliver({ ...change, op: 'update', before: after, after });
  };
  /** A page as its browser keeps it: the rows it shows, and the cursor it would come back with. */
  const browser = async (registry: LiveQueryRegistry, sid: string, held?: LiveCursor) => {
    const { ws, socket, frame } = await open(registry, 'r', held, sid);
    const page = { socket, rows: [] as readonly LiveRow[], cursor: held, kinds: [] as string[] };
    const read = (): typeof page => {
      for (const each of ws.frames.splice(0)) hear(each);
      return page;
    };
    const hear = (each: Frame): void => {
      page.kinds.push(each.type);
      if (each.type === 'snapshot') {
        page.rows = each.rows;
        page.cursor = each.cursor;
      }
      if (each.type !== 'patch' || page.cursor === undefined) return;
      page.rows = applyPatches(page.rows, each.patches);
      const next = advance(page.cursor, each.patches, each.lsn, page.cursor.at);
      page.cursor = each.sig === undefined ? next : { ...next, sig: each.sig };
    };
    const back = (rows: readonly LiveRow[]): void => {
      page.rows = rows;
      hear(frame);
    };
    if (held === undefined) hear(frame);
    return { read, back };
  };

  test('is told of each move, and where to', async () => {
    const registry = node(true, 'rank');
    table = many(CURSOR_ID_LIMIT + 2);
    const page = await browser(registry, 'one');
    // Two that it does not name rise past the last one that it does.
    const last = CURSOR_ID_LIMIT - 1;
    await become(
      registry,
      table.map((row) => {
        const rank = Number(row['rank']);
        return rank > last ? { ...row, rank: rank / 1_000 + last - 1 } : row;
      }),
    );
    expect(page.read().rows).toEqual(byRank(table));
  });

  test('is told of the end of one that it does not name, by a patch, and of nobody else’s', async () => {
    const registry = node(true, 'rank');
    const hidden = ranked(CURSOR_ID_LIMIT + 0.5, { owner: 'bob' });
    table = byRank([...many(CURSOR_ID_LIMIT + 2), hidden]);
    const shown = (): LiveRow[] => table.filter((row) => row['owner'] === undefined);
    const page = await browser(registry, 'one');
    await become(registry, table.slice(0, -1));
    expect(page.read().rows).toEqual(shown());
    expect(page.read().kinds).toEqual(['snapshot', 'patch']);
    await become(
      registry,
      table.filter((row) => row !== hidden),
      hidden,
    );
    expect(page.read().kinds).toEqual(['snapshot', 'patch']);
  });

  test('comes back to the window whole, also where one patch would do', async () => {
    const registry = node(true, 'rank');
    table = many(CURSOR_ID_LIMIT);
    await open(registry);
    const [top = ranked(0), ...rest] = table;
    await become(registry, [{ ...top, likes: 1 }, ...rest]);
    const away = await open(registry);
    registry.unsubscribeSocket(away.socket.id);
    await become(registry, [{ ...top, likes: 2 }, ...rest]);
    const back = await open(registry, 'r', away.subscription.cursor);
    expect(back.frame).toMatchObject({ type: 'snapshot', rows: table });
    expect(registry.cursorsRefused).toBe(0);
  });

  test.each([-2, 2])(
    'shows what the query answers, also after it was away (from %p)',
    async (by) => {
      const registry = node(true, 'rank');
      let state = 7;
      const next = (below: number): number => {
        state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
        return state % below;
      };
      table = many(CURSOR_ID_LIMIT + by);
      let fresh = 10_000;
      const change = (): readonly LiveRow[] => {
        const rows = [...table];
        const at = next(2) === 0 ? next(rows.length) : rows.length - 1 - next(4);
        const what = next(3);
        const [row] = what === 0 ? [] : rows.splice(at, 1);
        fresh += 1;
        // No two of one rank: the order is the query's alone.
        const rank = next(600) + fresh / 1_000_000;
        if (what === 0) rows.push({ id: `n${fresh}`, rank });
        if (what === 1 && row !== undefined) rows.push({ ...row, rank });
        return byRank(rows);
      };
      const stays = await browser(registry, 'stays');
      let away = await browser(registry, 'away');
      for (let step = 0; step < 60; step += 1) {
        const { socket, rows, cursor } = away.read();
        if (step % 3 === 0) registry.unsubscribeSocket(socket.id);
        await become(registry, change());
        if (step % 3 === 0) {
          await become(registry, change());
          away = await browser(registry, 'away', cursor);
          away.back(rows);
        }
        expect(stays.read().rows, `step ${step}`).toEqual(byRank(table));
        expect(away.read().rows, `step ${step}, away`).toEqual(byRank(table));
      }
      expect(registry.cursorsRefused).toBe(0);
      expect(stays.read().kinds.filter((kind) => kind === 'patch').length).toBeGreaterThan(30);
    },
  );
});

test('a window read again for one change names the writes of those that read held already', async () => {
  const registry = node();
  const { ws } = await open(registry);
  const [first, second] = ['a', 'b'].map((digit) => digit.repeat(WRITE_DIGEST_LENGTH));
  await registry.deliver(inserted('x'));
  ws.frames.length = 0;
  registry.invalidate();
  const [one, two] = [inserted('y'), inserted('z')];
  await Promise.all([
    registry.deliver({ ...one, write: first ?? '' }),
    registry.deliver({ ...two, write: second ?? '' }),
  ]);
  const named = ws.frames.flatMap((frame) =>
    frame.type === 'patch' || frame.type === 'snapshot' ? (frame.writes ?? []) : [],
  );
  expect(named).toEqual([first ?? '', second ?? '']);
  expect(registry.staleChanges).toBe(0);
  // So does one that was read again because all its rows were gone.
  ws.frames.length = 0;
  table = [];
  const gone: ChangeEvent = { ...inserted('n'), op: 'truncate', after: null };
  table = [];
  const next = inserted('v');
  await Promise.all([registry.deliver(gone), registry.deliver({ ...next, write: first ?? '' })]);
  const told = ws.frames.flatMap((frame) => (frame.type === 'patch' ? (frame.writes ?? []) : []));
  expect(told).toEqual([first ?? '']);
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

test('each of two records of one id is told of under its key, with what was read of it', async () => {
  const registry = node(true, 'rank', (row) => `${String(row['list'])}:${row.id}`);
  const rows = (first: number, second: number): LiveRow[] => [
    { id: 'p1', list: 'l1', rank: 0, likes: first },
    { id: 'p1', list: 'l2', rank: 1, likes: second },
  ];
  table = rows(1, 2);
  const { ws } = await open(registry);
  ws.frames.length = 0;
  const change = inserted('n');
  table = rows(3, 4);
  await registry.deliver({ ...change, after: table[0] ?? { id: 'none' } });
  const patches = ws.frames.flatMap((frame) => (frame.type === 'patch' ? frame.patches : []));
  expect(patches.map(({ op, key, row }) => [op, key, row?.['likes']])).toEqual([
    ['update', 'l1:p1', 3],
    ['update', 'l2:p1', 4],
  ]);
});
