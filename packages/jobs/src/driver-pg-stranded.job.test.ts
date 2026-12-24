// What one look for stranded runs may cost: a claim pass waits on it, on every worker at once, so a
// backlog of cancelled runs an older release undid is written in batches and never in one statement.
// Which runs it finds is `roll.job.test.ts`'s. Opt-in (`.job.`): the embedded Postgres.

import { beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { NEXT_RUN_STEP } from './driver-enqueue';
import { nextRunWaits, nextRunWaitsOnAny } from './driver-pg-next-run-sql';
import { SQL_STRANDED_CANCELLED, startStrandedPg } from './driver-pg-stranded';
import { embeddedPg } from './embedded-pg-fixture';
import { UNWINDING_STEP } from './errors-saga';
import { OWES_UNDO } from './steps-owed';

/** The embedded Postgres boot rides the first test: the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

const NAMES = ['checkout'];

describe('cancelled runs an older release undid', () => {
  let exec: PgExecutor;
  beforeEach(async () => {
    const pg = await embeddedPg();
    await pg.reset();
    exec = pg.executor;
  });

  /** `count` of them, dead, their marks and undone charges beside them. */
  const undone = async (count: number): Promise<void> => {
    await exec.query(
      `insert into x_jobs (id, name, queue, input, idempotency_key, run_id, max_attempts, state, debounced_id)
       select gen_random_uuid(), 'checkout', 'default', '{}', 'k' || i, gen_random_uuid(), 3, 'dead',
              gen_random_uuid()
         from generate_series(1, $1::int) i`,
      [count],
    );
    await exec.query(
      `insert into x_job_steps (run_id, name, status, output, attempts, event)
       select j.run_id, s.name, 'completed', s.output::jsonb, 1, s.event
         from x_jobs j, (values ('charge', '1', $1::text), ('compensate:charge', '1', null),
                                ($2::text, '{"error":"x","cancelled":true}', null))
                as s(name, output, event)`,
      [OWES_UNDO, UNWINDING_STEP],
    );
  };
  const left = async (): Promise<number> => {
    const sql = `select count(*)::int as n from x_jobs where state = 'dead'`;
    return Number((await exec.query<{ n: number }>(sql, []))[0]?.n);
  };

  test('one statement writes no more than it is asked to', async () => {
    await undone(30);
    expect(await exec.query(SQL_STRANDED_CANCELLED, [NAMES, 20])).toEqual([{ ended: 20 }]);
    expect(await left()).toBe(10);
    expect(await exec.query(SQL_STRANDED_CANCELLED, [NAMES, 20])).toEqual([{ ended: 10 }]);
    expect(await left()).toBe(0);
  });

  test('one still owed its undo is no cancelled run yet: it stays where a person looks', async () => {
    await undone(3);
    await exec.query(
      `delete from x_job_steps where name = 'compensate:charge'
          and run_id = (select run_id from x_jobs limit 1)`,
      [],
    );
    await startStrandedPg(exec, NAMES, 50);
    expect(await left()).toBe(1);
  });

  // Two shapes of one question, for two plans (`nextRunWaitsOnAny` says why): one answer.
  test('whether an edit waits on a run reads the same of one row and of all of them', async () => {
    await undone(5);
    // `attempts` of the record: 0, or below it for each request that met it, waits; 1 was started.
    await exec.query(
      `insert into x_job_steps (run_id, name, status, attempts)
       select run_id, case when k = 'k4' then 'other' else $1::text end, 'cleared',
              case k when 'k1' then 0 when 'k2' then -2 else 1 end
         from (select run_id, idempotency_key as k from x_jobs) j
        where k in ('k1', 'k2', 'k3', 'k4')`,
      [NEXT_RUN_STEP],
    );
    const rows = await exec.query(
      `select x_jobs.idempotency_key as key, ${nextRunWaits('x_jobs')} as one,
              ${nextRunWaitsOnAny('x_jobs')} as any from x_jobs order by 1`,
      [],
    );
    expect(rows).toEqual(
      ['k1', 'k2', 'k3', 'k4', 'k5'].map((key) => {
        const waits = key === 'k1' || key === 'k2';
        return { key, one: waits, any: waits };
      }),
    );
  });

  test('a look goes on past a full batch, and ends on a bound of its own', async () => {
    const asked: number[] = [];
    const full = (batches: number): PgExecutor => ({
      query: <R>(sql: string, [, limit]: readonly unknown[]) => {
        if (sql !== SQL_STRANDED_CANCELLED) return Promise.resolve([{ started: 0 }] as R[]);
        asked.push(Number(limit));
        return Promise.resolve([{ ended: asked.length <= batches ? limit : 0 }] as R[]);
      },
    });
    await startStrandedPg(full(2), NAMES, 50);
    expect(asked).toHaveLength(3);
    asked.length = 0;
    await startStrandedPg(full(1_000), NAMES, 50);
    expect(asked).toEqual([1_000, 1_000, 1_000, 1_000, 1_000]);
  });
});
