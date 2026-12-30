// The case that shipped: a throw AFTER the handler committed. `withIdempotency` released the
// reservation there, so the client's automatic retry re-ran a committed handler — idempotency
// causing the double charge it exists to prevent. Written failure-first: every test here fails
// against a gate that releases on a post-commit throw.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, UltimateError, userActor } from '@ultimat3/core';
import { registerErrorStatus, resetErrorStatus, routineRefusal } from '@ultimat3/http';
import type { Actor as PolicyActor } from '@ultimat3/policy';
import {
  can,
  definePermissions,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
} from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { action } from './action';
import type { IdempotencyFailure, IdempotencyStore } from './idempotency';
import { withIdempotency } from './idempotency';
import { idempotencyKeyFor } from './idempotency-key';
import { memoryIdempotencyStore } from './idempotency-memory';
import { invoke } from './invoke';

const Input = t.object({ amount: t.number });
// The handler returns a `chargeId` the schema requires; the drift is the provider handing back
// a fractional amount `t.number.int()` rejects — AFTER the money moved.
const Output = t.object({ chargeId: t.string, amount: t.number.int() });
// `permissions` — direct grants, bypassing roles — is a field of POLICY's actor
// (`CoreActor & PolicyActorFields`), which is what `can()` reads through `actorHas`. Core's
// `Actor` has none and cannot: core is tier 0 and knows nothing about grants.
const chargerActor: PolicyActor = { ...userActor({ id: 'u1' }), permissions: ['card:charge'] };
const charger = ctxOf({ actor: chargerActor });

// `can()` asserts its permission when the policy is BUILT, and `isKnownPermission` is permissive
// only while the registry is EMPTY — so a `definePermissions()` any earlier file in this one
// `bun test` process ran turns strict checking on for everyone and every `can('card:charge')`
// below throws X_PERMISSION_UNKNOWN. Declaring the set this file uses removes the dependency on
// which files it is sharded with; restoring the ambient set removes the mirror-image hazard for
// whatever runs next (the rule `policy/CLAUDE.md` states, and `admin/src/dev/data.test.ts` works).
//
// `beforeAll`, not module scope: a module-scope declaration accumulates for the life of the worker
// and would switch strict checking on for every later file, which is the defect being fixed here.
// Every `can('card:charge')` below runs inside `chargeCard()`, which only the first two tests
// call, so the declaration lands first.
let ambientPermissions: readonly string[] = [];
let ambientSites: Readonly<Record<string, readonly string[]>> = {};

beforeAll(() => {
  ambientPermissions = knownPermissions();
  ambientSites = permissionDeclarationSites();
  definePermissions(['card:charge']);
});

afterAll(() => {
  restorePermissions(ambientPermissions, ambientSites);
});

/** Commits (increments `charges`) and then returns a value its own `output:` rejects. */
function chargeCard() {
  let charges = 0;
  const target = action({
    input: Input,
    output: Output,
    policy: can('card:charge'),
    idempotent: true,
    handle: ({ input }) => {
      charges += 1;
      // A rounding change at the provider: the money moved, the shape did not survive.
      return { chargeId: `ch_${charges}`, amount: input.amount + 0.5 };
    },
  }).named('chargeCard');
  return { target, charges: () => charges };
}

