// A run holds its key for as long as it may go on, and no longer. Past that the process running it
// is gone, and whoever asks is told the one true thing: it may have committed. Before this rule the
// key answered 409 for a day, and an offline queue waited behind it for as long.
//
// The STORE judges: this process runs on the preload's frozen clock throughout, a year away from the
// one inside the embedded Postgres, and both stores have to answer alike.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  ctxOf,
  REPLAYED_HEADER,
  runWithContext,
  UltimateError,
  useContext,
  userActor,
} from '@ultimat3/core';
import type { PgliteClient } from '@ultimat3/db';
import { pgliteClient, withReplicaReads } from '@ultimat3/db';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { action } from './action';
import { installIdempotencyStore, resetIdempotency } from './adapter';
import { until } from './form-harness-fixture';
import { toRoute } from './http';
import type { IdempotencyStore } from './idempotency';
import { configureIdempotency, idempotencyCeilingMs, withIdempotency } from './idempotency';
import { leaseFor } from './idempotency-lease';
import { memoryIdempotencyStore } from './idempotency-memory';
import {
  memoryUnderTest,
  postgresUnderTest,
  type TxHarness,
  txHarness,
} from './idempotency-tx-fixture';
import { invoke } from './invoke';

const KEY = '["chargeCard","user","u1",null,"k1"]';
const UNKNOWN = 'X_IDEMPOTENCY_REPLAYED_FAILURE';

/** The last age at which somebody may still be recording the run's end. */
const leaseMs = (): number => leaseFor(idempotencyCeilingMs());

const codeOf = (error: unknown): unknown => (error as { code?: unknown }).code;
const caught = (work: Promise<unknown>): Promise<unknown> => work.catch((error: unknown) => error);

let client: PgliteClient;
beforeAll(() => {
  client = pgliteClient();
});
afterAll(async () => {
  await client.close();
});
afterEach(() => resetIdempotency());

const STORES = [
  ['memory', () => Promise.resolve(memoryUnderTest())],
  ['postgres', () => postgresUnderTest(client)],
] as const;

for (const [name, build] of STORES) {
  describe(`a run that went silent · ${name}`, () => {
    let harness: TxHarness;
    /** Lets the silent run go on, as a process that was only slow would. */
    let wake: () => void;
    let silent: Promise<unknown>;

    beforeAll(async () => {
      harness = await txHarness(client, await build());
    });

    /** A charge that commits its write and then says nothing more: killed, as its record sees it. */
    beforeEach(async () => {
      await harness.reset();
      const wrote = Promise.withResolvers<void>();
      const end = Promise.withResolvers<void>();
      wake = () => end.resolve();
      silent = caught(
        harness.chargeAutocommit(KEY, 'ch_1', async () => {
          wrote.resolve();
          await end.promise;
        }),
      );
      await wrote.promise;
    });
    afterEach(async () => {
      wake();
      await silent;
    });

    test('holds its key while it may still be going', async () => {
      await harness.age(KEY, leaseMs() - 5_000);
      expect(codeOf(await caught(harness.chargeAutocommit(KEY, 'ch_2')))).toBe(
        'X_IDEMPOTENCY_CONFLICT',
      );
      expect(await harness.statusOf(KEY)).toBe('in-flight');
    });

    test('is answered as an outcome nobody knows once it cannot be, and is never run again', async () => {
      await harness.age(KEY, leaseMs() + 1_000);
      const told = await caught(harness.chargeAutocommit(KEY, 'ch_2'));
      expect(codeOf(told)).toBe(UNKNOWN);
      expect((told as UltimateError).cause).toContain('may have committed');
      expect((told as UltimateError).meta).toMatchObject({ replayed: true });
      expect(await harness.statusOf(KEY)).toBe('failed');
      expect(codeOf(await caught(harness.chargeAutocommit(KEY, 'ch_3')))).toBe(UNKNOWN);
      expect(await harness.charges()).toEqual(['ch_1']);
    });

    test('many who ask at once are told the same', async () => {
      await harness.age(KEY, leaseMs() + 1_000);
      const all = await Promise.all(
        ['a', 'b', 'c', 'd'].map((id) => caught(harness.chargeAutocommit(KEY, id))),
      );
      expect(all.map(codeOf)).toEqual([UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN]);
      expect(await harness.charges()).toEqual(['ch_1']);
    });

    test('that was only slow keeps its answer and loses its record', async () => {
      await harness.age(KEY, leaseMs() + 1_000);
      await caught(harness.chargeAutocommit(KEY, 'ch_2'));
      wake();
      expect(await silent).toEqual({ value: { charged: 'ch_1' }, replayed: false });
      // Whoever was told "unknown" is told so again, not a success the page has already given up on.
      expect(await harness.statusOf(KEY)).toBe('failed');
      expect(codeOf(await caught(harness.chargeAutocommit(KEY, 'ch_3')))).toBe(UNKNOWN);
    });

    test('that ends as it is being given up on wins, and its answer is replayed', async () => {
      await harness.age(KEY, leaseMs() + 1_000);
      const inner = harness.store;
      const ending: IdempotencyStore = {
        ...storeOver(inner),
        endLost: async (key, failure, id) => {
          wake();
          await silent;
          return (await inner.endLost?.(key, failure, id)) ?? false;
        },
      };
      const again = await withIdempotency(ending, KEY, { id: 'same-payload' }, () =>
        Promise.resolve({ charged: 'ran twice' }),
      );
      expect(again).toMatchObject({ value: { charged: 'ch_1' }, replayed: true });
      expect(await harness.charges()).toEqual(['ch_1']);
    });

    test('under one ceiling is not judged by a process that has another', async () => {
      configureIdempotency({ scope: 'process', ceilingMs: 1 });
      await harness.age(KEY, leaseFor(1) + 5_000);
      expect(codeOf(await caught(harness.chargeAutocommit(KEY, 'ch_2')))).toBe(
        'X_IDEMPOTENCY_CONFLICT',
      );
      wake();
      await silent;
      expect(await harness.chargeAutocommit(KEY, 'ch_3')).toMatchObject({
        value: { charged: 'ch_1' },
        replayed: true,
      });
      expect(await harness.charges()).toEqual(['ch_1']);
    });
  });
}

