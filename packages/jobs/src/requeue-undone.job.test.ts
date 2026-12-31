// A retry of a run whose steps were undone, on the pg driver and the embedded Postgres: the
// statements. Opt-in (`.job.`).

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { postgresJobDriver } from './driver-pg';
import { SQL_JOB_REQUEUE } from './driver-pg-jobs-sql';
import { embeddedPg } from './embedded-pg-fixture';
import { requeueUndone } from './requeue-undone-fixture';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

afterAll(async () => {
  await (await embeddedPg()).close();
});

describe('a retry of a run whose steps were undone', () => {
  requeueUndone('pg', {
    clock: frozenClock('2026-12-29T00:00:00.000Z'),
    async driver() {
      const pg = await embeddedPg();
      await pg.reset();
      return postgresJobDriver({ executor: pg.executor });
    },
    async elapse(ms) {
      await (await embeddedPg()).age(ms);
    },
  });

  // Another retry and a cancel, both between this one's look at the row and its write.
  test('a run read as dead and cancelled since is retried as a cancelled one', async () => {
    const pg = await embeddedPg();
    await pg.reset();
    let between = async (): Promise<void> => undefined;
    const driver = postgresJobDriver({
      executor: {
        query: async (text, values) => {
          if (text === SQL_JOB_REQUEUE) await between();
          return pg.executor.query(text, values);
        },
      },
    });
    const { id, runId } = await driver.enqueue({
      ...{ name: 'checkout', queue: 'default', input: {}, idempotencyKey: 'k', maxAttempts: 1 },
    });
    const step = (name: string, startedAt: number, output: unknown) =>
      driver.steps.put({
        ...{ runId, name, status: 'completed', output, startedAt, completedAt: startedAt },
        attempts: 1,
      });
    const state = (to: string) =>
      pg.executor.query('update x_jobs set state = $2 where id = $1::uuid', [id, to]);
    await step('charge', 1, 'paid');
    await state('dead');
    between = async () => {
      await step('unwinding', 2, { error: 'stopped', cancelled: true });
      await step('compensate:charge', 3, null);
      await state('cancelled');
    };
    await driver.introspect?.requeue(id);
    // Forward again: the refunded charge is made anew, and nothing says the run is being undone.
    expect(await driver.steps.list(runId)).toEqual([]);
  });
});
