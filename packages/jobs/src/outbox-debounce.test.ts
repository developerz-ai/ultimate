// Debounce (`onConflict: 'replace'`) and expiry (`expiresAt`) enqueued INSIDE a transaction: the
// staged row carries both, and the relay publishes such a row through the single-row enqueue —
// `enqueueMany` refuses either — while the plain rows around it keep batching, in staged order.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { FrozenClock } from '@ultimat3/core';
import { frozenClock } from '@ultimat3/core';
import type { Tx } from '@ultimat3/entity';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import type { EnqueueRequest, JobDriver, JobRecord } from './driver';
import type { MemoryJobDriver } from './driver-memory';
import { memoryJobDriver } from './driver-memory';
import type { JobHandle } from './job';
import { job, resetJobs } from './job';
import type { MemoryOutboxStore } from './outbox';
import { memoryOutboxStore, outboxJobsFacade, resetJobsFacade, setJobsFacade } from './outbox';
import { outboxRelay } from './outbox-relay';

interface Ping {
  readonly n: number;
  readonly v?: number;
}

const passthrough: StandardSchemaV1<unknown, Ping> = {
  '~standard': {
    version: 1,
    vendor: 'ultimate-test',
    validate: (value) => ({ value: value as Ping }),
  },
};

let clock: FrozenClock;
let driver: MemoryJobDriver;
let store: MemoryOutboxStore;
let ping: JobHandle<Ping>;
let txs = 0;

beforeEach(() => {
  resetJobs();
  clock = frozenClock('2026-11-12T09:00:00.000Z');
  driver = memoryJobDriver({ clock });
  store = memoryOutboxStore({ clock });
  ping = job<Ping>({
    tenant: 'none',
    name: 'ping',
    queue: 'pings',
    input: passthrough,
    idempotencyKey: ({ n }) => `ping:${n}`,
    retry: { attempts: 1, jitter: 'none' },
    run: () => Promise.resolve(),
  });
});

afterEach(() => {
  resetJobsFacade();
});

/** Run `body` with a transaction open on the facade, then commit it the way the tx runner does. */
async function inTx(body: () => Promise<unknown>, over: JobDriver = driver): Promise<void> {
  txs += 1;
  const tx = { id: `tx-${txs}`, onRollback: () => undefined } as Tx;
  setJobsFacade(outboxJobsFacade({ store, driver: over, clock }, () => tx));
  await body();
  await store.commit(tx);
}

const claim = (onExhausted?: (rows: readonly JobRecord[]) => void) =>
  driver.claim({
    queues: ['pings'],
    limit: 10,
    visibilityTimeoutMs: 30_000,
    workerId: 'w',
    ...(onExhausted === undefined ? {} : { onExhausted }),
  });

describe('a staged enqueue carries onConflict and expiresAt', () => {
  test('the facade stages them instead of refusing them', async () => {
    const expiresAt = clock.now().getTime() + 60_000;
    await inTx(() => ping.enqueue({ n: 1 }, { onConflict: 'replace', expiresAt }));
    const [row] = await store.claim(10);
    expect(row).toMatchObject({ onConflict: 'replace', expiresAt });
  });

  test("a plain one carries neither, and 'dedupe' is the default, not a field", async () => {
    await inTx(() => ping.enqueue({ n: 1 }, { onConflict: 'dedupe' }));
    const [row] = await store.claim(10);
    expect(row === undefined ? [] : Object.keys(row)).not.toContain('onConflict');
    expect(row === undefined ? [] : Object.keys(row)).not.toContain('expiresAt');
  });

  test('an expiresAt that is no instant is refused at stage, in the caller', async () => {
    await expect(inTx(() => ping.enqueue({ n: 1 }, { expiresAt: Number.NaN }))).rejects.toThrow(
      'expiresAt',
    );
    expect(await store.pendingCount()).toBe(0);
  });
});

