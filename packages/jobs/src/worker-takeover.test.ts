// A run handed over without its steps (`worker-takeover.ts`), when the read that fetches them fails:
// for a while, for good, and as the worker stops. The run loses no attempt to it.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf, frozenClock } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { useFakeTime } from './fake-time-fixture';
import type { JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { jobWorker } from './worker';
import { takenOverSteps } from './worker-takeover';

const VISIBILITY_MS = 5_000;

/** The database is away: input to the worker. */
class Away extends Error {
  override readonly name = 'Away';
}

describe('a run handed over without its steps', () => {
  const time = useFakeTime();
  afterEach(() => resetJobs());

  /** One run on its last try, its charge recorded, claimed as a takeover is; `down()` says whether the read fails. */
  async function world(down: () => boolean) {
    const clock = frozenClock('2026-12-24T00:00:00.000Z');
    const inner = memoryJobDriver({ clock });
    const effects: string[] = [];
    const attempts: number[] = [];
    let reads = 0;
    job({
      name: 'checkout',
      tenant: 'none',
      input: t.object({}),
      idempotencyKey: () => 'k',
      retry: { attempts: 1 },
      run: async ({ step, attempt }: JobRunArgs<Record<string, never>>) => {
        attempts.push(attempt);
        await step.run('charge', () => effects.push('charged'));
        await step.run('ship', () => effects.push('shipped'));
      },
    });
    const { id, runId } = await inner.enqueue({
      ...{ name: 'checkout', queue: 'default', input: {}, idempotencyKey: 'k', maxAttempts: 1 },
    });
    await inner.steps.put({
      ...{ runId, name: 'charge', status: 'completed', output: 1 },
      ...{ startedAt: 1, completedAt: 1, attempts: 1 },
    });
    const driver: JobDriver = {
      ...inner,
      claim: async (asked) =>
        (await inner.claim(asked)).map(({ steps: _unread, ...claimed }) => claimed),
      steps: {
        ...inner.steps,
        list: async (of) => {
          reads += 1;
          if (down()) throw new Away('connection refused');
          return inner.steps.list(of);
        },
      },
    };
    const worker = jobWorker({
      driver,
      clock,
      context: () => ctxOf({ role: 'worker', buildId: 'test' }),
      visibilityTimeoutMs: VISIBILITY_MS,
      drainOnShutdown: false,
    });
    return {
      clock,
      worker,
      effects,
      attempts,
      reads: () => reads,
      row: () => inner.introspect?.job(id),
    };
  }

  test('is read again while its lease lasts, and goes on as if nothing had been', async () => {
    let failures = 4;
    const { worker, effects, attempts, reads } = await world(() => failures-- > 0);
    const [execution] = await time.settles(worker.tick(), VISIBILITY_MS, 50);
    expect(execution?.outcome).toBe('completed');
    expect(effects).toEqual(['shipped']);
    expect(attempts).toEqual([1]);
    expect(reads()).toBe(5);
  });

  test('goes back to the queue with its attempt, when the read never answers', async () => {
    let away = true;
    const { clock, worker, effects, attempts, row } = await world(() => away);
    const pass = worker.tick().catch((error: unknown) => error);
    await time.settles(pass, VISIBILITY_MS * 3, 50);
    expect(effects).toEqual([]);
    expect(await row()).toMatchObject({ state: 'ready', attempt: 0 });
    away = false;
    // Handed back for the next pass, not for this instant.
    clock.advance(1_000);
    const [execution] = await time.settles(worker.tick(), VISIBILITY_MS, 50);
    expect(execution?.outcome).toBe('completed');
    expect(effects).toEqual(['shipped']);
    expect(attempts).toEqual([1]);
  });

  test('is not waited for by a worker that stops, or has lost the lease', async () => {
    const stop = new AbortController();
    const steps = { list: () => Promise.reject(new Away('connection refused')) };
    const driver = { ...memoryJobDriver(), steps } as unknown as JobDriver;
    const reason = new Away('draining');
    const reading = takenOverSteps(
      driver,
      { runId: 'r' },
      { patienceMs: 60_000, signal: stop.signal },
    ).catch((error: unknown) => error);
    await time.flush();
    stop.abort(reason);
    expect(await time.settles(reading, 50)).toBe(reason);
  });
});
