// The snapshot frame of one entry: whether it says which entity its rows are is decided here alone.
// And what the node keeps of the rows a page holds, where the page's cursor cannot name them all.

import { describe, expect, spyOn, test } from 'bun:test';
import { systemClock, userActor } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import { formatLsn } from './changefeed';
import { CURSOR_ID_LIMIT, makeCursor } from './cursor';
import type { JsonValue, LiveRow } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { sendMoved, snapshotFrame } from './live-send';
import { NO_CHANGE } from './matcher-bridge';
import { type QueryEntry, queryEntry } from './query-window';
import { SyncSocket, type WsLike } from './socket';
import { SubscriberGate } from './subscriber-gate';
import { subscriptionKey } from './subscription-book';
import { diffWindows } from './window-diff';

const input: JsonValue = { orgId: 'o1' };
const seated: readonly LiveRow[] = [
  { id: 'p1', orgId: 'o1', likes: 0 },
  { id: 'p2', orgId: 'o1', likes: 0 },
];

function feed(named: Pick<LiveQueryDefinition, 'rowEntity'>): QueryEntry {
  const definition: LiveQueryDefinition = {
    name: 'liveFeed',
    entities: ['posts'],
    snapshot: async () => ({ rows: seated, lsn: '' }),
    visible: () => true,
    matcher: () => ({ entities: ['posts'], match: () => NO_CHANGE }),
    ...named,
  };
  return queryEntry('liveFeed:1', definition, input, definition.matcher(input));
}

describe('snapshotFrame is the one place the identity scope is decided', () => {
  test('an entry that names no entity ships no `entity` key at all', () => {
    const entry = feed({});
    const frame = snapshotFrame(entry, 's1', seated, makeCursor(entry.qid, '', seated, 0));

    expect(frame).not.toHaveProperty('entity');
    expect(frame).toMatchObject({ type: 'snapshot', sid: 's1', rows: seated });
  });

  test('an entry that names one ships it, so the client can share rows under it', () => {
    const entry = feed({ rowEntity: () => 'posts' });

    expect(snapshotFrame(entry, 's1', seated, makeCursor(entry.qid, '', seated, 0))).toMatchObject({
      entity: 'posts',
    });
  });
});

