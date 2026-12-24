// `x jobs retry` against an enqueue of the same key that lands between its read of the key's holder and
// its update, over the embedded Postgres: refused with the holder's id, as if the read had seen it.
// Found by the simulator (statements of one call cut apart). Opt-in (`.job.`).

import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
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
