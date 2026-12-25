// A waiting write is asked about by whichever tab is still open. The timer lived in the one tab whose
// pass was refused, and only while that pass had gone well: the tab closed, or one disk read failed, and
// the write sat there until somebody wrote again. Tabs, time, the disk and the server are played here.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { rescope } from '@ultimat3/core/page';
import { type LocalStore, memoryLocalStore } from './local-store-idb';
import type { RefusalKeeper } from './outbox-slot';
import type { OutboxTabs } from './outbox-tabs';
import { localOutbox, type OutboxEntry, type PageOutbox } from './page-outbox';

const MINUTE_MS = 60_000;
/** The first wait at its longest (`rng: 1`), which the page doubles. */
const FIRST_WAIT_MS = 15_000;

interface Tab {
  readonly outbox: PageOutbox & RefusalKeeper;
  /** Gone, as a browser takes a tab: its timers never fire and nobody hears it. */
  close(): void;
  timers(): readonly number[];
}

let now: number;
let timers: { readonly at: number; readonly run: () => void; readonly tab: number }[];
let posts: { readonly key: string; readonly at: number }[];
let answer: (key: string) => Response | Promise<Response>;
let fetching: { mockRestore(): void };
/** The Web Lock, and what the browser does with the one a closed tab held. */
let letGo: () => void;

const saved = (): Response => Response.json({ ok: true });
const dropped = (): Promise<never> => Promise.reject(new TypeError('fetch failed'));
const silent = (): Promise<never> => new Promise(() => undefined);
const problem = (status: number, code: string, headers = {}): Response =>
  Response.json({ code, status, cause: 'c', fix: 'x' }, { status, headers });

const navigatorOf = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
let navigator: { onLine: boolean; readonly locks: unknown };

/** One holder at a time, in the order asked. */
function webLocks() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request: <T>(_name: string, work: () => Promise<T>): Promise<T> => {
      const turn = tail.then(() => {
        const gone = new Promise<never>((_resolve, reject) => {
          letGo = () => reject(new DOMException('the tab closed', 'AbortError'));
        });
        return Promise.race([work(), gone]);
      });
      tail = turn.catch(() => undefined);
      return turn;
    },
  };
}

beforeEach(() => {
  now = 0;
  timers = [];
  posts = [];
  answer = saved;
  letGo = () => undefined;
  navigator = { onLine: true, locks: webLocks() };
  Object.defineProperty(globalThis, 'navigator', { value: navigator, configurable: true });
  fetching = spyOn(globalThis, 'fetch').mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    const key = new Headers(init.headers).get('idempotency-key') ?? '';
    posts.push({ key, at: now });
    return answer(key);
  }) as unknown as typeof fetch);
});

afterEach(() => {
  fetching.mockRestore();
  Reflect.deleteProperty(globalThis, Symbol.for('ultimate.client'));
  if (navigatorOf !== undefined) Object.defineProperty(globalThis, 'navigator', navigatorOf);
});

/** A browser: one disk, and tabs that hear each other. `disk` is what a tab reads instead of it. */
function browser() {
  const local = memoryLocalStore();
  const heard = new Map<number, (scope: string | null) => void>();
  let opened = 0;
  return {
    local,
    async tab(disk: LocalStore = local): Promise<Tab> {
      opened += 1;
      const me = opened;
      const tabs = (hear: (scope: string | null) => void): OutboxTabs => {
        heard.set(me, hear);
        return {
          announce: (scope) => {
            for (const [other, listener] of heard) if (other !== me) listener(scope);
          },
          stop: () => undefined,
        };
      };
      const outbox = localOutbox({
        local: disk,
        principal: () => 'u1',
        now: () => now,
        rng: () => 1,
        warn: () => undefined,
        overlays: () => undefined,
        tabs,
        schedule: (run, ms) => {
          const timer = { at: now + ms, run, tab: me };
          if (heard.has(me)) timers.push(timer);
          return () => {
            timers = timers.filter((one) => one !== timer);
          };
        },
      }) as PageOutbox & RefusalKeeper;
      await outbox.ready;
      return {
        outbox,
        close: () => {
          heard.delete(me);
          timers = timers.filter((one) => one.tab !== me);
          letGo();
        },
        timers: () => timers.filter((one) => one.tab === me).map((one) => one.at),
      };
    },
  };
}

