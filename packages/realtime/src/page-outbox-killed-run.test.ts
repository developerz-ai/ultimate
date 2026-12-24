// A queued write whose server was killed while it handled it. Nobody can say whether it was saved, so
// the page is told exactly that, and one write stays one write whichever side of the commit the kill
// fell on. The server here answers as `@ultimat3/action` does (its `idempotency-lease.test.ts` pins the
// answers): one record per key, in flight until its lease ends, then a failure replayed for good.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { rescope } from '@ultimat3/core/page';
import { memoryLocalStore } from './local-store-idb';
import type { RefusalKeeper } from './outbox-slot';
import { FAULT_PATIENCE_MS, REPLAYED } from './outbox-verdict';
import { localOutbox, type OutboxEntry, type PageOutbox } from './page-outbox';

const LEASE_MS = 75_000;
const MINUTE_MS = 60_000;

type Kill = 'before its commit' | 'after its commit';

let now: number;
let timers: { readonly at: number; readonly run: () => void }[];
/** Every note in the database, by its text: the number of writes. */
let saved: string[];
let records: Map<string, { readonly at: number; readonly done: boolean }>;
let kill: Kill | undefined;
let posts: { readonly key: string; readonly at: number }[];
let fetching: { mockRestore(): void };

const problem = (status: number, code: string, meta?: object, headers = {}): Response =>
  // As production sends a 5xx: its cause masked, which is all a page could read before.
  Response.json(
    { code, status, cause: 'the server failed while handling this request', fix: 'x', meta },
    { status, headers },
  );

function answer(key: string, text: string): Response | Promise<never> {
  const held = records.get(key);
  if (held?.done) return Response.json({ ok: true }, { headers: { [REPLAYED]: '1' } });
  if (held !== undefined) {
    return now - held.at < LEASE_MS
      ? problem(409, 'X_IDEMPOTENCY_CONFLICT', { reason: 'in-flight' })
      : problem(500, 'X_IDEMPOTENCY_REPLAYED_FAILURE', undefined, { [REPLAYED]: '1' });
  }
  const killed = kill;
  kill = undefined;
  if (killed !== 'before its commit') saved.push(text);
  records.set(key, { at: now, done: killed === undefined });
  return killed === undefined
    ? Response.json({ ok: true })
    : Promise.reject(new TypeError('fetch failed'));
}

beforeEach(() => {
  now = 0;
  timers = [];
  saved = [];
  records = new Map();
  kill = undefined;
  posts = [];
  fetching = spyOn(globalThis, 'fetch').mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    const key = new Headers(init.headers).get('idempotency-key') ?? '';
    posts.push({ key, at: now });
    return answer(key, (JSON.parse(String(init.body)) as { text: string }).text);
  }) as unknown as typeof fetch);
});

afterEach(() => {
  fetching.mockRestore();
  for (const key of ['ultimate.client', 'ultimate.outbox-locks']) {
    Reflect.deleteProperty(globalThis, Symbol.for(key));
  }
});

const note = (key: string, text: string): OutboxEntry => ({
  key,
  name: 'addNote',
  input: { text },
});

const open = (rng: () => number = () => 1): PageOutbox & RefusalKeeper =>
  localOutbox({
    local: memoryLocalStore(),
    now: () => now,
    rng,
    warn: () => undefined,
    overlays: () => undefined,
    schedule: (run, ms) => {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return () => {
        timers = timers.filter((one) => one !== timer);
      };
    },
  }) as PageOutbox & RefusalKeeper;

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Time passes and nothing else happens: no write, no reconnect, no `online`. */
async function idle(ms: number): Promise<void> {
  const until = now + ms;
  for (;;) {
    const [next] = timers.filter((one) => one.at <= until).sort((a, b) => a.at - b.at);
    if (next === undefined) break;
    timers = timers.filter((one) => one !== next);
    now = next.at;
    next.run();
    await settle();
  }
  now = until;
}

/** The kill, and what follows it by itself: no answer, then a reconnect that hears "in flight". */
async function killedWrite(when: Kill): Promise<PageOutbox & RefusalKeeper> {
  const outbox = open();
  await outbox.enqueue(note('n1', 'milk'));
  await outbox.enqueue(note('n2', 'bread'));
  kill = when;
  await outbox.replay();
  await outbox.replay();
  expect(outbox.pending().map((one) => one.key)).toEqual(['n1', 'n2']);
  return outbox;
}

