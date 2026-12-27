import { describe, expect, test } from 'bun:test';
import { userActor } from '@ultimat3/core';
import { applyPatches } from './apply-patches';
import { formatLsn } from './changefeed';
import type { LiveRow, RowPatch } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { SubscriberGate } from './subscriber-gate';
import { diffWindows, forReader, movedAlone, type WindowDiffOptions } from './window-diff';

const lsn = formatLsn(7);
const row = (id: string, likes = 0): LiveRow => ({ id, likes });
const rows = (ids: string): LiveRow[] => [...ids].map((id) => row(id));
const diff = (
  before: readonly LiveRow[],
  after: readonly LiveRow[],
  options: Partial<WindowDiffOptions> = {},
): readonly RowPatch[] => diffWindows(before, after, { lsn, rowKey: null, ...options });
const said = (patches: readonly RowPatch[]) =>
  patches.map((patch) => [patch.op, patch.id, patch.index]);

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

describe('the patches between two reads of a window', () => {
  test('two equal reads have none', () => {
    expect(diff(rows('abc'), rows('abc'))).toEqual([]);
    expect(diff([], [])).toEqual([]);
    // Read again, a JSON or a date column is another object and the same value.
    const at = (ms: number): LiveRow => ({ id: 'a', tags: ['x'], at: new Date(ms) }) as never;
    expect(diff([at(1)], [at(1)])).toEqual([]);
    expect(diff([at(1)], [at(2)])).toHaveLength(1);
  });

  test('an update holds the columns that changed, and a row that moved is one delete, one insert', () => {
    expect(diff([row('a'), row('b')], [row('a', 1), row('b')])).toEqual([
      { op: 'update', id: 'a', row: { id: 'a', likes: 1 }, lsn, index: 0 },
    ]);
    expect(said(diff(rows('abcdef'), rows('bcdefa')))).toEqual([
      ['delete', 'a', undefined],
      ['insert', 'a', 5],
    ]);
    expect(said(diff(rows('abcdef'), rows('fabcde')))).toEqual([
      ['delete', 'f', undefined],
      ['insert', 'f', 0],
    ]);
  });

  test('each patch carries its own row’s record key, where that is not the id', () => {
    const rowKey = (one: LiveRow): string => (one.id === 'a' ? 'a' : `org:${one.id}`);
    const patches = diff(rows('abc'), [row('c', 1), row('d')], { rowKey });
    expect(patches.map((patch) => [patch.op, patch.id, patch.key])).toEqual([
      ['delete', 'a', undefined],
      ['delete', 'b', 'org:b'],
      ['update', 'c', 'org:c'],
      ['insert', 'd', 'org:d'],
    ]);
  });

  test('a row whose record key changed is another record: the old key goes, the new one comes', () => {
    const rowKey = (one: LiveRow): string => `${String(one['org'])}:${one.id}`;
    const [was, is] = [
      { id: 'a', org: 'o1' },
      { id: 'a', org: 'o2' },
    ];
    expect(diff([was, row('b')], [is, row('b')], { rowKey })).toEqual([
      { op: 'delete', id: 'a', row: null, lsn, key: 'o1:a' },
      { op: 'insert', id: 'a', row: is, lsn, index: 0, key: 'o2:a' },
    ]);
  });

  test('a row that lost a column is sent whole in its place: an update has no word for that', () => {
    const was = { id: 'a', likes: 1, nick: 'shown' };
    const is = { id: 'a', likes: 2 };
    const patches = diff([was, row('b')], [is, row('b')]);
    expect(patches).toEqual([
      { op: 'delete', id: 'a', row: null, lsn },
      { op: 'insert', id: 'a', row: is, lsn, index: 0 },
    ]);
    expect(applyPatches([was, row('b')], patches)).toEqual([is, row('b')]);
    // One it gained, or that holds nothing now, an update does say.
    expect(said(diff([is], [was]))).toEqual([['update', 'a', 0]]);
    expect(said(diff([was], [{ ...was, nick: null }]))).toEqual([['update', 'a', 0]]);
  });

  test('a column that is gone is told whatever its name, one every object inherits too', () => {
    const [before, after] = [{ id: 'a', constructor: 'old' } as never, { id: 'a' }];
    const patches = diff([before], [after]);
    expect(said(patches)).toEqual([
      ['delete', 'a', undefined],
      ['insert', 'a', 0],
    ]);
    expect(applyPatches([before], patches)).toEqual([after]);
  });

  test('folded onto the first read they are the second, whatever moved', () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const next = random(seed);
      const [before, after] = [windowOf(next), windowOf(next)];
      const patches = diff(before, after);
      expect({ seed, rows: applyPatches(before, patches) }).toEqual({ seed, rows: after });
    }
  });

  test('through the gate they are the second read of each subscriber, and no row they may not see', async () => {
    const sees = (one: LiveRow): boolean => 'acegi'.includes(one.id) || one['likes'] === 2;
    const definition = {
      name: 'q',
      entities: ['posts'],
      snapshot: async () => ({ rows: [], lsn }),
      visible: ({ row: asked }) => sees(asked),
      matcher: () => ({ entities: ['posts'], match: () => ({ patches: [], refill: false }) }),
    } satisfies LiveQueryDefinition;
    const gate = new SubscriberGate({});
    const who = { sid: 's', actor: userActor({ id: 'alice' }) };
    let spared = 0;
    for (let seed = 1; seed <= 500; seed += 1) {
      const next = random(seed);
      const [before, after] = [windowOf(next), windowOf(next)];
      const held = before.filter(sees);
      const patches = diff(before, after);
      const holds = new Set(held.map((one) => one.id));
      const target = { qid: 'q', input: {}, definition, rows: after };
      const judged = await gate.filterPatches(target, who, patches, holds);
      const allowed = forReader(judged, movedAlone(before, after, patches, null, new Set()), holds);
      spared += judged.length - allowed.length;
      // What is the same rows in the same order to this reader is nothing to tell them.
      if (JSON.stringify(held) === JSON.stringify(after.filter(sees))) expect(allowed).toEqual([]);
      expect({ seed, rows: applyPatches(held, allowed) }).toEqual({
        seed,
        rows: after.filter(sees),
      });
      const known = new Set([...held, ...after.filter(sees)].map((one) => one.id));
      expect(allowed.filter((patch) => !known.has(patch.id))).toEqual([]);
    }
    expect(spared).toBeGreaterThan(0);
  });
});