/** `store`, whose next read of the queue fails while `failing()` says so. */
function flaky(store: LocalStore, failing: () => boolean): LocalStore {
  return {
    kind: store.kind,
    rows: (scope) => store.rows(scope),
    write: (scope, puts, deletes) => store.write(scope, puts, deletes),
    queue: (scope) =>
      failing()
        ? Promise.reject(new DOMException('the read was refused', 'UnknownError'))
        : store.queue(scope),
    writeQueue: (scope, change) => store.writeQueue(scope, change),
    wipe: (scope) => store.wipe(scope),
    wipeOthers: (keep) => store.wipeOthers(keep),
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Time passes and nothing else happens: no write, no reconnect, no `online`. */
async function idle(ms: number): Promise<void> {
  const until = now + ms;
  await settle();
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

const note = (key: string): OutboxEntry => ({ key, name: 'addNote', input: { text: key } });
const keys = (): readonly string[] => posts.map((one) => one.key);

describe('the tab that was asking is gone, and another one is open', () => {
  test('the other one asks, and never before the delay the server stated', async () => {
    const { tab } = browser();
    const [a, b] = [await tab(), await tab()];
    await a.outbox.enqueue(note('n1'));
    answer = () => problem(429, 'X_RATE_LIMITED', { 'retry-after': '120' });
    await a.outbox.replay();
    a.close();
    answer = saved;
    await idle(60 * MINUTE_MS);
    expect(keys()).toEqual(['n1', 'n1']);
    expect(posts[1]?.at).toBe(2 * MINUTE_MS + FIRST_WAIT_MS);
    expect(b.outbox.size).toBe(0);
    expect(timers).toEqual([]);
  });

  test('it closed with the write on the wire', async () => {
    const { tab } = browser();
    const [a, b] = [await tab(), await tab()];
    await a.outbox.enqueue(note('n1'));
    answer = silent;
    void a.outbox.replay().catch(() => undefined);
    await settle();
    expect(posts).toHaveLength(1);
    a.close();
    answer = saved;
    await idle(MINUTE_MS);
    expect(keys()).toEqual(['n1', 'n1']);
    expect(b.outbox.size).toBe(0);
  });

  test('it closed after the first of two: the second one is sent too', async () => {
    const { tab } = browser();
    const [a, b] = [await tab(), await tab()];
    await a.outbox.enqueue(note('n1'));
    await a.outbox.enqueue(note('n2'));
    // A long wait on the first, which both tabs know of, and which then lands: the second must not
    // sit that wait out.
    answer = () => problem(503, 'X_OVERLOADED', { 'retry-after': '3600' });
    await a.outbox.replay();
    await idle(MINUTE_MS);
    expect(b.timers()).toEqual([60 * MINUTE_MS + FIRST_WAIT_MS]);
    answer = (key) => (key === 'n1' ? saved() : silent());
    void a.outbox.replay().catch(() => undefined);
    await settle();
    a.close();
    answer = saved;
    await idle(MINUTE_MS);
    expect(keys()).toEqual(['n1', 'n1', 'n2', 'n2']);
    expect(b.outbox.size).toBe(0);
  });

  test('its news could not be read: this tab reads again and sends the write', async () => {
    const { local, tab } = browser();
    let refuse = false;
    const [a, b] = [await tab(), await tab(flaky(local, () => refuse))];
    refuse = true;
    await a.outbox.enqueue(note('n1'));
    await settle();
    expect(b.outbox.size).toBe(0);
    a.close();
    refuse = false;
    await idle(MINUTE_MS);
    expect(keys()).toEqual(['n1']);
    expect(timers).toEqual([]);
  });

  test("an old build's tab cannot send it, and the new build's asks by itself", async () => {
    const { tab } = browser();
    const [old, fresh] = [await tab(), await tab()];
    await old.outbox.enqueue(note('n1'));
    answer = () => problem(409, 'X_BUILD_SKEW');
    await old.outbox.replay();
    expect(old.timers()).toEqual([]);
    answer = saved;
    await idle(MINUTE_MS);
    expect(keys()).toEqual(['n1', 'n1']);
    expect([old.outbox.size, fresh.outbox.size]).toEqual([0, 0]);
  });
});

describe('a pass that ended badly leaves nobody waiting', () => {
  test('one disk read fails as the timer fires', async () => {
    const { local, tab } = browser();
    let refuse = false;
    const { outbox } = await tab(flaky(local, () => refuse));
    await outbox.enqueue(note('n1'));
    answer = dropped;
    await outbox.replay();
    answer = saved;
    refuse = true;
    await idle(FIRST_WAIT_MS);
    expect(posts).toHaveLength(1);
    refuse = false;
    await idle(MINUTE_MS);
    expect(posts).toHaveLength(2);
    expect(outbox.size).toBe(0);
  });

  test('a disk that never answers again is asked less and less often, never in a loop', async () => {
    const { local, tab } = browser();
    let reads = 0;
    let refuse = false;
    const { outbox } = await tab(
      flaky(local, () => {
        reads += 1;
        return refuse;
      }),
    );
    await outbox.enqueue(note('n1'));
    answer = dropped;
    await outbox.replay();
    refuse = true;
    reads = 0;
    await idle(60 * MINUTE_MS);
    expect(reads).toBeLessThan(20);
    expect(timers).toHaveLength(1);
  });

  test('`online` fires after the verdict and before the pass has ended', async () => {
    const { local, tab } = browser();
    let written: (() => void) | undefined;
    const disk: LocalStore = {
      ...flaky(local, () => false),
      writeQueue: async (scope, change) => {
        await local.writeQueue(scope, change);
        written?.();
      },
    };
    const { outbox } = await tab(disk);
    await outbox.enqueue(note('n1'));
    const back = (): void => {
      written = undefined;
      navigator.onLine = true;
      answer = saved;
      void outbox.replay().catch(() => undefined);
    };
    answer = () => {
      navigator.onLine = false;
      written = back;
      return dropped();
    };
    await outbox.replay();
    await idle(MINUTE_MS);
    expect(posts).toHaveLength(2);
    expect(outbox.size).toBe(0);
  });

  test('a write queued with nothing to send it is asked about, like any other', async () => {
    const { tab } = browser();
    const { outbox } = await tab();
    await outbox.enqueue(note('n1'));
    await idle(MINUTE_MS);
    expect(posts).toEqual([{ key: 'n1', at: FIRST_WAIT_MS }]);
    expect(timers).toEqual([]);
  });
});

describe('what is written meanwhile', () => {
  test('puts nothing off: the first write is asked about when it was going to be', async () => {
    const { tab } = browser();
    const { outbox } = await tab();
    await outbox.enqueue(note('n1'));
    await idle(10_000);
    await outbox.enqueue(note('n2'));
    await idle(MINUTE_MS);
    expect(posts).toEqual([
      { key: 'n1', at: FIRST_WAIT_MS },
      { key: 'n2', at: FIRST_WAIT_MS },
    ]);
  });
});

describe('a POST nobody ever answers', () => {
  test('is given up on, and asked about again under its key: every tab waited behind it', async () => {
    const { tab } = browser();
    const [a, b] = [await tab(), await tab()];
    await a.outbox.enqueue(note('n1'));
    let late: (response: Response) => void = () => undefined;
    answer = () =>
      new Promise((resolve) => {
        late = resolve;
      });
    const pass = a.outbox.replay();
    await settle();
    // Still running on the server, as far as anybody knows: the second ask is told so, and waits.
    answer = () => (now < 2 * MINUTE_MS ? problem(409, 'X_IDEMPOTENCY_CONFLICT') : saved());
    await idle(MINUTE_MS);
    expect(await pass).toMatchObject({ sent: 0, stoppedAt: 'n1' });
    // Its answer after all: too late to say anything about a pass that is over.
    late(saved());
    await settle();
    expect(a.outbox.size).toBe(1);
    await idle(5 * MINUTE_MS);
    expect([a.outbox.size, b.outbox.size]).toEqual([0, 0]);
    expect(new Set(keys())).toEqual(new Set(['n1']));
    expect(timers).toEqual([]);
  });
});

describe('many tabs are one client to the server', () => {
  test('five of them ask no more often than one', async () => {
    const asked: number[][] = [];
    for (const count of [1, 5]) {
      now = 0;
      posts = [];
      timers = [];
      answer = () => problem(429, 'X_RATE_LIMITED', { 'retry-after': '1' });
      const { tab } = browser();
      const open: Tab[] = [];
      for (let n = 0; n < count; n += 1) open.push(await tab());
      await open[0]?.outbox.enqueue(note('n1'));
      await open[0]?.outbox.replay();
      await idle(60 * MINUTE_MS);
      asked.push(posts.map((one) => one.at));
      answer = saved;
      await idle(10 * MINUTE_MS);
      expect(open.map((one) => one.outbox.size)).toEqual(open.map(() => 0));
      expect(timers).toEqual([]);
    }
    expect(asked[1]).toEqual(asked[0] ?? []);
  });

  test('a principal who leaves takes the asking of this tab along', async () => {
    const { tab } = browser();
    const { outbox, timers: armed } = await tab();
    await outbox.enqueue(note('n1'));
    expect(armed()).toHaveLength(1);
    rescope('somebody-else');
    expect(armed()).toEqual([]);
  });
});