describe('a write whose server was killed', () => {
  for (const when of ['before its commit', 'after its commit'] as const) {
    test(`${when}: said to be in doubt, and one write once the person has looked`, async () => {
      const outbox = await killedWrite(when);
      await idle(5 * MINUTE_MS);
      expect(outbox.pending()).toEqual([]);
      expect(outbox.refused()).toMatchObject([
        { key: 'n1', input: { text: 'milk' }, mayHaveLanded: true },
      ]);
      const landed = when === 'after its commit';
      expect(saved).toEqual(landed ? ['milk', 'bread'] : ['bread']);

      // What the flag is for. The person looks first, and sends again only what is not there.
      for (const write of outbox.refused()) {
        const { text } = write.input as { readonly text: string };
        if (!saved.includes(text)) await outbox.enqueue(note('n1-again', text));
        await outbox.dismiss(write.key);
      }
      await outbox.replay();
      expect(saved.filter((text) => text === 'milk')).toHaveLength(1);
      expect(outbox.refused()).toEqual([]);
    });
  }

  test('the doubt is still there after a reload', async () => {
    const disk = memoryLocalStore();
    const make = () =>
      localOutbox({
        local: disk,
        principal: () => null,
        now: () => now,
        warn: () => undefined,
        overlays: () => undefined,
      }) as PageOutbox & RefusalKeeper;
    const first = make();
    await first.enqueue(note('n1', 'milk'));
    kill = 'after its commit';
    await first.replay();
    now = LEASE_MS;
    await first.replay();
    const second = make();
    await second.ready;
    expect(second.refused()).toMatchObject([{ key: 'n1', mayHaveLanded: true }]);
  });

  test('a decision is not in doubt: the server said no, and nothing was saved', async () => {
    const outbox = open();
    await outbox.enqueue(note('n1', 'milk'));
    fetching.mockRestore();
    fetching = spyOn(globalThis, 'fetch').mockImplementation((async () =>
      problem(409, 'X_DB_UNIQUE_VIOLATION')) as unknown as typeof fetch);
    await outbox.replay();
    expect(outbox.refused()).toHaveLength(1);
    expect(outbox.refused()[0]).not.toHaveProperty('mayHaveLanded');
  });
});

describe('a write still running on the server', () => {
  test('is asked about again by itself, less and less often, until its lease ends', async () => {
    const outbox = await killedWrite('before its commit');
    const before = posts.length;
    await idle(10 * MINUTE_MS);
    // 15, 45 and 105 s after the reconnect: the third is past the lease, and what was behind goes.
    expect(posts.slice(before)).toEqual([
      { key: 'n1', at: 15_000 },
      { key: 'n1', at: 45_000 },
      { key: 'n1', at: 105_000 },
      { key: 'n2', at: 105_000 },
    ]);
    expect(outbox.pending()).toEqual([]);
    expect(timers).toEqual([]);
  });

  test('two pages told at one instant do not ask at one instant', async () => {
    for (const rng of [() => 0, () => 0.5]) {
      records = new Map([['n1', { at: 0, done: false }]]);
      const outbox = open(rng);
      await outbox.enqueue(note('n1', 'milk'));
      await outbox.replay();
    }
    expect(timers.map((one) => one.at)).toEqual([7_500, 11_250]);
  });

  test('a server that says it for good is asked for a day and no longer; the write is kept', async () => {
    const outbox = open();
    await outbox.enqueue(note('n1', 'milk'));
    records.set('n1', { at: Number.POSITIVE_INFINITY, done: false });
    await outbox.replay();
    await idle(3 * FAULT_PATIENCE_MS);
    expect(timers).toEqual([]);
    const last = posts.at(-1)?.at ?? 0;
    expect(last).toBeGreaterThanOrEqual(FAULT_PATIENCE_MS);
    expect(last).toBeLessThan(FAULT_PATIENCE_MS + 5 * MINUTE_MS + 1);
    expect(posts.length).toBeLessThan(300);
    expect(outbox.pending()).toHaveLength(1);
    expect(outbox.refused()).toEqual([]);
  });

  test('only that answer arms a timer: a dropped connection waits for its own signal', async () => {
    const outbox = open();
    await outbox.enqueue(note('n1', 'milk'));
    kill = 'before its commit';
    await outbox.replay();
    expect(outbox.pending()).toHaveLength(1);
    expect(timers).toEqual([]);
  });

  test('a trigger that empties the queue first leaves no timer behind', async () => {
    const outbox = await killedWrite('before its commit');
    expect(timers).toHaveLength(1);
    now = LEASE_MS;
    await outbox.replay();
    expect(outbox.pending()).toEqual([]);
    expect(timers).toEqual([]);
  });

  test('a sign-out takes the timer with the queue', async () => {
    await killedWrite('before its commit');
    expect(timers).toHaveLength(1);
    rescope('somebody-else');
    expect(timers).toEqual([]);
  });
});
