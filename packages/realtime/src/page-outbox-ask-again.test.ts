// A queued write nobody has decided is asked about again by the page itself: the socket is up, the
// page is online, and no other trigger is coming. A rate limit used to hold everything behind it until
// the person made another write or reloaded. Time, timers and the server are all played here.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { rescope } from '@ultimat3/core/page';
import { type LocalStore, memoryLocalStore } from './local-store-idb';
import type { RefusalKeeper } from './outbox-slot';
import { FAULT_PATIENCE_MS } from './outbox-verdict';
import { localOutbox, type OutboxEntry, type PageOutbox } from './page-outbox';

const MINUTE_MS = 60_000;

let now: number;
let who: string;
let timers: { readonly at: number; readonly run: () => void }[];
let posts: { readonly key: string; readonly at: number }[];
/** What the server says to one POST. */
let answer: (key: string) => Response | Promise<never>;
let fetching: { mockRestore(): void };

const saved = (): Response => Response.json({ ok: true });
const dropped = (): Promise<never> => Promise.reject(new TypeError('fetch failed'));
const problem = (status: number, code: string, headers = {}): Response =>
  Response.json({ code, status, cause: 'c', fix: 'x' }, { status, headers });

beforeEach(() => {
  now = 0;
  who = 'u1';
  timers = [];
  posts = [];
  answer = saved;
  fetching = spyOn(globalThis, 'fetch').mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    const key = new Headers(init.headers).get('idempotency-key') ?? '';
    posts.push({ key, at: now });
    return answer(key);
  }) as unknown as typeof fetch);
});

const navigatorOf = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

afterEach(() => {
  fetching.mockRestore();
  for (const key of ['ultimate.client', 'ultimate.outbox-locks']) {
    Reflect.deleteProperty(globalThis, Symbol.for(key));
  }
  if (navigatorOf !== undefined) Object.defineProperty(globalThis, 'navigator', navigatorOf);
});

const note = (key: string): OutboxEntry => ({ key, name: 'addNote', input: { text: key } });

let disk: LocalStore;

