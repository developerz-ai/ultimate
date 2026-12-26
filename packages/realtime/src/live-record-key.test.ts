// Two rows of one `id` that are two records, as under a key of two columns. Whatever a page is judged,
// sent and told is about the record: the `id` alone names either of them.

import { beforeEach, describe, expect, test } from 'bun:test';
import { type Actor, ctxOf, systemClock, userActor, WRITE_DIGEST_LENGTH } from '@ultimat3/core';
import { from, type QueryPolicy, query, resetQueries, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { applyPatches } from './apply-patches';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import { advance, type LiveCursor } from './cursor';
import type { LiveRow, RowPatch } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { liveQueryDefinition } from './live-definition';
import { fanoutChange } from './live-fanout';
import { LiveQueryRegistry } from './live-query';
import { queryEntry } from './query-window';
import { SyncSocket, type WsLike } from './socket';
import { SubscriberGate } from './subscriber-gate';
import { decode, type Frame } from './sync-protocol';
import { diffWindows } from './window-diff';

const rowKey = (row: LiveRow): string => `${String(row['list'])}:${row.id}`;
const item = (list: string, id: string, owner: string, more: object = {}): LiveRow => ({
  id,
  list,
  owner,
  ...more,
});

describe('one gate, over a window with two records of one id', () => {
  const [mine, theirs] = [item('l1', 'p1', 'ann'), item('l2', 'p1', 'bob')];
  const ann = { sid: 's', actor: userActor({ id: 'ann' }) };
  const definition = {
    visible: ({ row, actor }) => row['owner'] === actor?.id,
  } as LiveQueryDefinition;
  const sent = (before: readonly LiveRow[], after: readonly LiveRow[], held: readonly string[]) =>
    new SubscriberGate({}).filterPatches(
      { qid: 'q', input: {}, definition, rows: after, rowKey },
      ann,
      diffWindows(before, after, { lsn: '1', rowKey }),
      new Set(held),
    );

  test('the end of the one a page never saw is not told', async () => {
    expect(await sent([mine, theirs], [mine], ['l1:p1'])).toEqual([]);
  });

  test('the rule is asked about the one that changed, whichever stands last', async () => {
    const said = { ...theirs, note: 'secret' };
    for (const order of [
      [mine, said],
      [said, mine],
    ]) {
      const before = order.map(({ note: _note, ...row }) => row as LiveRow);
      expect(await sent(before, order, ['l1:p1'])).toEqual([]);
    }
    const changed = await sent([mine, theirs], [{ ...mine, note: 'own' }, theirs], ['l1:p1']);
    expect(changed.map((patch) => [patch.op, patch.key, patch.row])).toEqual([
      ['update', 'l1:p1', { id: 'p1', note: 'own' }],
    ]);
  });

  test('the one taken back is named, so the page finds it', async () => {
    const [patch] = await sent([mine, theirs], [{ ...mine, owner: 'bob' }, theirs], ['l1:p1']);
    expect(patch).toMatchObject({ op: 'delete', id: 'p1', key: 'l1:p1' });
    expect(applyPatches([mine], patch === undefined ? [] : [patch], rowKey)).toEqual([]);
  });
});

test('a row that a change pushes out of a full window is told of under its own key', async () => {
  const [first, second, comes] = [
    item('l1', 'p1', 'ann'),
    item('l1', 'p2', 'ann'),
    item('l2', 'p1', 'ann'),
  ] as const;
  const patches: readonly RowPatch[] = [
    { op: 'delete', id: 'p2', row: null, lsn: '1' },
    { op: 'insert', id: 'p1', row: comes, lsn: '1', index: 0 },
  ];
  // A matcher that places rows itself, over a window nothing reads again.
  const matcher = { entities: ['items'], match: () => ({ patches, refill: false }) };
  const definition: LiveQueryDefinition = {
    name: 'items',
    entities: ['items'],
    snapshot: async () => expect.unreachable('it is not read'),
    visible: () => true,
    matcher: () => matcher,
    rowKey: () => rowKey,
  };
  const entry = queryEntry('items:1', definition, {}, matcher);
  Object.assign(entry, { rows: [first, second], generation: 1, applied: 1 });
  const source = new RingChangeBuffer();
  source.floorAt('items:1', '0');
  const told = { table: 'items', op: 'insert', before: null, after: comes, lsn: '1' } as const;
  const change: ChangeEvent = { ...told, txid: '1', orgId: null, at: 0, write: null };
  await fanoutChange({ gate: new SubscriberGate({}), source, clock: systemClock }, entry, change);
  expect(source.since('items:1', '0')?.map(({ op, key }) => [op, key])).toEqual([
    ['delete', 'l1:p2'],
    ['insert', 'l2:p1'],
  ]);
  expect(entry.rows).toEqual([comes, first]);
});

/** `mulberry32`: the same windows on every run, and a seed to name the one that failed. */
const random = (seed: number) => {
  let state = seed;
  return (below: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
};

const own: QueryPolicy = {
  kind: 'allow',
  label: 'item:read',
  permissions: [],
  children: [],
  run: ({ actor, row }) =>
    row === null || Reflect.get(row as object, 'owner') === actor?.id
      ? { allowed: true }
      : { allowed: false, code: 'X_FORBIDDEN', reason: 'not theirs' },
};

beforeEach(() => resetQueries());

/** One node over a table of its own. */
function node() {
  resetQueries();
  let table: readonly LiveRow[] = [];
  let position = 1;
  const target = query({
    input: t.object({}),
    policy: own,
    live: true,
    sql: () =>
      from('items', async () => [...table])
        .orderBy('rank')
        .limit(50),
  });
  const registry: LiveQueryRegistry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
  const definition = liveQueryDefinition(registerQuery('items', target), {
    ctx: ctxOf({ role: 'sync', buildId: 'b' }),
    lsn: () => registry.lastLsn,
  });
  registry.register({
    ...definition,
    prepare: async (input) => {
      const prepared = await definition.prepare?.(input);
      return prepared === undefined ? expect.unreachable('no window') : { ...prepared, rowKey };
    },
  });
  let sockets = 0;
  const page = async (
    actor: Actor,
    held: { readonly rows: readonly LiveRow[]; readonly cursor?: LiveCursor } = { rows: [] },
  ) => {
    let { rows, cursor } = held;
    const told: string[] = [];
    const kinds: string[] = [];
    const writes: string[] = [];
    sockets += 1;
    const hear = (frame: Frame): void => {
      kinds.push(frame.type);
      if (frame.type === 'patch') writes.push(...(frame.writes ?? []));
      if (frame.type === 'snapshot') {
        rows = frame.rows;
        cursor = frame.cursor;
        told.push(...frame.rows.map(rowKey));
      }
      if (frame.type !== 'patch' || cursor === undefined) return;
      const patches: readonly RowPatch[] = frame.patches;
      rows = applyPatches(rows, patches, rowKey);
      // As a browser advances it, and signed as the node says.
      const next = advance(cursor, patches, frame.lsn, cursor.at);
      cursor = frame.sig === undefined ? next : { ...next, sig: frame.sig };
      told.push(...patches.map((patch) => patch.key ?? patch.id));
    };
    const ws: WsLike = {
      send: (data) => {
        hear(decode(data));
        return data.length;
      },
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => 0,
    };
    const id = `s-${String(sockets)}`;
    const socket = new SyncSocket({ ws, id, clientBuildId: 'b', serverBuildId: 'b', actor });
    const back = cursor === undefined ? {} : { cursor };
    const answer = (frame: Frame) => socket.send(frame);
    await registry.subscribe({ socket, name: 'items', input: {}, sid: 'one', answer, ...back });
    return {
      told,
      kinds,
      writes,
      rows: () => rows,
      leave: () => {
        registry.unsubscribeSocket(id);
        return cursor === undefined ? { rows } : { rows, cursor };
      },
    };
  };
  return {
    page,
    registry,
    become: async (
      next: readonly LiveRow[],
      about: { readonly after?: LiveRow; readonly write?: string } = {},
    ): Promise<void> => {
      position += 1;
      const after = about.after ?? next[0] ?? null;
      const [before = null] = table;
      table = next;
      if (after === null && before === null) return;
      const at = systemClock.now().getTime();
      const { write = null } = about;
      const facts = { txid: String(position), orgId: null, at, write, table: 'items' };
      const change: ChangeEvent =
        after === null
          ? { ...facts, op: 'delete', before, after, lsn: formatLsn(position) }
          : { ...facts, op: 'insert', before: null, after, lsn: formatLsn(position) };
      await registry.deliver(change);
    },
  };
}

test('a write that shows nothing new is named by the record it wrote, whichever stands first', async () => {
  const at = node();
  const first = item('l1', 'p1', 'ann', { rank: 0 });
  const second = item('l2', 'p1', 'ann', { rank: 1 });
  await at.become([first, second]);
  const page = await at.page(userActor({ id: 'ann' }));
  const digests = ['a', 'b'].map((digit) => digit.repeat(WRITE_DIGEST_LENGTH));
  for (const [index, after] of [first, second].entries()) {
    await at.become([first, second], { after, write: digests[index] ?? '' });
  }
  expect(page.writes).toEqual(digests);
  expect(page.told.slice(2)).toEqual(['l1:p1', 'l2:p1']);
});

test('whatever happens to the rows, a page shows its own and hears of no other', async () => {
  let replayed = 0;
  for (let seed = 0; seed < 400; seed += 1) {
    const next = random(seed);
    const windowOf = (): readonly LiveRow[] => {
      const all = ['l1', 'l2', 'l3'].flatMap((list) =>
        ['p1', 'p2'].map((id) => item(list, id, next(2) > 0 ? 'ann' : 'bob')),
      );
      return all
        .filter(() => next(4) > 0)
        .map((row) => ({ row, at: next(1_000) }))
        .sort((a, b) => a.at - b.at)
        .map(({ row }, rank) => ({ ...row, rank, likes: next(3) }));
    };
    const at = node();
    const ann = userActor({ id: 'ann' });
    const ever = new Set<string>();
    const become = async (): Promise<readonly LiveRow[]> => {
      const rows = windowOf();
      for (const row of rows) if (row['owner'] === 'ann') ever.add(rowKey(row));
      await at.become(rows);
      return rows.filter((row) => row['owner'] === 'ann');
    };
    await become();
    const stays = await at.page(ann);
    await become();
    const held = (await at.page(ann)).leave();
    await become();
    const back = await at.page(ann, held);
    const last = await become();
    const said = `seed ${String(seed)}`;
    for (const page of [stays, back]) {
      expect(page.rows(), said).toEqual(last);
      for (const key of page.told) expect(ever, said).toContain(key);
    }
    expect(at.registry.cursorsRefused, said).toBe(0);
    if (back.kinds[0] === 'patch') replayed += 1;
  }
  expect(replayed).toBeGreaterThan(300);
});
