// A retry can pass a temporary read-only blocker, but cannot repeat a charge that may have landed.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, defineError, userActor } from '@ultimat3/core';
import type { Actor as PolicyActor } from '@ultimat3/policy';
import {
  can,
  definePermissions,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
} from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { ActionHandlerArgs, ActionRowArgs } from './action';
import { action } from './action';
import { ActionDeniedError } from './errors';
import { MeterExceededError } from './errors-meter';
import type { IdempotencyFailure, IdempotencyStore } from './idempotency';
import { configureIdempotency, idempotencyConfig, withIdempotency } from './idempotency';
import { idempotencyKeyFor } from './idempotency-key';
import { memoryIdempotencyStore } from './idempotency-memory';
import { invoke } from './invoke';

const Input = t.object({ amount: t.number });
// The handler returns a `chargeId` the schema requires; the drift is the provider handing back
// a fractional amount `t.number.int()` rejects — AFTER the money moved.
const Output = t.object({ chargeId: t.string, amount: t.number.int() });
const Blocked = defineError({
  code: 'X_TEST_CHARGE_BLOCKED',
  title: 'charge is blocked',
  status: 409,
  cause: 'the charge fixture has a temporary hold',
  fix: 'bun test ./packages/action/src/idempotency-failure.test.ts',
});
const Unlisted = defineError({
  code: 'X_TEST_CHARGE_UNLISTED',
  title: 'charge has another refusal',
  status: 409,
  cause: 'the fixture refused with a code outside the release list',
  fix: 'bun test ./packages/action/src/idempotency-failure.test.ts',
});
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
// Every `can('card:charge')` below runs when a test builds an action, after this declaration lands.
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

