import { afterAll, describe, expect, test } from 'bun:test';
import { systemClock } from '@ultimat3/core';
import { clearRegistry, entity, text, uuid } from '@ultimat3/entity';
import { RingChangeBuffer } from './change-buffer';
import type { ChangeEvent } from './changefeed';
import { formatLsn } from './changefeed';
import type { LiveRow, RowPatch } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { fanoutChange } from './live-fanout';
import {
  applyToWindow,
  bridgeChange,
  canAffect,
  type IncrementalMatcher,
  NO_CHANGE,
  narrowRow,
  normalizePatch,
  patchFromChange,
  projectionOf,
  type SubscriptionShape,
  toBridgeResult,
} from './matcher-bridge';
import { queryEntry } from './query-window';
import { SubscriberGate } from './subscriber-gate';

const before: LiveRow = { id: 'p1', orgId: 'o1', title: 'draft', likes: 1, internalNote: 'x' };
const after: LiveRow = { ...before, likes: 2 };

const update: ChangeEvent = {
  table: 'posts',
  op: 'update',
  before,
  after,
  lsn: formatLsn(9),
  txid: '9',
  orgId: 'o1',
  at: 1_000,
  write: null,
};

const shape: SubscriptionShape = {
  qid: 'liveFeed:abcd1234',
  entities: ['posts'],
  orgId: 'o1',
  columns: ['title', 'likes'],
};

const always: IncrementalMatcher = {
  entities: ['posts'],
  match: (change) => {
    const patch = patchFromChange(change);
    return { patches: patch ? [patch] : [], refill: false };
  },
};

const window: readonly LiveRow[] = [before];

describe('matcher bridge', () => {
  test('a change produces a minimal patch — changed columns plus the id', () => {
    const result = bridgeChange(shape, always, update, window);
    expect(result?.patches).toEqual([
      { op: 'update', id: 'p1', row: { id: 'p1', likes: 2 }, lsn: formatLsn(9) },
    ]);
  });

  test('an insert carries the whole row; a delete carries none of it', () => {
    const inserted = patchFromChange({ ...update, op: 'insert', before: null });
    expect(inserted?.row).toEqual(after);
    const deleted = patchFromChange({ ...update, op: 'delete', after: null });
    expect(deleted).toEqual({ op: 'delete', id: 'p1', row: null, lsn: formatLsn(9) });
  });

  test('the pre-filter skips subscriptions the change cannot touch', () => {
    expect(canAffect(shape, { ...update, table: 'comments' })).toBe(false);
    expect(canAffect(shape, { ...update, orgId: 'o2' })).toBe(false);
    // Touches only a column this query never reads.
    const noise: ChangeEvent = { ...update, before, after: { ...before, internalNote: 'y' } };
    expect(canAffect(shape, noise)).toBe(false);
    expect(bridgeChange(shape, always, noise, window)).toBeNull();
  });

  test('a skipped subscription never reaches the matcher', () => {
    let calls = 0;
    const counting: IncrementalMatcher = {
      entities: ['posts'],
      match: (change) => {
        calls += 1;
        return always.match(change, window);
      },
    };
    bridgeChange(shape, counting, { ...update, table: 'comments' }, window);
    expect(calls).toBe(0);
    bridgeChange(shape, counting, update, window);
    expect(calls).toBe(1);
  });

  test("query's positional patches map onto the wire shape", () => {
    const result = toBridgeResult(
      [
        { kind: 'add', position: 0, row: after },
        { kind: 'remove', position: 4, id: 'p9' },
        { kind: 'refill', from: 3 },
      ],
      update,
      projectionOf([after]),
    );
    expect(result.refill).toBe(true);
    expect(result.patches).toEqual([
      { op: 'insert', id: 'p1', row: after, lsn: formatLsn(9), index: 0 },
      { op: 'delete', id: 'p9', row: null, lsn: formatLsn(9), index: 4 },
    ]);
  });

  test('the shared window tracks inserts, updates, and deletes in order', () => {
    const rows = applyToWindow(window, [
      { op: 'insert', id: 'p2', row: { id: 'p2', likes: 0 }, lsn: formatLsn(9), index: 0 },
      { op: 'update', id: 'p1', row: { id: 'p1', likes: 2 }, lsn: formatLsn(9) },
    ]);
    expect(rows.map((row) => row.id)).toEqual(['p2', 'p1']);
    expect(rows[1]?.['likes']).toBe(2);
    expect(
      applyToWindow(rows, [{ op: 'delete', id: 'p2', row: null, lsn: formatLsn(9) }]),
    ).toHaveLength(1);
  });

  test('a foreign matcher answer is normalized rather than trusted', () => {
    expect(normalizePatch(true, update)).toEqual(patchFromChange(update));
    expect(normalizePatch(null, update)).toBeNull();
    expect(normalizePatch({ op: 'insert', id: 'p1', row: { id: 'p1' }, index: 3 }, update)).toEqual(
      {
        op: 'insert',
        id: 'p1',
        row: { id: 'p1' },
        lsn: formatLsn(9),
        index: 3,
      },
    );
  });
});

