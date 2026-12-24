// A cancelled run must end `cancelled` when nothing can undo it: an app's own event that happens to be
// called `compensate` is no refund, and a release that drops `compensates` from the job leaves a run
// with no compensator to call. Each was turned round, thrown out of its body three times, and dead.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf, frozenClock } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import type { AnyJobHandle, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import type { EventLookup } from './steps-api';
import { OWES_UNDO, OWES_UNDO_ONCE } from './steps-owed';

afterEach(() => resetJobs());

const HOUR = 3_600_000;

async function running() {
  const clock = frozenClock('2026-12-23T00:00:00.000Z');
  const driver = memoryJobDriver({ clock });
  const answer = { id: 'e1', payload: { ok: true }, publishedAt: clock.now().getTime() };
  const events: EventLookup = {
    now: () => Promise.resolve(clock.now().getTime()),
    find: () => Promise.resolve(answer),
  };
  const { id } = await driver.enqueue({
    name: 'checkout',
    queue: 'default',
    input: {},
    idempotencyKey: 'k',
    maxAttempts: 3,
  });
  /** One attempt of a job declared as given, or `undefined` when nothing is due. */
  const attempt = async (
    declared: { compensates?: true },
    run: (args: JobRunArgs<object>) => Promise<unknown>,
  ) => {
    resetJobs();
    const handle = job({
      name: 'checkout',
      tenant: 'none',
      input: t.object({}),
      idempotencyKey: () => 'k',
      retry: { attempts: 3, backoff: 'fixed', delay: 0, jitter: 'none' },
      ...declared,
      run: run as never,
    }) as unknown as AnyJobHandle;
    clock.advance(HOUR);
    const [claimed] = await driver.claim({
      queues: ['default'],
      limit: 1,
      visibilityTimeoutMs: 30_000,
      workerId: 'w',
    });
    if (claimed === undefined) return undefined;
    const ctx = ctxOf({ role: 'worker', buildId: 'test' });
    return executeJob({ driver, claimed, handle, ctx, clock, events });
  };
  const cancel = async () => (await driver.introspect?.cancel?.(id))?.state;
  const state = async () => (await driver.introspect?.job(id))?.state;
  return { attempt, cancel, state };
}

describe('a cancelled run nothing can undo', () => {
  for (const event of ['compensate', 'compensate-once']) {
    test(`a finished wait on an app event named ${event} owes nothing`, async () => {
      const { attempt, cancel } = await running();
      await attempt({}, async ({ step }) => {
        await step.waitForEvent('asked', event, { schema: t.object({ ok: t.boolean }) });
        await step.sleep('10m');
      });
      expect(await cancel()).toBe('cancelled');
    });
  }

  test('the two marks themselves are no name for an event', async () => {
    for (const mark of [OWES_UNDO, OWES_UNDO_ONCE]) {
      const { attempt } = await running();
      const run = await attempt({}, ({ step }) =>
        step.waitForEvent('asked', mark, { schema: t.object({ ok: t.boolean }) }),
      );
      expect(run?.code).toBe('X_JOB_DECLARATION_INVALID');
    }
  });

  for (const rest of ['more to do', 'nothing left to do'] as const) {
    test(`its job no longer compensates, with ${rest}: cancelled on the next attempt`, async () => {
      const { attempt, cancel, state } = await running();
      const ran: string[] = [];
      const body = async ({ step }: JobRunArgs<object>, undo?: { compensate: () => void }) => {
        await step.run('charge', () => ran.push('charge'), undo as never);
        if (undo !== undefined) await step.sleep('10m');
        if (rest === 'more to do') await step.run('ship', () => ran.push('ship'));
      };
      await attempt({ compensates: true }, (args) => body(args, { compensate: () => undefined }));
      expect(await cancel()).toBe('ready');
      const last = await attempt({}, (args) => body(args));
      expect(last).toMatchObject({ outcome: 'interrupted', cancelled: true });
      expect(await state()).toBe('cancelled');
      expect(ran).toEqual(['charge']);
      expect(await attempt({}, (args) => body(args))).toBeUndefined();
    });
  }
});
