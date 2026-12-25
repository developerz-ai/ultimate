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
    .map((id) => ({ id, likes: Math.floor(next() * 3), at: next() }))
    .sort((left, right) => left.at - right.at)
    .map(({ id, likes }) => row(id, likes));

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
      expect(applyPatches(first, netPatches(patches, last)), `seed ${String(seed)}`).toEqual(last);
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
        netPatches(patches, last),
        new Set(held.map(({ id }) => id)),
      );
      expect(applyPatches(held, allowed), `seed ${String(seed)}`).toEqual(mine(last));
    }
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
    expect(netPatches(patches, last)).toEqual([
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