/**
 * #230's leak half, and it is independent of the ordering key. A `ChangeEvent` carries the whole
 * TABLE row — that is what logical replication emits and what an `entity.row` event carries —
 * while a live query's result set is whatever its `sql` returned. Every patch used to forward the
 * change row unnarrowed, so a projection's dropped columns went out on the socket:
 * `examples/dummy`'s feed projects ten columns and one publish delivered `body` to every
 * subscriber.
 */
describe('a patch carries the result set\u2019s columns, never the table\u2019s', () => {
  const projection = new Set(['id', 'orgId', 'title', 'likes']);

  const changeOf = (op: 'insert' | 'update', row: LiveRow, previous?: LiveRow): ChangeEvent => ({
    table: 'posts',
    op,
    before: previous ?? null,
    after: row,
    lsn: formatLsn(11),
    txid: '11',
    orgId: 'o1',
    at: 1_000,
    write: null,
  });

  test('narrowRow keeps the projection and drops the rest', () => {
    expect(narrowRow(after, projection)).toEqual({
      id: 'p1',
      orgId: 'o1',
      title: 'draft',
      likes: 2,
    });
  });

  // `id` is the row's identity on the wire — `applyToWindow` and every client store key by it — so
  // it survives a projection that somehow did not name it.
  test('id survives whatever the projection says', () => {
    expect(narrowRow(after, new Set(['title']))).toEqual({ id: 'p1', title: 'draft' });
  });

  // Nothing read yet is not the same as "the result set has no columns", and not "all of them" either.
  test('an unknown projection tells nothing: the window is read, on this change', () => {
    const reread = { patches: [], refill: true, reread: true } as const;
    const inserted = changeOf('insert', after);
    expect(toBridgeResult([{ kind: 'add', position: 0, row: after }], inserted)).toEqual(reread);
    const updated = changeOf('update', after, before);
    expect(toBridgeResult([{ kind: 'update', position: 0, row: after }], updated)).toEqual(reread);
    // Nor the row that takes the place of one that left a full window.
    const left = [
      { kind: 'remove', position: 0, id: 'p1' },
      { kind: 'refill', from: 1 },
    ] as const;
    expect(toBridgeResult(left, inserted)).toEqual(reread);
    // Nor that a row leaves: those that stay may say something else for it.
    const removed = [{ kind: 'remove', position: 0, id: 'p1' }] as const;
    expect(toBridgeResult(removed, inserted)).toEqual(reread);
    expect(toBridgeResult(removed, inserted, projection)).toEqual({
      patches: [{ op: 'delete', id: 'p1', row: null, lsn: inserted.lsn, index: 0 }],
      refill: false,
    });
    expect(toBridgeResult([], inserted)).toEqual(NO_CHANGE);
  });

  test('projectionOf reads the shape off the window, and answers nothing for an empty one', () => {
    expect(projectionOf([{ id: 'p1', title: 'hi' } as LiveRow])).toEqual(new Set(['id', 'title']));
    expect(projectionOf([])).toBeUndefined();
  });

  test('an insert patch is narrowed', () => {
    const change = changeOf('insert', after);
    const result = toBridgeResult([{ kind: 'add', position: 0, row: after }], change, projection);
    expect(result.patches[0]?.row).toEqual({ id: 'p1', orgId: 'o1', title: 'draft', likes: 2 });
  });

  test('an update patch is narrowed after the changed columns are computed', () => {
    const changed: LiveRow = { ...before, likes: 2, internalNote: 'y' };
    const change = changeOf('update', changed, before);
    const result = toBridgeResult(
      [{ kind: 'update', position: 0, row: changed }],
      change,
      projection,
    );
    // `internalNote` changed and is dropped; `likes` changed and is kept.
    expect(result.patches[0]?.row).toEqual({ id: 'p1', likes: 2 });
  });
});