describe('action pre-effect refusals', () => {
  test('normalization preserves the preflight receiver', async () => {
    const preflight = {
      release: [Blocked.code],
      isOnHold: (amount: number): boolean => amount === 10,
      beforeEffects({ input }: ActionRowArgs<typeof Input>) {
        if (this.isOnHold(input.amount)) throw new Blocked();
      },
    };
    const target = action({
      input: Input,
      output: Output,
      policy: can('card:charge'),
      idempotent: true,
      idempotencyRelease: preflight,
      handle: ({ input }) => ({ chargeId: 'ch_1', amount: input.amount }),
    }).named('receiverCharge');
    const store = memoryIdempotencyStore();
    const options = { ctx: charger, store, idempotencyKey: 'receiver' };
    await expect(target({ amount: 10 }, options)).rejects.toMatchObject({ code: Blocked.code });
    expect(
      await store.get(idempotencyKeyFor(target.name, 'receiver', charger.actor)),
    ).toBeUndefined();
    preflight.isOnHold = () => false;
    expect(await target({ amount: 10 }, options)).toEqual({ chargeId: 'ch_1', amount: 10 });
  });

  test.each(['errors', 'hook', 'both'] as const)(
    'normalization preserves callable schemas and private receivers with %s',
    async (metadata) => {
      const inputSchema = Object.assign(() => undefined, { '~standard': Input['~standard'] });
      const outputSchema = Object.assign(() => undefined, { '~standard': Output['~standard'] });
      class Charge {
        #schema = inputSchema;
        get input() {
          return this.#schema;
        }
        output = outputSchema;
        policy = can('card:charge');
        idempotent = true;
        #amount = 10;
        row() {
          return { amount: this.#amount };
        }
        handle({ input }: ActionHandlerArgs<typeof Input>) {
          return { chargeId: 'ch_1', amount: input.amount + this.#amount };
        }
      }
      const definition = new Charge();
      Object.defineProperty(definition, 'input', {
        ...(metadata === 'errors'
          ? { value: inputSchema }
          : Object.getOwnPropertyDescriptor(Charge.prototype, 'input')),
        enumerable: true,
      });
      if (metadata !== 'hook')
        Object.defineProperty(definition, 'errors', { value: [Blocked.code] });
      if (metadata !== 'errors')
        Object.defineProperty(definition, 'idempotencyRelease', {
          value: { release: [Blocked.code], beforeEffects() {} },
        });
      const target = action(definition).named('prototypeCharge');
      expect(target.input).toBe(inputSchema);
      expect(target.output).toBe(outputSchema);
      expect(
        await target(
          { amount: 10 },
          { ctx: charger, store: memoryIdempotencyStore(), idempotencyKey: 'prototype' },
        ),
      ).toEqual({ chargeId: 'ch_1', amount: 20 });
    },
  );

  function attempt(
    throwFrom: 'hook' | 'handler' | 'output',
    refusal = new Blocked(),
    rowAllowed = true,
  ) {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let blocked = true;
    let checks = 0;
    let charges = 0;
    let meterCalls = 0;
    let meterLimit = 10;
    let meterError: MeterExceededError | undefined;
    const release: string[] = [Blocked.code];
    const output =
      throwFrom === 'output'
        ? {
            '~standard': {
              ...Output['~standard'],
              validate() {
                throw refusal;
              },
            },
          }
        : Output;
    const target = action({
      input: Input,
      output,
      policy: can<unknown, { allowed: boolean }>('card:charge', ({ row }) => row?.allowed === true),
      row: () => ({ allowed: rowAllowed }),
      idempotent: true,
      meter: {
        // Reruns share the installed store, but each scenario owns its allowance.
        name: `charge-precheck-${crypto.randomUUID()}`,
        period: 'day',
        limit: () => {
          meterCalls += 1;
          if (meterError !== undefined) throw meterError;
          return meterLimit;
        },
      },
      errors: [Blocked.code, Unlisted.code],
      idempotencyRelease: {
        release,
        async beforeEffects() {
          checks += 1;
          if (throwFrom !== 'hook' || !blocked) return;
          entered.resolve();
          await resume.promise;
          if (blocked) throw refusal;
        },
      },
      handle: ({ input }) => {
        charges += 1;
        if (throwFrom === 'handler') throw refusal;
        return { chargeId: `ch_${charges}`, amount: input.amount };
      },
    }).named('chargeWithPrecheck');
    // The caller's list is not the frozen declaration that the invocation reads.
    release.splice(0, 1, Unlisted.code);
    const store = memoryIdempotencyStore();
    return {
      call: (ctx = charger, idempotencyKey: string | null = 'hold') =>
        target(
          { amount: 10 },
          { ctx, store, ...(idempotencyKey === null ? {} : { idempotencyKey }) },
        ),
      record: () => store.get(idempotencyKeyFor(target.name, 'hold', charger.actor)),
      checks: () => checks,
      charges: () => charges,
      meterCalls: () => meterCalls,
      setLimit: (limit: number) => {
        meterLimit = limit;
      },
      failMeter: (error: MeterExceededError) => {
        meterError = error;
      },
      entered: entered.promise,
      allowRefusal: resume.resolve,
      clearBlocker: () => {
        blocked = false;
      },
    };
  }

  test('a listed refusal releases its reservation and the retry charges once', async () => {
    const refusal = new Blocked();
    const run = attempt('hook', refusal);
    run.allowRefusal();
    expect(await run.call().catch((error: unknown) => error)).toBe(refusal);
    expect(await run.record()).toBeUndefined();
    expect(run.charges()).toBe(0);
    expect(run.meterCalls()).toBe(0);

    run.clearBlocker();
    expect(await run.call()).toEqual({ chargeId: 'ch_1', amount: 10 });
    expect(await run.call()).toEqual({ chargeId: 'ch_1', amount: 10 });
    expect(run.charges()).toBe(1);
    expect(run.checks()).toBe(2);
    expect(run.meterCalls()).toBe(1);
  });

  test('authorization precedes the check and an unkeyed invocation checks once', async () => {
    const run = attempt('hook');
    run.allowRefusal();
    await expect(run.call(ctxOf({ actor: userActor({ id: 'other' }) }))).rejects.toBeInstanceOf(
      ActionDeniedError,
    );
    expect(run.checks()).toBe(0);
    expect(run.meterCalls()).toBe(0);
    const rowDenied = attempt('hook', new Blocked(), false);
    rowDenied.allowRefusal();
    await expect(rowDenied.call(charger)).rejects.toBeInstanceOf(ActionDeniedError);
    expect(rowDenied.checks()).toBe(0);
    expect(rowDenied.meterCalls()).toBe(0);
    expect(rowDenied.charges()).toBe(0);
    await expect(run.call(charger, null)).rejects.toMatchObject({ code: Blocked.code });
    expect(run.checks()).toBe(1);
    expect(run.charges()).toBe(0);
  });

  test('a listed refusal arriving after the ceiling cannot release the key', async () => {
    const previous = idempotencyConfig();
    configureIdempotency({ ...previous, ceilingMs: 25 });
    const run = attempt('hook');
    try {
      await expect(run.call()).rejects.toMatchObject({ code: 'X_IDEMPOTENCY_RUN_CEILING' });
      expect(run.checks()).toBe(1);
      run.allowRefusal();
      await expect(run.call()).rejects.toMatchObject({
        code: 'X_IDEMPOTENCY_RUN_CEILING',
        meta: { replayed: true },
      });
      expect(run.charges()).toBe(0);
    } finally {
      run.allowRefusal();
      configureIdempotency(previous);
    }
  });

  test('a successful hook resuming after the ceiling starts no effects', async () => {
    const previous = idempotencyConfig();
    configureIdempotency({ ...previous, ceilingMs: 25 });
    const run = attempt('hook');
    try {
      await expect(run.call()).rejects.toMatchObject({ code: 'X_IDEMPOTENCY_RUN_CEILING' });
      expect(run.checks()).toBe(1);
      run.clearBlocker();
      run.allowRefusal();
      // Let the resumed hook and its invocation continuations finish before counting effects.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(run.meterCalls()).toBe(0);
      expect(run.charges()).toBe(0);
      await expect(run.call()).rejects.toMatchObject({
        code: 'X_IDEMPOTENCY_RUN_CEILING',
        meta: { replayed: true },
      });
    } finally {
      run.allowRefusal();
      configureIdempotency(previous);
    }
  });

  test('a release code must belong to the closed errors list', () => {
    expect(() =>
      action({
        input: Input,
        output: Output,
        policy: can('card:charge'),
        idempotent: true,
        errors: [Unlisted.code],
        idempotencyRelease: { release: [Blocked.code], beforeEffects() {} },
        handle: ({ input }) => ({ chargeId: 'ch_1', amount: input.amount }),
      }),
    ).toThrow('X_ACTION_ERRORS_INVALID');
  });

  test('a confirmed meter denial still releases the key', async () => {
    const run = attempt('hook');
    run.clearBlocker();
    run.setLimit(0);
    await expect(run.call()).rejects.toMatchObject({ code: 'X_METER_EXCEEDED' });
    expect(await run.record()).toBeUndefined();
    expect(run.charges()).toBe(0);
    run.setLimit(1000);
    expect(await run.call()).toEqual({ chargeId: 'ch_1', amount: 10 });
  });

  test('a meter error without a confirmed denial stays settled', async () => {
    const run = attempt('hook');
    run.clearBlocker();
    run.failMeter(
      new MeterExceededError({
        action: 'chargeWithPrecheck',
        meter: 'charge-precheck',
        period: 'day',
        limit: 0,
        resetsAtMs: 1000,
        nowMs: 0,
      }),
    );
    await expect(run.call()).rejects.toMatchObject({ code: 'X_METER_EXCEEDED' });
    expect(await run.record()).toMatchObject({ status: 'failed' });
    await expect(run.call()).rejects.toMatchObject({ meta: { replayed: true } });
    expect(run.meterCalls()).toBe(1);
    expect(run.charges()).toBe(0);
  });

  test('an overlapping duplicate cannot enter the check', async () => {
    const refusal = new Blocked();
    const run = attempt('hook', refusal);
    const first = run.call().catch((error: unknown) => error);
    try {
      // If the first call skips the hook entirely, do not hang waiting for it.
      expect(await Promise.race([run.entered.then(() => 'entered'), first])).toBe('entered');
      await expect(run.call()).rejects.toMatchObject({ code: 'X_IDEMPOTENCY_CONFLICT' });
      expect(run.checks()).toBe(1);
    } finally {
      run.allowRefusal();
      await first;
    }
    expect(await first).toBe(refusal);
  });

  test.each(['hook', 'handler', 'output'] as const)(
    'an ineligible refusal from %s settles and replays',
    async (phase) => {
      const refusal = phase === 'hook' ? new Unlisted() : new Blocked();
      const run = attempt(phase, refusal);
      run.allowRefusal();
      expect(await run.call().catch((error: unknown) => error)).toBe(refusal);
      expect(await run.record()).toMatchObject({
        status: 'failed',
        failure: { code: refusal.code },
      });
      run.clearBlocker();
      await expect(run.call()).rejects.toMatchObject({
        code: refusal.code,
        meta: { replayed: true },
      });
      expect(run.checks()).toBe(1);
      expect(run.charges()).toBe(phase === 'hook' ? 0 : 1);
    },
  );
});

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
