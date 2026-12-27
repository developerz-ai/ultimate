// A window behind with no change coming is made right soon, and again until it is: a read that failed,
// a rule that could not be asked, a database that was away. On timers the test runs.

import { beforeEach, describe, expect, test } from 'bun:test';
import { type FrozenClock, frozenClock, userActor } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import { COMMIT_HOLD_MS, MISSED_READS_MS } from './commit-door';
import type { LiveRow } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { LiveQueryRegistry } from './live-query';
import { OwedWindows } from './live-retry';
import { type QueryEntry, REREAD_DEADLINE_MS } from './query-window';
import { GIVEN_UP_WIDTH, LOST_READ_MS, QUERY_READ_WIDTH } from './read-places';
import { SyncSocket, type WsLike } from './socket';
import { decode, type Frame } from './sync-protocol';
import type { Scheduler } from './thundering-herd';
import { turns } from './turns-fixture';

/** Time the test moves: a timer runs when its moment has come, and then only. */
class Time {
  readonly clock: FrozenClock = frozenClock(1_000);
  #now = 0;
  #timers: { readonly at: number; readonly run: () => void }[] = [];
  readonly schedule: Scheduler = (run, ms) => {
    const timer = { at: this.#now + ms, run };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((held) => held !== timer);
    };
  };
  async pass(ms: number): Promise<void> {
    const end = this.#now + ms;
    await turns(2);
    for (;;) {
      const [next] = this.#timers.filter(({ at }) => at <= end).sort((a, b) => a.at - b.at);
      if (next === undefined) break;
      this.#timers = this.#timers.filter((held) => held !== next);
      this.clock.advance(Math.max(0, next.at - this.#now));
      this.#now = Math.max(this.#now, next.at);
      next.run();
      await turns(2);
    }
    this.clock.advance(end - this.#now);
    this.#now = end;
  }
}

let table: LiveRow[] = [];
let position = 1;
let reads = 0;
/** What stands between a read and the table, by the name of the query. */
let reading: Record<string, () => Promise<void>> = {};
let judging: () => void = () => undefined;

const written = (id: string): ChangeEvent => {
  position += 1;
  const after = { id };
  table = [...table, after];
  const facts = { before: null, orgId: null, at: 1_000, write: null };
  const lsn = formatLsn(position);
  return { ...facts, table: 'orders', op: 'insert', after, lsn, txid: String(position) };
};

const defined = (name: string, registry: () => LiveQueryRegistry): LiveQueryDefinition => ({
  name,
  entities: ['orders'],
  snapshot: async () => {
    const { lastLsn: lsn } = registry();
    reads += 1;
    await reading[name]?.();
    return { rows: [...table], lsn };
  },
  visible: () => {
    judging();
    return true;
  },
  matcher: () => ({
    entities: ['orders'],
    match: () => ({ patches: [], refill: true, reread: true }),
  }),
});

function node(...names: readonly string[]): { registry: LiveQueryRegistry; time: Time } {
  const time = new Time();
  const registry: LiveQueryRegistry = new LiveQueryRegistry({
    source: new RingChangeBuffer(),
    schedule: time.schedule,
    clock: time.clock,
  });
  for (const name of names) registry.register(defined(name, () => registry));
  return { registry, time };
}

let sockets = 0;
async function open(registry: LiveQueryRegistry, name: string, room = 1) {
  sockets += 1;
  const frames: Frame[] = [];
  const ws: WsLike = {
    send: (data) => frames.push(decode(data)),
    close: () => undefined,
    subscribe: () => undefined,
    unsubscribe: () => undefined,
    getBufferedAmount: () => 0,
  };
  const actor = userActor({ id: 'alice' });
  const id = `s-${String(sockets)}`;
  const socket = new SyncSocket({ ws, id, clientBuildId: 'b', serverBuildId: 'b', actor });
  const answer = (frame: Frame): boolean => socket.send(frame);
  await registry.subscribe({ socket, name, input: { room }, sid: 'one', answer });
  return {
    socket,
    frames,
    /** Whether the page holds the table as it is: the last row written is the last one it was sent. */
    level: () => JSON.stringify(frames.at(-1) ?? null).includes(`"${table.at(-1)?.id ?? ''}"`),
  };
}

const refused = (): Promise<never> => Promise.reject(new TypeError('no connection'));

beforeEach(() => {
  table = [{ id: 'a' }];
  position = 1;
  reads = 0;
  reading = {};
  judging = () => undefined;
});

describe('a window whose read failed', () => {
  test('is read again soon, with no change behind it', async () => {
    const { registry, time } = node('orders');
    const page = await open(registry, 'orders');
    reading['orders'] = refused;
    await expect(registry.deliver(written('b'))).rejects.toThrow('no connection');
    reading = {};
    expect(page.level()).toBe(false);
    await time.pass(200);
    expect(page.level()).toBe(true);
    expect(page.socket.desynced.size).toBe(0);
    // And then no more.
    reads = 0;
    await time.pass(60_000);
    expect(reads).toBe(0);
  });

  test('is right within moments of a database that was away, asked seldom while it was', async () => {
    const { registry, time } = node('orders');
    const page = await open(registry, 'orders');
    reading['orders'] = refused;
    await expect(registry.deliver(written('b'))).rejects.toThrow('no connection');
    reads = 0;
    await time.pass(120_000);
    expect(reads).toBeGreaterThan(100);
    expect(reads).toBeLessThan(260);
    reading = {};
    await time.pass(1_500);
    expect(page.level()).toBe(true);
  });

  test('is read again when a read for a page that came failed, though no page asked since', async () => {
    const { registry, time } = node('orders');
    const page = await open(registry, 'orders');
    registry.invalidate();
    reading['orders'] = refused;
    await expect(open(registry, 'orders')).rejects.toThrow('no connection');
    table = [...table, { id: 'missed' }];
    reading = {};
    await time.pass(200);
    expect(page.level()).toBe(true);
  });

  test('while no read of it ever answers, it is read a few times a minute and no more', async () => {
    const { registry, time } = node('orders');
    const page = await open(registry, 'orders');
    let answer = (): void => undefined;
    reading['orders'] = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    void registry.deliver(written('b')).catch(() => undefined);
    reads = 0;
    // Those a query may have out, and those given up beside them: each is a connection until it is over.
    const few = QUERY_READ_WIDTH + GIVEN_UP_WIDTH;
    await time.pass(LOST_READ_MS);
    expect(reads).toBe(few);
    // One that never ends is let go of after a while, so the query is asked again: seldom, not never.
    await time.pass(29 * LOST_READ_MS);
    expect(reads).toBeGreaterThan(2 * few);
    expect(reads).toBeLessThanOrEqual(30 * few);
    // One is over at last, and what the page is owed is read.
    reading = {};
    answer();
    await time.pass(2 * REREAD_DEADLINE_MS);
    expect(page.level()).toBe(true);
  });

  test('is given up at its deadline, and read on another connection', async () => {
    const { registry, time } = node('orders');
    const page = await open(registry, 'orders');
    reading['orders'] = () => new Promise(() => undefined);
    const delivered = registry.deliver(written('b'));
    const outcome = expect(delivered).rejects.toThrow('did not answer');
    await time.pass(REREAD_DEADLINE_MS);
    reading = {};
    await outcome;
    await time.pass(200);
    expect(page.level()).toBe(true);
  });

  test('costs nothing once nobody is on it', async () => {
    const { registry, time } = node('orders');
    const page = await open(registry, 'orders');
    reading['orders'] = refused;
    await expect(registry.deliver(written('b'))).rejects.toThrow('no connection');
    registry.unsubscribeSocket(page.socket.id);
    reads = 0;
    await time.pass(60_000);
    expect(reads).toBe(0);
  });
});

test('a debt found out while it is paid is paid again after, never beside it', async () => {
  const time = new Time();
  const settle: (() => void)[] = [];
  const said: string[] = [];
  const owed = new OwedWindows({
    pay: () => new Promise<void>((resolve) => settle.push(resolve)),
    failures: { failed: () => said.push('failed'), passed: () => said.push('passed') },
    schedule: time.schedule,
  });
  const entry = {} as QueryEntry;
  owed.owe(entry);
  await time.pass(200);
  expect(settle).toHaveLength(1);
  owed.owe(entry);
  owed.owe(entry);
  await time.pass(10_000);
  expect(settle).toHaveLength(1);
  settle[0]?.();
  await time.pass(1_000);
  expect(settle).toHaveLength(2);
  // Still owed for as long as the second is out.
  expect(owed.size).toBe(1);
  settle[1]?.();
  await time.pass(10_000);
  expect([owed.size, settle.length]).toEqual([0, 2]);
  // Neither failed, so there is nothing that is well again.
  expect(said).toEqual([]);
});

test('a failure is told of once, and its end once, whichever payment of a debt it was', async () => {
  const time = new Time();
  const said: string[] = [];
  const settle: { readonly ok: () => void; readonly fail: (error: unknown) => void }[] = [];
  const owed = new OwedWindows({
    pay: () => new Promise<void>((ok, fail) => settle.push({ ok, fail })),
    failures: { failed: () => said.push('failed'), passed: () => said.push('passed') },
    schedule: time.schedule,
  });
  const entry = {} as QueryEntry;
  owed.owe(entry);
  await time.pass(1_000);
  // Paid, and owed again meanwhile: the next is the second payment, and the first that fails.
  owed.owe(entry);
  settle[0]?.ok();
  await time.pass(1_000);
  settle[1]?.fail(new TypeError('no connection'));
  await time.pass(1_000);
  settle[2]?.fail(new TypeError('no connection'));
  await time.pass(1_000);
  expect(said).toEqual(['failed']);
  settle[3]?.ok();
  await time.pass(10_000);
  expect(said).toEqual(['failed', 'passed']);
  expect(owed.size).toBe(0);
});

test('a page whose rule could not be asked is asked for again soon', async () => {
  const { registry, time } = node('orders');
  const page = await open(registry, 'orders');
  // What it asks answered with half an answer.
  judging = () => void JSON.parse('{');
  await registry.deliver(written('b'));
  expect(page.level()).toBe(false);
  judging = () => undefined;
  await time.pass(200);
  expect(page.level()).toBe(true);
});

test('reads of one query that do not answer hold up no other query', async () => {
  const { registry, time } = node('slow', 'orders');
  for (let room = 0; room < 16; room += 1) await open(registry, 'slow', room);
  const page = await open(registry, 'orders');
  reading['slow'] = () => new Promise(() => undefined);
  void Promise.allSettled([registry.deliver(written('b'))]);
  await time.pass(0);
  expect(page.level()).toBe(true);
});

test('a change that went on before its commit was seen has its window read once it is', async () => {
  const { registry, time } = node('orders');
  const definition = registry.definition('orders');
  if (definition === undefined) return expect.unreachable('orders is registered');
  let seen = false;
  registry.register({
    ...definition,
    commits: () => async () => Object.assign(() => seen, { over: () => seen }),
  });
  const page = await open(registry, 'orders');
  const change = written('b');
  // What a read holds before the commit is seen.
  const [committed, before] = [table, table.slice(0, 1)];
  table = before;
  const delivered = registry.deliver(change);
  await time.pass(500);
  expect(registry.lastLsn).toBe('');
  await time.pass(600);
  await delivered;
  expect(page.frames.map((frame) => frame.type)).toEqual(['snapshot']);
  table = committed;
  seen = true;
  await time.pass(1_000);
  expect(page.level()).toBe(true);
  expect(page.frames.at(-1)?.type).toBe('patch');
});

test('a commit that a node missed the change of, and that no read showed yet, is read for again', async () => {
  const { registry, time } = node('orders');
  const page = await open(registry, 'orders');
  // Without a database to ask there is none that a read does not hold.
  registry.invalidate();
  await time.pass(100);
  const first = reads;
  await time.pass(10_000);
  expect(reads).toBe(first);
  const definition = registry.definition('orders');
  if (definition === undefined) return expect.unreachable('orders is registered');
  const every = Object.assign(() => true, { over: () => true });
  registry.register({ ...definition, commits: () => async () => every });
  // Told while the bus was away, and held by its standby when the window is read for that.
  written('b');
  const committed = table;
  table = table.slice(0, 1);
  registry.invalidate();
  await time.pass(COMMIT_HOLD_MS / 2);
  registry.invalidate();
  await registry.repairMarked();
  table = committed;
  expect(page.level()).toBe(false);
  const read = reads;
  await time.pass(COMMIT_HOLD_MS + 100);
  expect(page.level()).toBe(true);
  expect(page.frames.at(-1)?.type).toBe('patch');
  // One held for longer than that is read for as well, and then no more.
  await time.pass(60 * 60_000);
  expect(reads).toBe(read + MISSED_READS_MS.length);
});
