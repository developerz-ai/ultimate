// The head of the queue: every write behind it waits for it. One the server will never take leaves,
// is kept for the page with what the user made, and is said; one the server cannot take NOW stays, for
// as long as an outage lasts. Answers are real responses, read by the transport a browser uses.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { REPLAYED_HEADER } from '@ultimat3/core';
import { type LocalStore, memoryLocalStore } from './local-store-idb';
import type { RefusalKeeper } from './outbox-slot';
import { FAULT_PATIENCE_MS, REPLAYED } from './outbox-verdict';
import { localOutbox, type OutboxEntry, type PageOutbox } from './page-outbox';
import { pageRealtime } from './page-store';

type Answer = Response | 'dropped';

const HOUR_MS = 60 * 60 * 1000;
const write = (n: number): OutboxEntry => ({ key: `note:${n}`, name: 'writeNote', input: { n } });

const problem = (
  status: number,
  code: string,
  extra: { headers?: Record<string, string>; meta?: Record<string, unknown> } = {},
): Response =>
  Response.json(
    { code, status, cause: `the server said ${code}`, fix: 'x', meta: extra.meta },
    { status, headers: extra.headers ?? {} },
  );
const ok = (): Response => Response.json({ ok: true });

let sent: string[];
let answers: Map<string, () => Answer>;
let fetching: { mockRestore(): void };
let clock: number;

beforeEach(() => {
  sent = [];
  answers = new Map();
  clock = 1_000;
  fetching = spyOn(globalThis, 'fetch').mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    const key = new Headers(init.headers).get('idempotency-key') ?? '';
    // No key: the outbox asking who answers here (`outbox-send.ts`), which is no write.
    if (key !== '') sent.push(key);
    const answer = (answers.get(key) ?? ok)();
    // What a browser's `fetch` answers with no network: the outbox's input, not this test's verdict.
    return answer === 'dropped' ? Promise.reject(new TypeError('fetch failed')) : answer;
  }) as unknown as typeof fetch);
});

afterEach(() => {
  fetching.mockRestore();
  for (const key of ['ultimate.client', 'ultimate.outbox-locks', 'ultimate.realtime']) {
    Reflect.deleteProperty(globalThis, Symbol.for(key));
  }
});

interface Page {
  /** The framework's own outbox always has the refused half (`outbox-slot.ts`). */
  readonly outbox: PageOutbox & RefusalKeeper;
  readonly warned: string[];
  readonly settled: string[];
  readonly dropped: string[];
}

/** One document over `disk`: the default sender, so the wire and the headers are the real ones. */
function page(disk: LocalStore = memoryLocalStore()): Page {
  const warned: string[] = [];
  const settled: string[] = [];
  const dropped: string[] = [];
  const outbox = localOutbox({
    local: disk,
    principal: () => null,
    now: () => clock,
    warn: (error) => warned.push(error.code),
    overlays: () => ({ settle: (key) => settled.push(key), drop: (key) => dropped.push(key) }),
  }) as PageOutbox & RefusalKeeper;
  return { outbox, warned, settled, dropped };
}

const queued = async (count: number, disk?: LocalStore): Promise<Page> => {
  const opened = page(disk);
  for (let n = 1; n <= count; n += 1) await opened.outbox.enqueue(write(n));
  return opened;
};

const left = (outbox: Page['outbox']): readonly string[] => outbox.pending().map((one) => one.key);

