import { describe, expect, test } from 'bun:test';
import { userActor } from '@ultimat3/core';
import { applyPatches } from './apply-patches';
import { formatLsn } from './changefeed';
import type { LiveRow, RowPatch } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { netPatches } from './net-patches';
import { SubscriberGate } from './subscriber-gate';
import { diffWindows } from './window-diff';

const row = (id: string, likes = 0): LiveRow => ({ id, likes });

/** `mulberry32`: the same windows on every run, and a seed to name the one that failed. */
const random = (seed: number) => {
  let state = seed;
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};
const windowOf = (next: () => number): LiveRow[] =>
  [...'abcdefghij']
    .filter(() => next() < 0.6)
    .map((id) => ({ id, likes: Math.floor(next() * 3), at: next(), nick: next() < 0.5 }))
    .sort((left, right) => left.at - right.at)
    .map(({ id, likes, nick }) => ({ ...row(id, likes), ...(nick ? { nick: `n-${id}` } : {}) }));

/** The windows one after another, and the patches retained between them. */
const history = (next: () => number, length: number) => {
  const windows = [windowOf(next)];
  const patches: RowPatch[] = [];
  for (let at = 1; at <= length; at += 1) {
    const [before, after] = [windows.at(-1) ?? [], windowOf(next)];
    patches.push(...diffWindows(before, after, { lsn: formatLsn(at), rowKey: null }));
    windows.push(after);
  }
  return { first: windows[0] ?? [], last: windows.at(-1) ?? [], patches };
};