describe('what a page holds beyond the rows its cursor names', () => {
  const row = (at: number, more: object = {}): LiveRow => ({ id: `r${at}`, ...more });
  const many = Array.from({ length: CURSOR_ID_LIMIT + 2 }, (_, at) => row(at));
  const his = row(9_000, { owner: 'bob' });

  /** One window, and a page on it for each actor that is named. */
  function windowOf(rows: readonly LiveRow[]) {
    const entry = queryEntry(
      'q:1',
      {
        name: 'q',
        entities: ['items'],
        snapshot: async () => expect.unreachable('it is not read'),
        visible: ({ row: one, actor }) => one['owner'] === undefined || one['owner'] === actor?.id,
        matcher: () => ({ entities: ['items'], match: () => NO_CHANGE }),
      },
      {},
      { entities: ['items'], match: () => NO_CHANGE },
    );
    Object.assign(entry, { rows, lsn: formatLsn(1) });
    const gate = new SubscriberGate({});
    const asked = spyOn(gate, 'filterPatches');
    const pages: string[][] = [];
    let position = 1;
    return {
      open: (id: string): void => {
        const frames: string[] = [];
        const ws: WsLike = {
          send: (data) => frames.push(data),
          close: () => undefined,
          subscribe: () => undefined,
          unsubscribe: () => undefined,
          getBufferedAmount: () => 0,
        };
        const actor = userActor({ id });
        const name = `s${pages.push(frames)}`;
        const socket = new SyncSocket({
          ws,
          id: name,
          clientBuildId: 'b',
          serverBuildId: 'b',
          actor,
        });
        const seen = entry.rows.filter(({ owner }) => owner === undefined || owner === id);
        const cursor = makeCursor(entry.qid, entry.lsn, seen, 0);
        snapshotFrame(entry, 'one', seen, cursor);
        entry.subscribers.set(subscriptionKey(name, 'one'), {
          sid: 'one',
          qid: entry.qid,
          socket,
          input: {},
          definition: entry.definition,
          cursor,
          admitted: actor,
        });
      },
      /** The window becomes `next`: what each page held as it did, and who was told of `r9000`. */
      become: async (next: readonly LiveRow[]) => {
        const before = entry.rows;
        position += 1;
        const lsn = formatLsn(position);
        Object.assign(entry, { rows: next, lsn });
        asked.mockClear();
        const deps = { gate, source: new RingChangeBuffer(), clock: systemClock };
        const patches = diffWindows(before, next, { lsn, rowKey: null });
        await sendMoved(deps, entry, { patches, at: 0, writes: () => [], named: [], before });
        const told = pages.map((frames) => frames.splice(0).join().includes('"r9000"'));
        return { held: asked.mock.calls.map((call) => call[3]), told };
      },
    };
  }

  test('is one set for all that hold the window, made again only when a row comes or goes', async () => {
    const at = windowOf(many);
    at.open('ann');
    at.open('bob');
    const [first = row(0), ...rest] = many;
    const { held: opened } = await at.become([{ ...first, likes: 1 }, ...rest]);
    const { held: updated } = await at.become([...many, row(600)]);
    at.open('cid');
    const { held: entered } = await at.become([...rest, row(600), first]);
    const { held: moved } = await at.become([...rest, first]);
    const { held: gone } = await at.become([...many, row(601)]);
    expect(
      [opened, updated, entered, moved, gone].map((sets) => [sets.length, new Set(sets).size]),
    ).toEqual([2, 2, 3, 3, 3].map((count) => [count, 1]));
    expect(updated[0]).toBe(opened[0] ?? expect.unreachable());
    expect(moved[0]).toBe(entered[0] ?? expect.unreachable());
    const ids = (rows: readonly LiveRow[]) => new Set(rows.map(({ id }) => id));
    expect(updated[0]).toEqual(ids(many));
    expect(entered[0]).toEqual(ids([...many, row(600)]));
    expect(gone[0]).toEqual(ids(many));
  });

  test('is what that page was sent, whatever one that shared its set was sent since', async () => {
    const at = windowOf(many);
    for (const id of ['bob', 'ann', 'bob', 'ann']) at.open(id);
    expect((await at.become([...many, his])).told).toEqual([true, false, true, false]);
    expect((await at.become(many)).told).toEqual([true, false, true, false]);
    expect((await at.become([...many, his])).told).toEqual([true, false, true, false]);
    at.open('ann');
    at.open('bob');
    expect((await at.become(many)).told).toEqual([true, false, true, false, false, true]);
  });

  test('goes by what each was sent of one change that brought more than one row', async () => {
    const at = windowOf(many);
    for (const id of ['bob', 'ann', 'bob', 'ann']) at.open(id);
    const both = [...many, row(600), his];
    expect((await at.become(both)).told).toEqual([true, false, true, false]);
    const { held, told } = await at.become([...many, row(600)]);
    expect(told).toEqual([true, false, true, false]);
    const least = many.length + 1;
    expect(held.map((set) => set?.size)).toEqual([least + 1, least, least + 1, least]);
  });

  test('is not made again by an update, also where it is less than the window', async () => {
    const at = windowOf([...many, his]);
    at.open('ann');
    const [first = row(0), ...rest] = [...many, his];
    const { held: before } = await at.become([{ ...first, likes: 1 }, ...rest]);
    const { held: after } = await at.become([{ ...first, likes: 2 }, ...rest]);
    expect(after[0]).toBe(before[0] ?? expect.unreachable());
    expect(after[0]?.size).toBe(many.length);
  });

  test('is its own where a window of as many other rows was held before', async () => {
    const at = windowOf(many);
    at.open('ann');
    await at.become([...many, his]);
    await at.become([...many.slice(1), his]);
    at.open('bob');
    expect((await at.become(many.slice(1))).told).toEqual([false, true]);
  });
});