describe('the relay publishes a debounced or expiring row through the single enqueue', () => {
  test('two transactions debouncing one key leave one waiting job with the latest input', async () => {
    const later = clock.now().getTime() + 5_000;
    await inTx(() => ping.enqueue({ n: 1, v: 1 }, { runAt: later, onConflict: 'replace' }));
    await inTx(() => ping.enqueue({ n: 1, v: 2 }, { runAt: later, onConflict: 'replace' }));
    const relay = outboxRelay({ store, driver, clock, drainOnShutdown: false });
    expect(await relay.tick()).toBe(2);
    clock.advance(5_000);
    const taken = await claim();
    expect(taken.map((row) => row.input)).toEqual([{ n: 1, v: 2 }]);
  });

  test('a published row past its expiresAt is settled expired by the claim, never run', async () => {
    const expiresAt = clock.now().getTime() + 1_000;
    await inTx(() => ping.enqueue({ n: 1 }, { expiresAt }));
    await outboxRelay({ store, driver, clock, drainOnShutdown: false }).tick();
    clock.advance(2_000);
    const buried: (string | undefined)[] = [];
    expect(await claim((rows) => buried.push(...rows.map((row) => row.lastError)))).toEqual([]);
    expect(buried).toEqual(['expired']);
  });

  test('plain rows keep batching around it, and the batch publishes in staged order', async () => {
    const calls: string[] = [];
    const recording: JobDriver = {
      ...driver,
      enqueue: (request: EnqueueRequest) => {
        calls.push(`one:${request.idempotencyKey}`);
        return driver.enqueue(request);
      },
      enqueueMany: (requests: readonly EnqueueRequest[]) => {
        calls.push(`many:${requests.map((each) => each.idempotencyKey).join(',')}`);
        return driver.enqueueMany(requests);
      },
    };
    await inTx(async () => {
      await ping.enqueue({ n: 1 });
      await ping.enqueue({ n: 2 });
      await ping.enqueue({ n: 3 }, { onConflict: 'replace' });
      await ping.enqueue({ n: 4 });
      await ping.enqueue({ n: 5 }, { expiresAt: clock.now().getTime() + 60_000 });
    }, recording);
    const relay = outboxRelay({ store, driver: recording, clock, drainOnShutdown: false });
    expect(await relay.tick()).toBe(5);
    expect(calls).toEqual(['many:ping:1,ping:2', 'one:ping:3', 'many:ping:4', 'one:ping:5']);
    expect(await store.pendingCount()).toBe(0);
  });
});

describe('a debounced row the relay publishes twice', () => {
  test('a replace whose mark failed, published again after its holder ran, starts no stale run', async () => {
    const later = clock.now().getTime() + 5_000;
    setJobsFacade(outboxJobsFacade({ store, driver, clock }, () => undefined));
    const holder = await ping.enqueue({ n: 1, v: 0 }, { runAt: later });
    await inTx(() => ping.enqueue({ n: 1, v: 1 }, { runAt: later, onConflict: 'replace' }));
    let marks = 0;
    // The relay's process dies between the publish and the mark: the replace has landed, the row
    // is still unpublished as far as the outbox knows.
    const crashing: MemoryOutboxStore = {
      ...store,
      markPublished: (id, at, claimant) => {
        marks += 1;
        return marks === 1
          ? Promise.reject(new TypeError('connection reset'))
          : store.markPublished(id, at, claimant);
      },
    };
    const relay = outboxRelay({ store: crashing, driver, clock, drainOnShutdown: false });
    expect(await relay.tick()).toBe(0);
    clock.advance(5_000);
    const [ran] = await claim();
    expect([ran?.id, ran?.input]).toEqual([holder.id, { n: 1, v: 1 }]);
    if (ran === undefined) return expect.unreachable('the debounced holder was claimable');
    expect(await driver.ack(ran.id, { workerId: 'w', claim: ran.claim })).toBe(true);
    // The repeat: the input it carries already ran.
    expect(await relay.tick()).toBe(1);
    expect(await claim()).toEqual([]);
  });
});

describe('a debounce says whether its job compensates, read off the declaration', () => {
  const requests: EnqueueRequest[] = [];
  const recording = (): JobDriver => ({
    ...driver,
    enqueue: (request) => {
      requests.push(request);
      return driver.enqueue(request);
    },
  });
  const saga = () =>
    job<Ping>({
      tenant: 'none',
      name: 'saga',
      queue: 'pings',
      input: passthrough,
      idempotencyKey: ({ n }) => `saga:${n}`,
      retry: { attempts: 1, jitter: 'none' },
      compensates: true,
      run: () => Promise.resolve(),
    });

  beforeEach(() => {
    requests.length = 0;
  });

  test('sent directly: only a debounce of a job that does carries it', async () => {
    const checkout = saga();
    setJobsFacade(outboxJobsFacade({ store, driver: recording(), clock }, () => undefined));
    await checkout.enqueue({ n: 1 }, { onConflict: 'replace' });
    await checkout.enqueue({ n: 2 });
    await ping.enqueue({ n: 3 }, { onConflict: 'replace' });
    expect(requests.map((request) => request.compensates)).toEqual([true, undefined, undefined]);
  });

  test('published by the relay: the registry answers, and an unknown job is taken to', async () => {
    const checkout = saga();
    await inTx(async () => {
      await checkout.enqueue({ n: 1 }, { onConflict: 'replace' });
      await ping.enqueue({ n: 2 }, { onConflict: 'replace' });
      await ping.enqueue({ n: 3 }, { expiresAt: clock.now().getTime() + 60_000 });
    });
    const relay = outboxRelay({ store, driver: recording(), clock, drainOnShutdown: false });
    expect(await relay.tick()).toBe(3);
    // This process declares no such job any more: the safe reading, never a run cut short.
    await inTx(() => checkout.enqueue({ n: 4 }, { onConflict: 'replace' }));
    resetJobs();
    expect(await relay.tick()).toBe(1);
    expect(requests.map((request) => request.compensates)).toEqual([
      true,
      undefined,
      undefined,
      true,
    ]);
  });
});