describe('an answer that will never change', () => {
  const FINAL: readonly (readonly [string, () => Response])[] = [
    ['a duplicate row', () => problem(409, 'X_DB_UNIQUE_VIOLATION')],
    ['a state that moved on', () => problem(409, 'X_STATE_CONFLICT')],
    ["an app's own 409", () => problem(409, 'X_SEAT_TAKEN')],
    ['a failure the key replays', () => problem(500, 'X_IDEMPOTENCY_REPLAYED_FAILURE')],
    [
      'any 5xx stamped as a replay',
      () => problem(500, 'X_DB_STATEMENT_FAILED', { headers: { [REPLAYED]: '1' } }),
    ],
    [
      'any 429 stamped as a replay',
      () => problem(429, 'X_JOB_BACKLOG_FULL', { headers: { [REPLAYED]: '1' } }),
    ],
    [
      'a key that names another payload',
      () => problem(409, 'X_IDEMPOTENCY_CONFLICT', { meta: { reason: 'payload-mismatch' } }),
    ],
  ];

  for (const [what, answer] of FINAL) {
    test(`${what} leaves the head at once, is reported, and what is behind it is sent`, async () => {
      const { outbox, warned, dropped } = await queued(3);
      answers.set('note:1', answer);
      await outbox.replay();
      expect(sent).toEqual(['note:1', 'note:2', 'note:3']);
      expect(left(outbox)).toEqual([]);
      const { code, status } = (await answer().json()) as { code: string; status: number };
      const error = { code, cause: `the server said ${code}`, fix: 'x' };
      // A failure is not a "no": it may have been saved first (`page-outbox-killed-run.test.ts`).
      const doubt = status >= 500 ? { mayHaveLanded: true as const } : {};
      expect(outbox.refused()).toEqual([{ ...write(1), error, ...doubt }]);
      expect(warned).toEqual([code]);
      expect(dropped).toEqual(['note:1']);
      // And no later trigger asks for it again.
      await outbox.replay();
      expect(sent).toHaveLength(3);
    });
  }

  test('a handler that threw: the first 500 waits, the replay of it is final', async () => {
    const { outbox } = await queued(2);
    answers.set('note:1', () => problem(500, 'X_INTERNAL'));
    await outbox.replay();
    expect(left(outbox)).toEqual(['note:1', 'note:2']);
    expect(outbox.refused()).toEqual([]);
    answers.set('note:1', () => problem(500, 'X_IDEMPOTENCY_REPLAYED_FAILURE'));
    await outbox.replay();
    expect(left(outbox)).toEqual([]);
    expect(outbox.refused().map((one) => one.key)).toEqual(['note:1']);
    expect(sent).toEqual(['note:1', 'note:1', 'note:2']);
  });

  // Order: what follows a refused write still goes, in order, and the server judges each. One that
  // needed the refused write is refused in turn and reported beside it, never dropped or reordered.
  test('a later write that depended on the refused one is refused by the server, and reported', async () => {
    const { outbox } = await queued(3);
    answers.set('note:1', () => problem(409, 'X_DB_UNIQUE_VIOLATION'));
    answers.set('note:2', () => problem(404, 'X_NOT_FOUND'));
    await outbox.replay();
    expect(sent).toEqual(['note:1', 'note:2', 'note:3']);
    expect(outbox.refused().map((one) => [one.key, one.error.code])).toEqual([
      ['note:1', 'X_DB_UNIQUE_VIOLATION'],
      ['note:2', 'X_NOT_FOUND'],
    ]);
  });

  test('the replay header is spelled as the server stamps it', () => {
    expect(REPLAYED).toBe(REPLAYED_HEADER);
  });
});

describe('an answer that is only "not now"', () => {
  const NOT_NOW: readonly (readonly [string, () => Answer])[] = [
    ['a page older than the server', () => problem(409, 'X_BUILD_SKEW')],
    ["a proxy's own 409", () => new Response('<h1>conflict</h1>', { status: 409 })],
    [
      'a server that names its delay',
      () => problem(503, 'X_OVERLOADED', { headers: { 'retry-after': '5' } }),
    ],
    ['a rate limit', () => problem(429, 'X_RATE_LIMITED', { headers: { 'retry-after': '5' } })],
  ];

  for (const [what, answer] of NOT_NOW) {
    test(`${what} keeps the write at the head for as long as it lasts, then all are sent`, async () => {
      const { outbox, warned } = await queued(2);
      answers.set('note:1', answer);
      for (const at of [0, HOUR_MS, FAULT_PATIENCE_MS, 30 * FAULT_PATIENCE_MS]) {
        clock = 1_000 + at;
        await outbox.replay();
      }
      expect(sent).toEqual(['note:1', 'note:1', 'note:1', 'note:1']);
      expect(left(outbox)).toEqual(['note:1', 'note:2']);
      expect(outbox.refused()).toEqual([]);
      expect(warned).toEqual([]);
      answers.delete('note:1');
      await outbox.replay();
      expect(sent.slice(4)).toEqual(['note:1', 'note:2']);
      expect(outbox.size).toBe(0);
    });
  }
});

// Nobody of the app's said the write did not run, so it may be saved, and the server remembers its key
// for a day. `page-outbox-promise.test.ts` holds what that means against a server that does.
describe('an answer that leaves the write in doubt', () => {
  const IN_DOUBT: readonly (readonly [string, () => Answer])[] = [
    ['the first attempt still running', () => problem(409, 'X_IDEMPOTENCY_CONFLICT')],
    ['a reservation a retry took over', () => problem(409, 'X_IDEMPOTENCY_RESERVATION_LOST')],
    ["a gateway's 502", () => new Response('bad gateway', { status: 502 })],
    // A maintenance page, a sign-in wall in front of the app: it answers whoever asks, and so here.
    ["a proxy's own page, with a 200", () => new Response('<h1>back soon</h1>', { status: 200 })],
    ['no answer at all', () => 'dropped'],
  ];

  for (const [what, answer] of IN_DOUBT) {
    // was: '<what> keeps the write at the head for as long as it lasts, then all are sent'
    test(`${what} keeps the write at the head for a day; then it is reported, never sent again`, async () => {
      const { outbox } = await queued(2);
      answers.set('note:1', answer);
      answers.set('', answer);
      for (const at of [0, HOUR_MS, 21 * HOUR_MS]) {
        clock = 1_000 + at;
        await outbox.replay();
      }
      expect(sent).toEqual(['note:1', 'note:1', 'note:1']);
      expect(left(outbox)).toEqual(['note:1', 'note:2']);
      expect(outbox.refused()).toEqual([]);
      clock = 1_000 + FAULT_PATIENCE_MS;
      await outbox.replay();
      expect(sent.slice(3)).toEqual(['note:2']);
      expect(outbox.refused()).toMatchObject([{ key: 'note:1', mayHaveLanded: true }]);
    });
  }
});