describe('a post-commit throw does not release the reservation', () => {
  test('the retry replays the failure instead of charging a second time', async () => {
    const { target, charges } = chargeCard();
    const store = memoryIdempotencyStore();
    const options = { ctx: charger, store, idempotencyKey: 'key-1' } as const;

    const first = await invoke(target, { amount: 10 }, options).catch((error: unknown) => error);
    expect((first as { code?: string }).code).toBe('X_OUTPUT_INVALID');
    expect(charges()).toBe(1);

    const retry = await invoke(target, { amount: 10 }, options).catch((error: unknown) => error);
    // The handler did NOT run again — that is the whole finding.
    expect(charges()).toBe(1);
    // And the caller gets the first attempt's own code back, not a fresh failure.
    expect((retry as { code?: string }).code).toBe('X_OUTPUT_INVALID');
    expect((retry as { meta?: { replayed?: boolean } }).meta?.replayed).toBe(true);
  });

  test('the record is settled as failed, never dropped', async () => {
    const { target } = chargeCard();
    const store = memoryIdempotencyStore();
    await invoke(target, { amount: 10 }, { ctx: charger, store, idempotencyKey: 'key-1' }).catch(
      () => undefined,
    );
    // Built, never spelled: the record is filed under the caller as well as the action, so a
    // literal here would pin the old action-only namespace and pass while every caller shared it.
    const record = await store.get(idempotencyKeyFor('chargeCard', 'key-1', charger.actor));
    expect(record?.status).toBe('failed');
    expect(record?.failure?.code).toBe('X_OUTPUT_INVALID');
  });

  test('a handler that throws a plain Error is replayed under the framework code', async () => {
    const store = memoryIdempotencyStore();
    let runs = 0;
    const run = (): Promise<never> => {
      runs += 1;
      throw new TypeError('the driver is gone');
    };
    await withIdempotency(store, 'k', { a: 1 }, run).catch(() => undefined);
    const replay = await withIdempotency(store, 'k', { a: 1 }, run).catch(
      (error: unknown) => error,
    );
    expect(runs).toBe(1);
    expect((replay as { code?: string }).code).toBe('X_IDEMPOTENCY_REPLAYED_FAILURE');
  });

  test('a settle that refuses leaves the record in flight, so the retry is a 409', async () => {
    // The other post-commit path: the handler committed and the store could not record it.
    // Releasing here would re-run the handler; refusing the retry is the only safe answer.
    const inner = memoryIdempotencyStore();
    const store: IdempotencyStore = {
      scope: 'process',
      keepsRedaction: true,
      reserve: (key, hash) => inner.reserve(key, hash),
      settle: () => Promise.reject(new Error('store is down')),
      fail: (key, failure: IdempotencyFailure, id) => inner.fail(key, failure, id),
      release: (key, id) => inner.release(key, id),
      get: (key) => inner.get(key),
    };
    let runs = 0;
    const run = (): Promise<string> => {
      runs += 1;
      return Promise.resolve('ok');
    };
    await withIdempotency(store, 'k', { a: 1 }, run).catch(() => undefined);
    const retry = await withIdempotency(store, 'k', { a: 1 }, run).catch((error: unknown) => error);
    expect(runs).toBe(1);
    expect((retry as { code?: string }).code).toBe('X_IDEMPOTENCY_CONFLICT');
  });

  test('a store with no `fail` slot refuses the retry rather than re-running it', async () => {
    // The fail-closed fallback for an external store written against the old interface.
    const inner = memoryIdempotencyStore();
    const store: IdempotencyStore = {
      scope: 'process',
      keepsRedaction: true,
      reserve: (key, hash) => inner.reserve(key, hash),
      settle: (key, value, id, redacted) => inner.settle(key, value, id, redacted),
      release: (key, id) => inner.release(key, id),
      get: (key) => inner.get(key),
    };
    let runs = 0;
    const run = (): Promise<never> => {
      runs += 1;
      throw new TypeError('boom');
    };
    await withIdempotency(store, 'k', { a: 1 }, run).catch(() => undefined);
    const retry = await withIdempotency(store, 'k', { a: 1 }, run).catch((error: unknown) => error);
    expect(runs).toBe(1);
    expect((retry as { code?: string }).code).toBe('X_IDEMPOTENCY_CONFLICT');
  });
});

// The other promise in a `503` with `Retry-After`: the same request, sent again then, is judged
// afresh. Settled as a failure, it was the 503 of a breaker long closed for the whole window, and a
// queued write that waited as told was dropped when it came back.
describe('a refusal the app marks as routine, that says when to come back', () => {
  const closedForNow = (meta: Readonly<Record<string, unknown>>) =>
    new UltimateError({
      code: 'X_PARTNER_DEGRADED',
      cause: 'the breaker for this partner is open, so nothing was queued',
      fix: 'wait for Retry-After, then send the request again',
      meta,
    });

  beforeEach(() => registerErrorStatus({ X_PARTNER_DEGRADED: 503 }));
  afterEach(() => resetErrorStatus());

  /** Refuses the first call with `refusal` and takes the second, both under one key. */
  const twice = async (refusal: unknown, store: IdempotencyStore = memoryIdempotencyStore()) => {
    let runs = 0;
    const run = async (): Promise<string> => {
      runs += 1;
      if (runs === 1) throw refusal;
      return 'taken';
    };
    const settle = (attempt: Promise<unknown>) => attempt.catch((error: unknown) => error);
    const first = await settle(withIdempotency(store, 'k', { a: 1 }, run));
    const second = await settle(withIdempotency(store, 'k', { a: 1 }, run));
    return { first, second, runs: () => runs };
  };

  test('is no outcome of the key: the retry runs, and its answer is the one replayed', async () => {
    const refusal = routineRefusal(closedForNow({ retryAfterSeconds: 30 }));
    const store = memoryIdempotencyStore();
    const { first, second, runs } = await twice(refusal, store);
    expect(first).toBe(refusal);
    expect(second).toEqual({ value: 'taken', replayed: false });
    expect(runs()).toBe(2);
    expect((await store.get('k'))?.status).toBe('settled');
  });

  test('unmarked, or with no moment to come back at, it is the outcome of the key', async () => {
    for (const refusal of [
      closedForNow({ retryAfterSeconds: 30 }),
      routineRefusal(closedForNow({})),
    ]) {
      const { second, runs } = await twice(refusal);
      expect(runs()).toBe(1);
      expect((second as { code?: string }).code).toBe('X_PARTNER_DEGRADED');
    }
  });

  // An app that registered no status answers 500, which tells nobody that nothing was done.
  test('answered as any other 5xx, the mark changes nothing: it does not run twice', async () => {
    for (const status of [undefined, 500, 502, 504]) {
      resetErrorStatus();
      if (status !== undefined) registerErrorStatus({ X_PARTNER_DEGRADED: status });
      const { runs } = await twice(routineRefusal(closedForNow({ retryAfterSeconds: 30 })));
      expect(runs()).toBe(1);
    }
  });
});