/** `inner` as an object literal: a class's methods do not spread. */
const storeOver = (inner: IdempotencyStore): IdempotencyStore => ({
  scope: inner.scope,
  keepsRedaction: true,
  reserve: (key, hash, leaseMs) => inner.reserve(key, hash, leaseMs),
  settle: (key, value, id, redacted) => inner.settle(key, value, id, redacted),
  fail: (key, failure, id) => inner.fail?.(key, failure, id) ?? Promise.resolve(),
  endLost: (key, failure, id) => inner.endLost?.(key, failure, id) ?? Promise.resolve(false),
  release: (key, id) => inner.release(key, id),
  get: (key) => inner.get(key),
});

test('a store written before leases keeps the old answer: the run is never repeated', async () => {
  const under = memoryUnderTest();
  const { endLost: _none, ...rest } = storeOver(under.store);
  const store: IdempotencyStore = {
    ...rest,
    reserve: (key, hash) => under.store.reserve(key, hash),
  };
  const held = Promise.withResolvers<void>();
  let runs = 0;
  const run = async (): Promise<void> => {
    runs += 1;
    await held.promise;
  };
  const first = withIdempotency(store, KEY, null, run);
  while (runs === 0) await Promise.resolve();
  await under.age(KEY, leaseMs() * 2);
  expect(codeOf(await caught(withIdempotency(store, KEY, null, run)))).toBe(
    'X_IDEMPOTENCY_CONFLICT',
  );
  held.resolve();
  await first;
  expect(runs).toBe(1);
});

describe('a replay stands for a write, so its answer carries the position of one', () => {
  /** Whether a scope that made this call would send its next reads, and its visitor's, to the primary. */
  const wroteAfter = (work: () => Promise<unknown>): Promise<boolean> =>
    withReplicaReads(async (scope) => {
      await caught(work());
      return scope.wrote;
    });

  test('of a success, and of a failure that may have committed', async () => {
    const store = memoryIdempotencyStore();
    const paid = () => withIdempotency(store, 'paid', null, () => Promise.resolve('ch_1'));
    const threw = () =>
      withIdempotency(store, 'threw', null, () => Promise.reject(new RangeError('late')));
    // Neither handler wrote through this process's client, so only the replay can say so.
    expect([await wroteAfter(paid), await wroteAfter(threw)]).toEqual([false, false]);
    expect([await wroteAfter(paid), await wroteAfter(threw)]).toEqual([true, true]);
  });
});