describe('a 5xx nobody has explained', () => {
  for (const [status, code] of [
    [500, 'X_DB_UNAVAILABLE'],
    [503, 'X_DRAINING'],
    [504, 'X_TIMEOUT'],
  ] as const) {
    test(`${status} ${code} for a whole night of triggers costs no write`, async () => {
      const { outbox } = await queued(3);
      answers.set('note:1', () => problem(status, code));
      for (let minute = 0; minute < 12 * 60; minute += 5) {
        clock = 1_000 + minute * 60_000;
        await outbox.replay();
      }
      expect(outbox.refused()).toEqual([]);
      answers.delete('note:1');
      await outbox.replay();
      expect(sent.slice(-3)).toEqual(['note:1', 'note:2', 'note:3']);
      expect(outbox.size).toBe(0);
    });
  }

  // The bound is the server's own memory of the key: past it a replay would RUN the write again.
  test('is given up on once the server has forgotten the key, across a reload, and reported', async () => {
    const disk = memoryLocalStore();
    const first = await queued(2, disk);
    answers.set('note:1', () => problem(500, 'X_DB_STATEMENT_FAILED'));
    await first.outbox.replay();
    // The last ask must reach the server while it knows the key, by a clock that may be off.
    clock = 1_000 + FAULT_PATIENCE_MS - 2 * HOUR_MS - 1;
    const second = page(disk);
    await second.outbox.replay();
    expect(left(second.outbox)).toEqual(['note:1', 'note:2']);
    clock += 1;
    const third = page(disk);
    await third.outbox.replay();
    expect(left(third.outbox)).toEqual([]);
    // Not asked again, so not the server's answer of now: that nobody knows, and what was said last.
    const [told] = third.outbox.refused();
    expect(told).toMatchObject({ key: 'note:1', mayHaveLanded: true });
    expect(told?.error.code).toBe('X_CLIENT_TRANSPORT_FAILED');
    expect(told?.error.cause).toContain('X_DB_STATEMENT_FAILED');
    expect(third.warned).toEqual(['X_CLIENT_TRANSPORT_FAILED']);
    expect(sent.at(-1)).toBe('note:2');
  });

  test('a write that waited offline for a week is not judged by its age: the first fault is day one', async () => {
    const { outbox } = await queued(1);
    clock += 7 * FAULT_PATIENCE_MS;
    answers.set('note:1', () => problem(500, 'X_DB_STATEMENT_FAILED'));
    await outbox.replay();
    expect(left(outbox)).toEqual(['note:1']);
  });
});

describe('an answer that cannot be shown again', () => {
  test('is a write that LANDED: it leaves the queue as sent, never as refused', async () => {
    const { outbox, settled, dropped } = await queued(2);
    answers.set('note:1', () => problem(409, 'X_IDEMPOTENT_REPLAY_REDACTED'));
    const report = await outbox.replay();
    expect(report.sent).toBe(2);
    expect(outbox.refused()).toEqual([]);
    expect(settled).toEqual(['note:1', 'note:2']);
    expect(dropped).toEqual([]);
  });
});

describe('what the page is told', () => {
  test('a refused write is still there after a reload, and gone once dismissed', async () => {
    const disk = memoryLocalStore();
    const first = await queued(1, disk);
    answers.set('note:1', () => problem(409, 'X_STATE_CONFLICT'));
    await first.outbox.replay();

    const next = page(disk);
    await next.outbox.ready;
    expect(next.outbox.size).toBe(0);
    expect(next.outbox.refused()).toMatchObject([{ key: 'note:1', input: { n: 1 } }]);
    let told = 0;
    next.outbox.subscribe(() => {
      told += 1;
    });
    await next.outbox.dismiss('note:1');
    expect(told).toBe(1);
    expect(next.outbox.refused()).toEqual([]);

    const last = page(disk);
    await last.outbox.ready;
    expect(last.outbox.refused()).toEqual([]);
  });

  test('only a refused write can be dismissed: one still to send is untouched', async () => {
    const { outbox } = await queued(1);
    await outbox.dismiss('note:1');
    await outbox.dismiss('note:none');
    expect(left(outbox)).toEqual(['note:1']);
  });

  test('the count of refused writes a page renders counts this one too', async () => {
    const { writes } = pageRealtime();
    let heard = 0;
    writes.listeners.add(() => {
      heard += 1;
    });
    const { outbox } = await queued(1);
    answers.set('note:1', () => problem(409, 'X_STATE_CONFLICT'));
    await outbox.replay();
    expect(writes.failed).toBe(1);
    expect(heard).toBe(1);
  });
});
