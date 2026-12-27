// What the version in a page's `lsn` says: that this window is a later one than that, and nothing of
// how much else moved on the node, or in the window, meanwhile. The position before it is the database's.

import { expect, test } from 'bun:test';
import { type FrozenClock, frozenClock, userActor } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import type { LiveRow } from './json';
import { LiveQueryRegistry } from './live-query';
import { queryEntry } from './query-window';
import { SyncSocket } from './socket';
import { decode } from './sync-protocol';
import { adoptWindow, floorHere, placeOf, WindowVersions } from './window-version';

const START = new Date('2026-12-27T08:00:00.000Z');

/** The versions alice is sent as her row changes twice, a second apart, with `others` between. */
async function sent(others: number): Promise<readonly string[]> {
  const clock: FrozenClock = frozenClock(START);
  let rows: LiveRow[] = [];
  const registry: LiveQueryRegistry = new LiveQueryRegistry({
    source: new RingChangeBuffer(),
    clock,
  });
  registry.register({
    name: 'orders',
    entities: ['orders'],
    snapshot: async () => ({ rows: [...rows], lsn: registry.lastLsn }),
    visible: ({ actor, row }) => row['owner'] === actor?.id,
    matcher: () => ({
      entities: ['orders'],
      byRead: true,
      match: () => ({ patches: [], refill: true, reread: true }),
    }),
  });
  let at = 0;
  const write = async (id: string, owner: string): Promise<void> => {
    at += 1;
    clock.advance(1);
    const after = { id, owner, at };
    rows = [...rows.filter((row) => row.id !== id), after];
    const facts = { txid: String(at), orgId: null, at: 1, write: null, before: null };
    const change: ChangeEvent = {
      ...facts,
      table: 'orders',
      op: 'insert',
      after,
      lsn: formatLsn(at),
    };
    await registry.deliver(change);
  };
  const places: string[] = [];
  const socket = new SyncSocket({
    ws: {
      send: (data) => {
        const frame = decode(data);
        if (frame.type === 'patch') places.push(frame.lsn);
        return data.length;
      },
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => 0,
    },
    clientBuildId: 'b',
    serverBuildId: 'b',
    actor: userActor({ id: 'alice' }),
  });
  await registry.subscribe({ socket, name: 'orders', input: null, sid: 'one' });
  await write('mine', 'alice');
  for (let other = 0; other < others; other += 1) await write(`b${String(other)}`, 'bob');
  clock.advance(1_000 - others);
  await write('mine', 'alice');
  expect(places).toHaveLength(2);
  return places.map((place) => place.split('.').at(-1) ?? '');
}

test('the versions of two frames of one reader say nothing of the changes between them', async () => {
  expect(await sent(7)).toEqual([...(await sent(0))]);
});

test('a later version sorts after an earlier one, also in one instant or on a clock that is set back', () => {
  let at = 5;
  const clock = { now: () => new Date(1_005), monotonic: () => at };
  const versions = new WindowVersions(clock);
  const numbers = [versions.next(), versions.next()];
  at = 1;
  numbers.push(versions.next());
  at = 9.25;
  numbers.push(versions.next());
  expect(numbers).toEqual([1_005_000, 1_005_001, 1_005_002, 1_009_250]);
});

test('a window that stands at no position yet floors nothing a later cursor is refused by', () => {
  const source = new RingChangeBuffer();
  const matcher = {
    entities: ['orders'],
    byRead: true,
    match: () => ({ patches: [], refill: true }),
  };
  const definition = {
    name: 'orders',
    entities: ['orders'],
    snapshot: async () => ({ rows: [], lsn: '' }),
    visible: () => true,
    matcher: () => matcher,
  };
  const entry = queryEntry('q', definition, null, matcher);
  adoptWindow(entry, new WindowVersions(), undefined);
  const patch = (id: string) => ({ op: 'insert' as const, id, row: { id }, lsn: placeOf(entry) });
  entry.lsn = formatLsn(1);
  source.append('q', patch('before'));
  entry.lsn = '';
  floorHere(source, entry);
  // What was retained has a hole here, whatever cursor asks.
  expect(source.since('q', formatLsn(1))).toBeNull();
  entry.lsn = formatLsn(2);
  source.append('q', patch('a'));
  const first = placeOf(entry);
  entry.lsn = formatLsn(3);
  source.append('q', patch('b'));
  expect(source.since('q', first)?.map(({ id }) => id)).toEqual(['b']);
});
