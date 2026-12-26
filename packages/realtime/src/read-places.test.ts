// Who a read that does not answer may hold up: its own query, and nobody else.

import { describe, expect, test } from 'bun:test';
import { GIVEN_UP_WIDTH, QUERY_READ_WIDTH, REREAD_WIDTH, ReadPlaces } from './read-places';
import type { Scheduler } from './thundering-herd';
import { turns } from './turns-fixture';

const signal = new AbortController().signal;
const never = (): Promise<never> => new Promise(() => undefined);

/** Timers that go off when the test says so. */
function timers(): { schedule: Scheduler; fire: () => void; armed: () => number } {
  let armed: (() => void)[] = [];
  return {
    schedule: (run) => {
      armed.push(run);
      return () => {
        armed = armed.filter((held) => held !== run);
      };
    },
    fire: () => {
      const due = armed;
      armed = [];
      for (const run of due) run();
    },
    armed: () => armed.length,
  };
}

const queries = (count: number) => Array.from({ length: count }, (_, at) => ({ name: `q${at}` }));

describe('the places of a node', () => {
  test('one query has a few of them, whoever asked, and the others keep theirs', async () => {
    const places = new ReadPlaces(timers().schedule);
    const [slow, other] = queries(2);
    if (slow === undefined || other === undefined) return expect.unreachable('two queries');
    let begun = 0;
    for (let at = 0; at < REREAD_WIDTH * 2; at += 1) {
      void places.run(slow, at % 2 === 0 ? 'rerun' : 'snapshot', signal, () => {
        begun += 1;
        return never();
      });
    }
    await turns(1);
    expect(begun).toBe(QUERY_READ_WIDTH);
    expect(QUERY_READ_WIDTH).toBeLessThan(REREAD_WIDTH);
    expect(await places.run(other, 'rerun', signal, async () => 'read')).toBe('read');
  });

  test('a read that takes long gives the node its place back and keeps its query’s', async () => {
    const time = timers();
    const places = new ReadPlaces(time.schedule);
    const slow = queries(REREAD_WIDTH);
    for (const query of slow) void places.run(query, 'rerun', signal, never);
    let read = false;
    const waiting = places.run({ name: 'other' }, 'rerun', signal, async () => {
      read = true;
    });
    await turns(1);
    expect(read).toBe(false);
    time.fire();
    await waiting;
    expect(read).toBe(true);
    // Its own query still counts it.
    let more = 0;
    for (let at = 0; at < QUERY_READ_WIDTH; at += 1) {
      void places.run(slow[0] ?? {}, 'snapshot', signal, () => {
        more += 1;
        return never();
      });
    }
    await turns(1);
    expect(more).toBe(QUERY_READ_WIDTH - 1);
  });

  test('a read is answered as it settles, and leaves no timer behind', async () => {
    const time = timers();
    const places = new ReadPlaces(time.schedule);
    expect(await places.run({}, 'rerun', signal, async () => 7)).toBe(7);
    const failed = places.run({}, 'rerun', signal, () =>
      Promise.reject(new TypeError('no connection')),
    );
    await expect(failed).rejects.toThrow('no connection');
    expect(time.armed()).toBe(0);
  });

  test('one given up while it runs gives its place back, but for more than a few still out', async () => {
    const places = new ReadPlaces(timers().schedule);
    const query = {};
    const over: (() => void)[] = [];
    let begun = 0;
    const read = (signal: AbortSignal) =>
      places
        .run(query, 'snapshot', signal, () => {
          begun += 1;
          return new Promise<void>((resolve) => over.push(resolve));
        })
        .catch(() => undefined);
    const given = Array.from({ length: 20 }, () => new AbortController());
    for (const each of given) void read(each.signal);
    await turns(1);
    expect(begun).toBe(QUERY_READ_WIDTH);
    // Each is given up as soon as it runs, and none of them ends.
    for (const each of given) {
      each.abort(new RangeError('late'));
      await turns(1);
    }
    for (let at = 0; at < 20; at += 1) void read(signal);
    await turns(1);
    expect(begun).toBe(QUERY_READ_WIDTH + GIVEN_UP_WIDTH);
    // One that ends makes room for one, whether it held a place or not.
    over[0]?.();
    await turns(1);
    expect(begun).toBe(QUERY_READ_WIDTH + GIVEN_UP_WIDTH + 1);
    over[3]?.();
    await turns(1);
    expect(begun).toBe(QUERY_READ_WIDTH + GIVEN_UP_WIDTH + 2);
    for (let at = 0; at < over.length; at += 1) {
      over[at]?.();
      await turns(1);
    }
    expect(begun).toBe(QUERY_READ_WIDTH + GIVEN_UP_WIDTH + 20);
  });

  // Counted for as long as the process lives, a handful of them, days apart, were the end of the query.
  test('reads that never end cost their query a while, never the query', async () => {
    const time = timers();
    const places = new ReadPlaces(time.schedule);
    const query = {};
    const lost = QUERY_READ_WIDTH + GIVEN_UP_WIDTH;
    const ends: (() => void)[] = [];
    for (let at = 0; at < lost; at += 1) {
      const given = new AbortController();
      void places.run(query, 'snapshot', given.signal, () => {
        return new Promise<void>((resolve) => ends.push(resolve));
      });
      await turns(1);
      given.abort(new RangeError('late'));
      await turns(1);
    }
    expect(ends).toHaveLength(lost);
    let read = 0;
    const next = (): Promise<number> =>
      places.run(query, 'snapshot', signal, async () => {
        read += 1;
        return read;
      });
    const waiting = next();
    await turns(1);
    expect(read).toBe(0);
    time.fire();
    expect(await waiting).toBe(1);
    // One that ends after all is over already, and is not taken off a second time.
    for (const end of ends) end();
    await turns(1);
    for (let at = 0; at < QUERY_READ_WIDTH * 2; at += 1) await next();
    expect(read).toBe(1 + QUERY_READ_WIDTH * 2);
    expect(time.armed()).toBe(0);
  });

  test('one given up while it waits leaves the line, and never runs', async () => {
    const places = new ReadPlaces(timers().schedule);
    const query = {};
    const given = new AbortController();
    const answers: ((answer: string) => void)[] = [];
    const held = Array.from({ length: QUERY_READ_WIDTH }, () =>
      places.run(query, 'snapshot', signal, () => new Promise((done) => answers.push(done))),
    );
    let ran = false;
    const waiting = places.run(query, 'rerun', given.signal, async () => {
      ran = true;
    });
    await turns(1);
    given.abort(new RangeError('late'));
    await expect(waiting).rejects.toThrow('late');
    for (const answer of answers) answer('read');
    await Promise.all(held);
    await turns(1);
    expect(ran).toBe(false);
  });
});
