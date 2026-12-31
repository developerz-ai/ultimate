// `x jobs retry` against an enqueue of the same key, or another retry and its whole run, that lands between
// its read and its update, over the embedded Postgres: refused, as if the read had seen it.
// Found by the simulator (statements of one call cut apart). Opt-in (`.job.`).

import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { claimOf } from './driver';
import { postgresJobDriver } from './driver-pg';
import { SQL_JOB_REQUEUE } from './driver-pg-jobs-sql';
import { embeddedPg } from './embedded-pg-fixture';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

afterAll(async () => {
  await (await embeddedPg()).close();
});

test('a key taken between the read and the update is X_JOB_DUPLICATE, and nothing moves', async () => {
  const pg = await embeddedPg();
  await pg.reset();
  const request = {
    name: 'checkout',
    queue: 'default',
    input: {},
    idempotencyKey: 'k',
    maxAttempts: 3,
  };
  const other = postgresJobDriver({ executor: pg.executor });
  let taken: string | undefined;
  const executor: PgExecutor = {
    query: async (text, values) => {
      if (text === SQL_JOB_REQUEUE) taken = (await other.enqueue(request)).id;
      return pg.executor.query(text, values);
    },
  };
  const driver = postgresJobDriver({ executor });
  const { id } = await driver.enqueue(request);
  await driver.introspect?.cancel?.(id);

  const refused = await driver.introspect?.requeue(id).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refused).toMatchObject({ code: 'X_JOB_DUPLICATE' });
  expect(String(refused)).toContain(taken ?? 'the key was taken');
  expect((await driver.introspect?.job(id))?.state).toBe('cancelled');
});

test('a job another retry ran to its end between the read and the update is not run once more', async () => {
  const pg = await embeddedPg();
  await pg.reset();
  const other = postgresJobDriver({ executor: pg.executor });
  const { id } = await other.enqueue({
    ...{ name: 'checkout', queue: 'default', input: {}, idempotencyKey: 'k', maxAttempts: 1 },
  });
  const how = { queues: ['default'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w' };
  const claimed = async () => {
    const [held] = await other.claim(how);
    return claimOf(held ?? expect.unreachable('the row was claimable'));
  };
  await other.nack(id, { ...(await claimed()), delayMs: 0, deadLetter: true });
  const executor: PgExecutor = {
    query: async (text, values) => {
      if (text === SQL_JOB_REQUEUE) {
        await other.introspect?.requeue(id);
        await other.ack(id, await claimed());
      }
      return pg.executor.query(text, values);
    },
  };
  await expect(postgresJobDriver({ executor }).introspect?.requeue(id)).rejects.toMatchObject({
    code: 'X_JOB_NOT_REQUEUEABLE',
  });
  expect((await other.introspect?.job(id))?.state).toBe('done');
});