const open = (local: LocalStore): PageOutbox & RefusalKeeper =>
  localOutbox({
    local,
    principal: () => who,
    now: () => now,
    rng: () => 1,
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

async function queued(count: number): Promise<PageOutbox & RefusalKeeper> {
  disk = memoryLocalStore();
  const outbox = open(disk);
  for (let n = 1; n <= count; n += 1) await outbox.enqueue(note(`n${n}`));
  return outbox;
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Time passes and nothing else happens: no write, no reconnect, no `online`. */
async function idle(ms: number): Promise<void> {
  const until = now + ms;
  for (;;) {
    const [next] = timers.filter((one) => one.at <= until).sort((a, b) => a.at - b.at);
    if (next === undefined) break;
    timers = timers.filter((one) => one !== next);
    now = Math.max(now, next.at);
    next.run();
    await settle();
  }
  now = until;
}

const times = (): readonly number[] => posts.map((one) => one.at);

describe('a write nobody decided is asked about again, with no other trigger', () => {
  test('more writes than the rate limit allows: all of them land, in order, none too early', async () => {
    const outbox = await queued(5);
    let opened = 0;
    let used = 0;
    let early = 0;
    let limitedUntil = 0;
    answer = () => {
      if (now < limitedUntil) early += 1;
      if (now - opened >= MINUTE_MS) [opened, used] = [now, 0];
      used += 1;
      if (used <= 2) return saved();
      limitedUntil = opened + MINUTE_MS;
      return problem(429, 'X_RATE_LIMITED', {
        'retry-after': String((limitedUntil - now) / 1_000),
      });
    };
    await outbox.replay();
    expect(outbox.size).toBe(3);
    await idle(5 * MINUTE_MS);
    expect(outbox.pending()).toEqual([]);
    expect(posts.map((one) => one.key)).toEqual(['n1', 'n2', 'n3', 'n3', 'n4', 'n5', 'n5']);
    expect(early).toBe(0);
    expect(timers).toEqual([]);
  });

  test('a rate limit that names no delay, and a dropped connection: less and less often', async () => {
    for (const refuse of [() => problem(429, 'X_RATE_LIMITED'), dropped]) {
      now = 0;
      posts = [];
      timers = [];
      answer = refuse;
      const outbox = await queued(3);
      await outbox.replay();
      await idle(4 * MINUTE_MS);
      // One timer and one POST each time, whatever the number of writes behind the first.
      expect(posts.every((one) => one.key === 'n1')).toBe(true);
      expect(times()).toEqual([0, 15_000, 45_000, 105_000, 225_000]);
      expect(timers).toHaveLength(1);
      answer = saved;
      await idle(5 * MINUTE_MS);
      expect(outbox.pending()).toEqual([]);
      expect(timers).toEqual([]);
    }
  });

  test('other triggers ask at once and never add a timer, nor lengthen the wait', async () => {
    const outbox = await queued(2);
    answer = dropped;
    for (let n = 0; n < 4; n += 1) await outbox.replay();
    expect(timers.map((one) => one.at)).toEqual([15_000]);
  });

  test('a delay no server means is a day, never a timer that overflows and asks at once', async () => {
    const outbox = await queued(1);
    answer = () => problem(503, 'X_OVERLOADED', { 'retry-after': '999999999999' });
    await outbox.replay();
    expect(timers).toHaveLength(1);
    expect(timers[0]?.at).toBe(FAULT_PATIENCE_MS + 15_000);
  });

  test("a fault that lasts a day is the server's last word, with no trigger needed to say so", async () => {
    const outbox = await queued(2);
    answer = (key) => (key === 'n1' ? problem(500, 'X_INTERNAL') : saved());
    await outbox.replay();
    // Two hours before the server forgets the key: a clock may be off (`outbox-verdict.ts`).
    await idle(FAULT_PATIENCE_MS - 126 * MINUTE_MS);
    expect(outbox.size).toBe(2);
    await idle(12 * MINUTE_MS);
    expect(outbox.refused()).toMatchObject([{ key: 'n1', mayHaveLanded: true }]);
    expect(outbox.pending()).toEqual([]);
    expect(timers).toEqual([]);
  });

  test('a key used again days later starts from the first wait, not from the old one', async () => {
    const outbox = await queued(1);
    answer = dropped;
    await outbox.replay();
    answer = saved;
    await idle(3 * FAULT_PATIENCE_MS);
    expect(outbox.pending()).toEqual([]);
    await outbox.enqueue(note('n1'));
    answer = dropped;
    await outbox.replay();
    expect(timers.map((one) => one.at - now)).toEqual([15_000]);
  });
});

describe('a wait is time waited, never the clock', () => {
  const limited = (): Response => problem(429, 'X_RATE_LIMITED');

  test('an answer that never changes is asked for a day and no longer; the write is kept', async () => {
    const outbox = await queued(1);
    answer = limited;
    await outbox.replay();
    await idle(3 * FAULT_PATIENCE_MS);
    expect(timers).toEqual([]);
    expect(times().at(-1)).toBeGreaterThanOrEqual(FAULT_PATIENCE_MS);
    expect(times().at(-1)).toBeLessThan(FAULT_PATIENCE_MS + 6 * MINUTE_MS);
    expect(outbox.size).toBe(1);
    expect(outbox.refused()).toEqual([]);
  });

  test('a lid closed for more than a day: the first ask after it fails, and the page goes on asking', async () => {
    const outbox = await queued(1);
    answer = limited;
    await outbox.replay();
    now += 25 * 60 * MINUTE_MS;
    await idle(MINUTE_MS);
    expect(posts.length).toBeGreaterThan(1);
    answer = saved;
    await idle(5 * MINUTE_MS);
    expect(outbox.size).toBe(0);
  });

  test('a clock set back by hours: the wait another tab reads off the disk is no longer than it was', async () => {
    const outbox = await queued(1);
    answer = () => problem(429, 'X_RATE_LIMITED', { 'retry-after': '60' });
    await outbox.replay();
    timers = [];
    now -= 5 * 60 * MINUTE_MS;
    const other = open(disk);
    await other.refresh();
    expect(timers.map((one) => one.at - now)).toEqual([75_000]);
  });
});

describe('a write no asking can help arms nothing', () => {
  test('a new build waits for the reload, an absent owner for the sign-in', async () => {
    for (const refusal of [
      () => problem(409, 'X_BUILD_SKEW'),
      () => problem(409, 'X_REPLAY_PRINCIPAL_MISMATCH'),
      () => problem(401, 'X_UNAUTHENTICATED'),
    ]) {
      const outbox = await queued(1);
      answer = refusal;
      await outbox.replay();
      expect(outbox.size).toBe(1);
      expect(timers).toEqual([]);
    }
  });

  test('a principal who left while it was on the wire takes the asking along', async () => {
    const outbox = await queued(1);
    answer = () => {
      who = 'somebody-else';
      rescope(who);
      return dropped();
    };
    await outbox.replay();
    expect(posts).toHaveLength(1);
    expect(timers).toEqual([]);
  });

  test('a browser that says it is offline: `online` asks, at the send and at the timer', async () => {
    const navigator = { onLine: true };
    Object.defineProperty(globalThis, 'navigator', { value: navigator, configurable: true });
    const outbox = await queued(1);
    answer = () => {
      navigator.onLine = false;
      return dropped();
    };
    await outbox.replay();
    expect(timers).toEqual([]);

    navigator.onLine = true;
    answer = dropped;
    await outbox.replay();
    expect(timers).toHaveLength(1);
    const asked = posts.length;
    navigator.onLine = false;
    await idle(10 * MINUTE_MS);
    expect(posts).toHaveLength(asked);
    expect(timers).toEqual([]);
    expect(outbox.size).toBe(1);
  });
});
