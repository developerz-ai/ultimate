// The line that reads behind changes stand in, as a page meets it: one that opens a window whose read
// stands there does not wait for the others in it, and a window nobody has open any more is not read.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock, userActor } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import { formatLsn } from './changefeed';
import type { JsonValue, LiveRow } from './json';
import { LiveQueryRegistry } from './live-query';
import { REREAD_DEADLINE_MS } from './query-window';
import { QUERY_READ_WIDTH, REREAD_WIDTH } from './read-places';
import { SyncSocket } from './socket';
import { turns } from './turns-fixture';

const QUERIES = REREAD_WIDTH + 4;
const rows: readonly LiveRow[] = [{ id: 'a' }];

/** One node with a window open on each query, whose database answers when the test says so. */
function node() {
  const clock = frozenClock(new Date('2026-12-27T08:00:00.000Z'));
  let timers: { readonly at: number; readonly run: () => void }[] = [];
  const registry: LiveQueryRegistry = new LiveQueryRegistry({
    source: new RingChangeBuffer(),
    clock,
    schedule: (run, ms) => {
      const timer = { at: clock.monotonic() + ms, run };
      timers.push(timer);
      return () => {
        timers = timers.filter((held) => held !== timer);
      };
    },
  });
  /** The queries whose read is out, in the order it was begun. */
  const begun: string[] = [];
  let waiting: { readonly name: string; readonly go: () => void }[] = [];
  let held = false;
  const names = Array.from({ length: QUERIES }, (_, at) => `q${String(at)}`);
  for (const name of names) {
    registry.register({
      name,
      entities: ['notes'],
      snapshot: async () => {
        const answer = { rows, lsn: registry.lastLsn };
        begun.push(name);
        if (held) await new Promise<void>((go) => waiting.push({ name, go }));
        return answer;
      },
      visible: () => true,
      matcher: () => ({
        entities: ['notes'],
        byRead: true,
        match: () => ({ patches: [], refill: true, reread: true }),
      }),
    });
  }
  let sockets = 0;
  const open = async (name: string, input: JsonValue = null): Promise<SyncSocket> => {
    sockets += 1;
    const socket = new SyncSocket({
      ws: {
        send: (data) => data.length,
        close: () => undefined,
        subscribe: () => undefined,
        unsubscribe: () => undefined,
        getBufferedAmount: () => 0,
      },
      id: `s-${String(sockets)}`,
      clientBuildId: 'b',
      serverBuildId: 'b',
      actor: userActor({ id: 'alice' }),
      clock,
    });
    await registry.subscribe({ socket, name, input, sid: 'one' });
    return socket;
  };
  let written = 0;
  return {
    registry,
    names,
    last: names.at(-1) ?? '',
    begun,
    open,
    /** One write, that moves every window; its reads are out or in the line when this is over. */
    write: async () => {
      held = true;
      begun.length = 0;
      written += 1;
      const facts = { txid: String(written), orgId: null, at: 1, write: null, before: null };
      const change = { ...facts, table: 'notes', op: 'insert', after: { id: 'z' } } as const;
      const told = registry.deliver({ ...change, lsn: formatLsn(written) });
      told.catch(() => undefined);
      await turns(1);
      return told;
    },
    /** What is out answers, of one query or of all, and what begins then, until nothing is. */
    answer: async (of?: string) => {
      const asked = (each: { readonly name: string }) => of === undefined || each.name === of;
      while (waiting.some(asked)) {
        const now = waiting.filter(asked);
        waiting = waiting.filter((each) => !asked(each));
        for (const each of now) each.go();
        await turns(1);
      }
    },
    pass: async (ms: number) => {
      clock.advance(ms);
      const due = timers.filter(({ at }) => at <= clock.monotonic());
      timers = timers.filter((timer) => !due.includes(timer));
      for (const { run } of due) run();
      await turns(1);
    },
  };
}

let at = node();
const opened = async (): Promise<readonly SyncSocket[]> => {
  at = node();
  return await Promise.all(at.names.map((name) => at.open(name)));
};
afterEach(() => at.answer());

describe('a page that opens a window whose read for a change stands in the line', () => {
  test('has it read at once, in the place of its own query', async () => {
    await opened();
    const told = at.write();
    await turns(2);
    expect(at.begun).toEqual(at.names.slice(0, REREAD_WIDTH));
    const page = at.open(at.last);
    await turns(1);
    expect(at.begun).toEqual([...at.names.slice(0, REREAD_WIDTH), at.last]);
    await at.answer();
    await page;
    await told;
    // Once for the change and the page.
    expect(at.begun.filter((name) => name === at.last)).toEqual([at.last]);
  });

  test('has the whole time of a read, whatever that one has waited', async () => {
    await opened();
    void at.write().catch(() => undefined);
    await turns(2);
    // The others are slow by now and take no place of the node's: the last one has just begun.
    await at.pass(REREAD_DEADLINE_MS - 1);
    expect(at.begun).toContain(at.last);
    const page = at.open(at.last);
    await turns(1);
    await at.pass(REREAD_DEADLINE_MS - 1);
    await at.answer(at.last);
    expect((await page).queries.size).toBe(1);
  });

  test('has it too where the places of the query are all taken', async () => {
    at = node();
    for (let input = 0; input <= QUERY_READ_WIDTH; input += 1) await at.open(at.last, input);
    void at.write().catch(() => undefined);
    await turns(2);
    expect(at.begun).toHaveLength(QUERY_READ_WIDTH);
    await at.pass(REREAD_DEADLINE_MS - 1);
    const page = at.open(at.last, QUERY_READ_WIDTH);
    await turns(1);
    // The others are given up, and leave it a place.
    await at.pass(1);
    await at.answer();
    expect((await page).queries.size).toBe(1);
  });

  test('does not stand in it for the next change either', async () => {
    await opened();
    void at.write();
    await turns(2);
    const page = at.open(at.last);
    await turns(1);
    void at.write();
    await turns(2);
    // The others are still out: none of the node's places is free.
    await at.answer(at.last);
    expect((await page).queries.size).toBe(1);
  });
});

test('a window whose pages are gone when its turn comes is not read', async () => {
  const pages = await opened();
  const told = at.write();
  await turns(2);
  for (const page of pages) at.registry.unsubscribeSocket(page.id);
  await at.answer();
  await told;
  expect(at.begun).toEqual(at.names.slice(0, REREAD_WIDTH));
});
