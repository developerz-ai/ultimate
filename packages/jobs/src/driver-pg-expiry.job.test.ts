// The expiry scenarios against the pg driver and the embedded Postgres: the memory suite proves
// the logic, this proves `SQL_CLAIM`'s expiry arm. Opt-in (`.job.`): booting Postgres costs seconds.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { driverExpiryScenarios } from './driver-expiry-fixture';
import { postgresJobDriver } from './driver-pg';
import { embeddedPg } from './embedded-pg-fixture';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

describe('when expiry buries a row, on the pg driver', () => {
  driverExpiryScenarios('pg', {
    async driver() {
      const pg = await embeddedPg();
      await pg.reset();
      return postgresJobDriver({ executor: pg.executor });
    },
    async now() {
      const pg = await embeddedPg();
      const [row] = await pg.executor.query<{ ms: string }>(
        'select (extract(epoch from now()) * 1000)::bigint::text as ms',
        [],
      );
      return Number(row?.ms);
    },
    async elapse(_driver, ms) {
      await (await embeddedPg()).age(ms);
    },
  });

  // An older worker's nack takes `attempt` back to 0 and leaves `expires_at` set. Its rows are in the
  // table when this build first claims, so the claim reads the run's steps as well.
  test('pg: a row an older worker handed back is claimed when its run has a step, expired when not', async () => {
    const pg = await embeddedPg();
    await pg.reset();
    const row = async (key: string): Promise<{ readonly id: string; readonly run: string }> => {
      const [made] = await pg.executor.query<{ id: string; run: string }>(
        `insert into x_jobs (id, name, queue, input, idempotency_key, run_id, claims, expires_at)
         values (gen_random_uuid(), 'expiry.job', 'expiry', '{}', $1, gen_random_uuid(), 1,
                 now() - interval '1 second')
         returning id::text, run_id::text as run`,
        [key],
      );
      if (made === undefined) return expect.unreachable('the insert returns its row');
      return made;
    };
    const charged = await row('charged');
    const shed = await row('shed');
    await pg.executor.query(
      `insert into x_job_steps (run_id, name, status) values ($1::uuid, 'charge', 'completed')`,
      [charged.run],
    );
    const buried: string[] = [];
    const taken = await postgresJobDriver({ executor: pg.executor }).claim({
      queues: ['expiry'],
      limit: 10,
      visibilityTimeoutMs: 30_000,
      workerId: 'w-expiry',
      onExhausted: (rows) => buried.push(...rows.map((each) => each.id)),
    });
    expect(taken.map((each) => [each.id, each.steps?.map((step) => step.name)])).toEqual([
      [charged.id, ['charge']],
    ]);
    expect(buried).toEqual([shed.id]);
  });
});
