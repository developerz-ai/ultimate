// The two open defects of a `compensates` run that wiki/Known-Gaps.md names, as they behave today, on
// the memory driver. Closing one turns its test red: delete the test and the row together.

import { afterEach, expect, test } from 'bun:test';
import { ctxOf, frozenClock } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { claimOf } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import type { AnyJobHandle, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { enqueuedAttempts } from './retry';

afterEach(() => resetJobs());

const LEASE_MS = 30_000;

/** What a step's own call out raises: input to the runner. */
class MailDown extends Error {
  override readonly name = 'MailDown';
}

async function shop(attempts: number, run: (args: JobRunArgs<object>) => Promise<unknown>) {
  const clock = frozenClock('2026-12-24T00:00:00.000Z');
  const driver = memoryJobDriver({ clock });
  const handle = job({
    name: 'checkout',
    tenant: 'none',
    input: t.object({}),
    idempotencyKey: () => 'k',
    compensates: true,
    retry: { attempts, backoff: 'fixed', delay: 0, jitter: 'none' },
    run: run as never,
  }) as unknown as AnyJobHandle;
  const enqueue = () =>
    driver.enqueue({
      name: handle.name,
      queue: 'default',
      input: {},
      idempotencyKey: 'k',
      maxAttempts: enqueuedAttempts(handle.retry, true),
    });
  const claim = async () => {
    const how = { queues: ['default'], limit: 1, visibilityTimeoutMs: LEASE_MS, workerId: 'w' };
    const [claimed] = await driver.claim(how);
    return claimed ?? expect.unreachable('a row was claimable');
  };
  const attempt = async (over = driver) => {
    const ctx = ctxOf({ role: 'worker', buildId: 'test' });
    return executeJob({ driver: over, claimed: await claim(), handle, ctx, clock });
  };
  return { clock, driver, enqueue, claim, attempt };
}

test('known gap: a finished run that lost its last ack is undone when its body reads the error it caught', async () => {
  const effects: string[] = [];
  const { clock, driver, enqueue, attempt } = await shop(1, async ({ step }) => {
    await step.run('charge', () => void effects.push('charged'), {
      compensate: () => void effects.push('refunded'),
    });
    await step
      .run('receipt', () => {
        throw new MailDown('smtp down');
      })
      .catch((error: unknown) => {
        if (!(error instanceof MailDown)) throw error;
      });
  });
  await enqueue();
  // The body has returned; the process ends as it acknowledges.
  await attempt({ ...driver, ack: () => Promise.resolve(false) });
  expect(effects).toEqual(['charged']);
  clock.advance(LEASE_MS + 1);
  await attempt();
  expect(effects).toEqual(['charged', 'refunded']);
});

test('known gap: a cancelled run brought back by a retry does not take its key back', async () => {
  const { clock, driver, enqueue, claim, attempt } = await shop(3, async ({ step }) => {
    await step.run('charge', () => 'ch_1', { compensate: () => undefined });
  });
  const { id } = await enqueue();
  const held = await claim();
  const at = { startedAt: 1, completedAt: 1, attempts: 1 };
  await driver.steps.put(
    { runId: held.runId, name: 'charge', status: 'completed', event: 'compensate:owed', ...at },
    { job: held.name, jobId: id, ...claimOf(held) },
  );
  expect((await driver.introspect?.cancel?.(id))?.state).toBe('ready');
  // The worker the cancel took the run from may be at work until its lease ends.
  clock.advance(LEASE_MS + 1);
  expect((await attempt()).outcome).toBe('interrupted');
  await driver.introspect?.requeue?.(id);
  // A second live row under the key, where any other retried run answers `deduped`.
  expect((await enqueue()).deduped).toBe(false);
});