describe('the end of a run is recorded whatever became of its request', () => {
  const timedOut = (): UltimateError =>
    new UltimateError({ code: 'X_TIMEOUT', cause: 'past the deadline', fix: 'x verify --json' });

  /** A store whose statements wait for a pool slot, and leave the queue as the pool's do. */
  const queued = (inner: IdempotencyStore, meanwhile: () => void): IdempotencyStore => {
    const slot = async (): Promise<void> => {
      meanwhile();
      await Promise.resolve();
      useContext().signal.throwIfAborted();
    };
    const over = storeOver(inner);
    return {
      ...over,
      settle: (...args) => slot().then(() => over.settle(...args)),
      fail: (...args) => slot().then(() => over.fail?.(...args)),
      release: (...args) => slot().then(() => over.release(...args)),
    };
  };

  const charge = (handle: () => { ok: boolean }) =>
    action({
      input: t.object({}),
      output: t.object({ ok: t.boolean }),
      policy: allow(),
      idempotent: true,
      handle,
    }).named('chargeQueued');

  const late = async (handle: () => { ok: boolean }) => {
    const deadline = new AbortController();
    const inner = memoryIdempotencyStore();
    const store = queued(inner, () => deadline.abort(timedOut()));
    const ctx = ctxOf({ actor: userActor({ id: 'u1' }), signal: deadline.signal });
    let runs = 0;
    const target = charge(() => {
      runs += 1;
      return handle();
    });
    const first = await caught(invoke(target, {}, { ctx, store, idempotencyKey: 'k1' }));
    const again = await caught(
      invoke(
        target,
        {},
        { ctx: ctxOf({ actor: userActor({ id: 'u1' }) }), store: inner, idempotencyKey: 'k1' },
      ),
    );
    return { first, again, runs };
  };

  test('a success waiting for a pool slot at the deadline still settles, and is replayed', async () => {
    const { first, again, runs } = await late(() => ({ ok: true }));
    expect(first).toEqual({ ok: true });
    expect(again).toEqual({ ok: true });
    expect(runs).toBe(1);
  });

  test('so does a failure', async () => {
    const { again, runs } = await late(() => {
      throw timedOut();
    });
    expect((again as UltimateError).meta).toMatchObject({ replayed: true });
    expect(runs).toBe(1);
  });

  test('so does letting a refused key go', async () => {
    const deadline = new AbortController();
    const inner = memoryIdempotencyStore();
    const store = queued(inner, () => deadline.abort(timedOut()));
    await runWithContext(ctxOf({ signal: deadline.signal }), () =>
      caught(
        withIdempotency(store, KEY, null, () => Promise.resolve('ran'), {
          beforeRun: () => Promise.reject(timedOut()),
        }),
      ),
    );
    expect(await inner.get(KEY)).toBeUndefined();
  });
});

describe('what a client that sends a write again is told', () => {
  const server = (handle: () => { ok: boolean }) =>
    httpServer({
      routes: [
        toRoute(
          action({
            input: t.object({ n: t.number }),
            output: t.object({ ok: t.boolean }),
            policy: allow(),
            idempotent: true,
            handle,
          }).named('createCharge'),
        ),
      ],
      config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
    });
  const send = (to: ReturnType<typeof server>, n = 1): Promise<Response> =>
    to.fetch(
      new Request('http://dev.test/api/charges/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'k-1' },
        body: JSON.stringify({ n }),
      }),
    );

  test('a recorded failure says it is a replay; the first one does not', async () => {
    const to = server(() => {
      throw new UltimateError({ code: 'X_NOT_FOUND', cause: 'no card', fix: 'x routes --json' });
    });
    const first = await send(to);
    const again = await send(to);
    expect([first.status, first.headers.get(REPLAYED_HEADER)]).toEqual([404, null]);
    expect([again.status, again.headers.get(REPLAYED_HEADER)]).toEqual([404, '1']);
  });

  test('a run that went silent is final for the client too', async () => {
    const under = memoryUnderTest();
    const held = Promise.withResolvers<void>();
    let runs = 0;
    const target = action({
      input: t.object({ n: t.number }),
      output: t.object({ ok: t.boolean }),
      policy: allow(),
      idempotent: true,
      handle: async () => {
        runs += 1;
        await held.promise;
        return { ok: true };
      },
    }).named('createCharge');
    const to = httpServer({
      routes: [toRoute(target)],
      config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
    });
    installIdempotencyStore(under.store);
    const first = send(to);
    await until(() => runs > 0);
    const waiting = await send(to);
    expect([waiting.status, waiting.headers.get(REPLAYED_HEADER)]).toEqual([409, null]);
    await under.age(KEY, leaseMs() + 1_000);
    const told = await send(to);
    expect([told.status, told.headers.get(REPLAYED_HEADER)]).toEqual([500, '1']);
    expect((await told.json()).code).toBe(UNKNOWN);
    held.resolve();
    await first;
    expect(runs).toBe(1);
  });

  test('a key that already names another payload says which conflict it is', async () => {
    const to = server(() => ({ ok: true }));
    await send(to, 1);
    const answer = await send(to, 2);
    expect(answer.status).toBe(409);
    expect((await answer.json()).meta).toEqual({ reason: 'payload-mismatch' });
  });
});