describe('a row that moves to another tenant', () => {
  entity('bridge_moves', { columns: { id: uuid().primaryKey(), orgId: uuid(), title: text() } });
  afterAll(() => clearRegistry());
  const moved: ChangeEvent = {
    ...update,
    table: 'bridge_moves',
    after: { ...before, orgId: 'o2', title: 'theirs now' },
    orgId: 'o2',
  };
  const of = (orgId: string): SubscriptionShape => ({
    ...shape,
    entities: ['bridge_moves'],
    orgId,
  });

  test('leaves the window of the one it was of, by its id alone', () => {
    expect(bridgeChange(of('o1'), always, moved, window)?.patches).toEqual([
      { op: 'delete', id: 'p1', row: null, lsn: formatLsn(9) },
    ]);
    // Not one that never held it, nor a third tenant's.
    expect(bridgeChange(of('o1'), always, moved, [])).toBeNull();
    expect(bridgeChange(of('o3'), always, moved, window)).toBeNull();
  });

  test('where the feed does not carry the row as it was, a window that holds it is read again', () => {
    const reread = { patches: [], refill: true, reread: true } as const;
    for (const image of [null, { id: 'p1' }] as const) {
      const untold = { ...moved, before: image };
      expect(bridgeChange(of('o1'), always, untold, window)).toEqual(reread);
      expect(bridgeChange(of('o1'), always, untold, [])).toBeNull();
      // To no tenant at all is out of this one too.
      const adrift = { ...untold, after: { ...before, orgId: null }, orgId: null };
      expect(bridgeChange(of('o1'), always, adrift, window)).toEqual(reread);
    }
    const adrift = { ...moved, after: { ...before, orgId: null }, orgId: null };
    expect(bridgeChange(of('o1'), always, adrift, window)?.patches).toMatchObject([
      { op: 'delete', id: 'p1' },
    ]);
  });

  test('a table keyed by its tenant says so of every move: another tenant’s row of that id is not this one', () => {
    entity('bridge_keyed_moves', {
      columns: { orgId: uuid(), id: uuid(), title: text() },
      primaryKey: ['orgId', 'id'],
    });
    const keyed = { ...of('o1'), entities: ['bridge_keyed_moves'] };
    const theirs = { ...moved, table: 'bridge_keyed_moves', before: null };
    expect(bridgeChange(keyed, always, theirs, window)).toBeNull();
    const key = { id: 'p1', orgId: 'o1' };
    expect(bridgeChange(keyed, always, { ...theirs, before: key }, window)?.patches).toMatchObject([
      { op: 'delete', id: 'p1' },
    ]);
  });

  test('is a change like any other to the one it went to', () => {
    expect(bridgeChange(of('o2'), always, moved, [])?.patches).toHaveLength(1);
  });
});

test('two patches of one id are each about their own record, where a key has more columns', async () => {
  const rowKey = (row: LiveRow): string => `${String(row['list'])}:${row.id}`;
  const [out, stays, comes] = [
    { id: 'p1', list: 'l1' },
    { id: 'p2', list: 'l1' },
    { id: 'p1', list: 'l2' },
  ] as const;
  const gone = { op: 'delete', id: 'p1', row: null, lsn: '1' } as const;
  const enters = { op: 'insert', id: 'p1', row: comes, lsn: '1', index: 0 } as const;
  const told = async (rows: readonly LiveRow[], patches: readonly RowPatch[]) => {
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
    Object.assign(entry, { rows, generation: 1, applied: 1 });
    const source = new RingChangeBuffer();
    source.floorAt('items:1', '0');
    const facts = { txid: '1', orgId: null, at: 0, write: null, before: null };
    const change = { ...facts, table: 'items', op: 'insert', after: comes, lsn: '1' } as const;
    await fanoutChange({ gate: new SubscriberGate({}), source, clock: systemClock }, entry, change);
    const keys = source.since('items:1', '0')?.map((patch) => [patch.op, patch.key]) ?? [];
    return { keys, rows: entry.rows };
  };
  const pushedOut = [
    ['delete', 'l1:p1'],
    ['insert', 'l2:p1'],
  ];
  // Nothing but the id is said of the one that leaves, and the window holds one of that id.
  expect(await told([out, stays], [gone, enters])).toEqual({
    keys: pushedOut,
    rows: [comes, stays],
  });
  // The row itself moves: it is the one that leaves its place.
  expect((await told([out, comes], [gone, enters])).keys).toEqual([
    ['delete', 'l2:p1'],
    ['insert', 'l2:p1'],
  ]);
  // Two of that id are held, and the matcher says which: by its key, or by where it stood.
  for (const said of [{ key: 'l1:p1' }, { index: 0 }]) {
    expect(await told([out, comes], [{ ...gone, ...said }, enters])).toEqual({
      keys: pushedOut,
      rows: [comes],
    });
  }
});