describe('what several changes come to', () => {
  test('is the last window, folded onto the first', () => {
    for (let seed = 0; seed < 500; seed += 1) {
      const { first, last, patches } = history(random(seed), 1 + (seed % 7));
      expect(applyPatches(first, netPatches(patches, last, null)), `seed ${String(seed)}`).toEqual(
        last,
      );
    }
  });

  test('is so for a page that may see some of the rows, in their order', async () => {
    for (let seed = 0; seed < 300; seed += 1) {
      const next = random(seed);
      const { first, last, patches } = history(next, 1 + (seed % 7));
      const seen = new Set([...'abcdefghij'].filter(() => next() < 0.5));
      const definition = { visible: ({ row: { id } }) => seen.has(id) } as LiveQueryDefinition;
      const target = { qid: 'q', input: {}, definition, rows: last };
      const who = { sid: 's', actor: userActor({ id: 'me' }) };
      const mine = (rows: readonly LiveRow[]) => rows.filter(({ id }) => seen.has(id));
      const held = mine(first);
      const allowed = await new SubscriberGate({}).filterPatches(
        target,
        who,
        netPatches(patches, last, null),
        new Set(held.map(({ id }) => id)),
      );
      expect(applyPatches(held, allowed), `seed ${String(seed)}`).toEqual(mine(last));
    }
  });

  test('is placed among the rows a page holds, whatever came ahead of them untold', async () => {
    const [a, x, b] = [row('a'), row('x'), row('b')];
    const patches = diffWindows([a, b], [a, x, b], { lsn: formatLsn(1), rowKey: null });
    const rows = [row('y'), a, x, b];
    const definition = { visible: () => true } as unknown as LiveQueryDefinition;
    const allowed = await new SubscriberGate({}).filterPatches(
      { qid: 'q', input: {}, definition, rows },
      { sid: 's', actor: null },
      netPatches(patches, rows, null),
      new Set(['a', 'b']),
    );
    expect(applyPatches([a, b], allowed)).toEqual([a, x, b]);
  });

  test('takes a column off that the row has no more, though what is retained still names it', () => {
    const lsn = formatLsn(1);
    const retained: RowPatch[] = [
      { op: 'update', id: 'p1', row: { id: 'p1', title: 'a' }, lsn, index: 1, write: 'w1' },
    ];
    const rows: LiveRow[] = [row('p0'), { id: 'p1', likes: 2 }];
    const held: LiveRow[] = [row('p0'), { id: 'p1', likes: 1, title: 'was' }];
    const net = netPatches(retained, rows, null);
    expect(applyPatches(held, net)).toEqual(rows);
    expect(net.map((patch) => [patch.op, patch.write])).toEqual([
      ['delete', undefined],
      ['insert', 'w1'],
    ]);
  });

  test('says the id a record has now, where what is retained knows another', () => {
    const rowKey = (one: LiveRow): string => `k:${String(one['slot'])}`;
    const [was, is] = [
      { id: 'old', slot: 1, likes: 0 },
      { id: 'new', slot: 1, likes: 2 },
    ];
    const about = { lsn: formatLsn(1), index: 0, key: 'k:1' } as const;
    const update: RowPatch = { op: 'update', id: 'old', row: { id: 'old', likes: 1 }, ...about };
    const whole: RowPatch = { op: 'insert', id: 'old', row: { ...was, likes: 1 }, ...about };
    for (const retained of [{ ...update, write: 'w1' }, whole]) {
      const net = netPatches([retained], [is], rowKey);
      expect(applyPatches([was], net, rowKey)).toEqual([is]);
      expect(net.map(({ id, key, write }) => ({ id, key, write }))).toEqual([
        { id: 'new', key: 'k:1', write: retained.write },
      ]);
    }
    // Under a key that was its id, too: it is not any more.
    const byName = (one: LiveRow): string => (one['slot'] === 1 ? 'old' : one.id);
    const net = netPatches(
      [{ op: 'update', id: 'old', row: { id: 'old' }, lsn: '1' }],
      [is],
      byName,
    );
    expect(net).toEqual([expect.objectContaining({ id: 'new', key: 'old' })]);
  });

  test('goes by the record key, where a row of the same id is another record by now', () => {
    const rowKey = (one: LiveRow): string => `${String(one['org'])}:${one.id}`;
    const windows = [
      [
        { id: 'p1', org: 'o1' },
        { id: 'p2', org: 'o1' },
      ],
      [{ id: 'p2', org: 'o1' }],
      [
        { id: 'p2', org: 'o1' },
        { id: 'p1', org: 'o2' },
      ],
    ];
    const patches = [1, 2].flatMap((at) =>
      diffWindows(windows[at - 1] ?? [], windows[at] ?? [], { lsn: formatLsn(at), rowKey }),
    );
    expect(netPatches(patches, windows[2] ?? [], rowKey)).toEqual([
      { op: 'delete', id: 'p1', row: null, lsn: formatLsn(1), key: 'o1:p1' },
      {
        op: 'insert',
        id: 'p1',
        row: { id: 'p1', org: 'o2' },
        lsn: formatLsn(2),
        index: 1,
        key: 'o2:p1',
      },
    ]);
  });

  test('is judged and told by the row as it ended, where what is retained does not reach that far', async () => {
    const lsn = formatLsn(1);
    const retained: RowPatch[] = [
      { op: 'update', id: 'p1', row: { id: 'p1', owner: 'ann', title: 'a' }, lsn, index: 0 },
    ];
    // Handed on by a read whose own patch is not kept yet.
    const rows = [{ id: 'p1', owner: 'bob', title: 'b', body: 'c' }];
    const net = netPatches(retained, rows, null);
    expect(net.map((patch) => patch.row)).toEqual([{ id: 'p1', owner: 'bob', title: 'b' }]);
    const definition = {
      visible: ({ row: { owner }, actor }) => owner === actor?.id,
    } as LiveQueryDefinition;
    const sent = (id: string, held: readonly string[]) =>
      new SubscriberGate({}).filterPatches(
        { qid: 'q', input: {}, definition, rows },
        { sid: 's', actor: userActor({ id }) },
        net,
        new Set(held),
      );
    expect(await sent('ann', [])).toEqual([]);
    expect(await sent('ann', ['p1'])).toEqual([{ op: 'delete', id: 'p1', row: null, lsn }]);
    expect((await sent('bob', [])).map((patch) => patch.row)).toEqual(rows);
  });

  test('tells of a column named __proto__ as of any other', () => {
    const at = (value: number): LiveRow =>
      JSON.parse(`{"id":"a","likes":1,"__proto__":{"k":${String(value)}}}`) as LiveRow;
    const retained = diffWindows([at(1)], [at(2)], { lsn: formatLsn(1), rowKey: null });
    const net = netPatches(retained, [at(2)], null);
    expect(JSON.stringify(net[0]?.row)).toBe('{"id":"a","__proto__":{"k":2}}');
    expect(JSON.stringify(applyPatches([at(1)], net))).toBe(JSON.stringify([at(2)]));
  });

  test('replaces a row that has a column no more, whatever that is named', () => {
    const first = { id: 'a', likes: 0 };
    const [was, last] = [{ ...first, constructor: 'McLaren' } as never, { id: 'a', likes: 1 }];
    // The read that took the column away is not kept yet: what is retained says only that it came.
    const retained = diffWindows([first], [was], { lsn: formatLsn(1), rowKey: null });
    const net = netPatches(retained, [last], null);
    expect(net.map((patch) => patch.op)).toEqual(['delete', 'insert']);
    expect(applyPatches([was], net)).toEqual([last]);
  });

  test('says each row once, and names every write behind one that is there', () => {
    const at = (op: RowPatch['op'], id: string, lsn: number, more: Partial<RowPatch> = {}) => ({
      op,
      id,
      row: op === 'delete' ? null : { id, ...more.row },
      lsn: formatLsn(lsn),
      ...(op === 'delete' ? {} : { index: 0 }),
      ...(more.write === undefined ? {} : { write: more.write }),
    });
    const patches: RowPatch[] = [
      at('update', 'a', 2, { row: { likes: 1 }, write: 'w1' }),
      at('update', 'a', 3, { row: { title: 'x' }, write: 'w2' }),
      at('insert', 'b', 4, { write: 'w3' }),
      at('delete', 'b', 5, { write: 'w4' }),
    ];
    const last = [{ id: 'z' }, { id: 'a', likes: 1, title: 'x', body: 'as it was' }];
    expect(netPatches(patches, last, null)).toEqual([
      { op: 'delete', id: 'b', row: null, lsn: formatLsn(5), write: 'w4' },
      {
        op: 'update',
        id: 'a',
        row: { id: 'a', likes: 1, title: 'x' },
        lsn: formatLsn(3),
        index: 1,
        write: 'w1',
      },
      { op: 'update', id: 'a', row: { id: 'a' }, lsn: formatLsn(3), index: 1, write: 'w2' },
    ]);
  });
});
