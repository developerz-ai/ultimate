// The migrate step beside a fleet that is working (production, 2026-12: five deadlocks in 28 days,
// the job always the victim). A schema that is already current takes no table lock at all; one that
// needs DDL never holds one table while it waits for another, so a running step cannot lose to it.
//
// Skips unless `TEST_DATABASE_URL` is set — never `DATABASE_URL`: this file creates and drops a
// database.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { installLogSink, probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import { postgresJobDriver } from '@ultimat3/jobs';
import { frameworkTableNames } from './framework-schema';
import { applyLockedSchema } from './framework-schema-apply';

const url = Bun.env['TEST_DATABASE_URL'];
const describeLive = url === undefined ? describe.skip : describe;
const PROBE_DB = probeDatabaseName('x_schema_apply_probe');
const TIMEOUT_MS = 60_000;

const probeUrl = (): string => {
  const parsed = new URL(url ?? 'postgres://unset');
  parsed.pathname = `/${PROBE_DB}`;
  return parsed.href;
};

const admin = async <R = unknown>(
  statement: string,
  values: readonly unknown[] = [],
): Promise<readonly R[]> => {
  const sql = new Bun.SQL(url ?? '', { max: 1 });
  try {
    return [...(await sql.unsafe(statement, [...values]))] as R[];
  } finally {
    await sql.end();
  }
};

let client: PostgresClient | undefined;
const db = (): PostgresClient => client as PostgresClient;

beforeEach(async () => {
  await admin(`drop database if exists ${PROBE_DB} with (force)`);
  await sweepProbeDatabases({ query: admin }, PROBE_DB);
  await admin(`create database ${PROBE_DB}`);
  client = postgresClient({ url: probeUrl() });
  await applyLockedSchema(client);
}, TIMEOUT_MS);

afterEach(async () => {
  await client?.close();
  client = undefined;
}, TIMEOUT_MS);

afterAll(async () => {
  if (url !== undefined) await admin(`drop database if exists ${PROBE_DB} with (force)`);
}, TIMEOUT_MS);

/** A second session, pinned to one connection, as a running job's transaction is. */
async function session(): Promise<{
  readonly run: (statement: string) => Promise<unknown>;
  readonly end: () => Promise<void>;
}> {
  const pool = new Bun.SQL(probeUrl(), { max: 1 });
  const pinned = await pool.reserve();
  return {
    run: (statement) => pinned.unsafe(statement, []),
    end: async () => {
      await pinned.unsafe('rollback', []).catch(() => undefined);
      pinned.release();
      await pool.end();
    },
  };
}

const relations = async (): Promise<readonly string[]> =>
  (
    await db().query<{ readonly name: string }>(
      raw(
        "select relname as name from pg_class where relnamespace = 'public'::regnamespace order by 1",
      ),
    )
  ).map((row) => row.name);

/** One index as the catalog holds it, or `undefined` when there is none of that name. */
const indexOf = async (
  name: string,
): Promise<{ readonly valid: boolean; readonly definition: string } | undefined> =>
  (
    await db().query<{ readonly valid: boolean; readonly definition: string }>(
      raw(
        `select indisvalid as valid, pg_get_indexdef(indexrelid) as definition from pg_index where indexrelid = to_regclass('${name}')`,
      ),
    )
  )[0];

const codeOf = (error: unknown): string => {
  const { errno, code } = error as { readonly errno?: string; readonly code?: string };
  return errno ?? code ?? 'uncoded';
};

describeLive('live · the framework schema apply beside a working fleet', () => {
  test(
    'a schema that is already current takes no lock on any framework table',
    async () => {
      const other = await session();
      try {
        // Every framework table held in the strongest mode there is: any lock request on one of
        // them, a share for `create index if not exists` included, waits here.
        await other.run('begin');
        await other.run(`lock table ${frameworkTableNames().join(', ')} in access exclusive mode`);
        const started = performance.now();
        await applyLockedSchema(db());
        expect(performance.now() - started).toBeLessThan(2_000);
      } finally {
        await other.end();
      }
    },
    TIMEOUT_MS,
  );

  test(
    'the size of a table that somebody holds is a lost lock wait like any other, asked for again',
    async () => {
      await db().execute(raw('drop index x_jobs_run_idx'));
      const other = await session();
      try {
        await other.run('begin');
        await other.run('lock table x_jobs in access exclusive mode');
        let waits = 0;
        await applyLockedSchema(db(), {
          sleep: async () => {
            waits += 1;
            await other.run('commit');
          },
        });
        expect(waits).toBe(1);
      } finally {
        await other.end();
      }
      expect(await indexOf('x_jobs_run_idx')).toMatchObject({ valid: true });
    },
    TIMEOUT_MS,
  );

  test(
    'a step write that spans both tables is not the victim of an apply that needs DDL on both',
    async () => {
      // What a release that adds a column to x_jobs and an index to x_job_steps finds.
      await db().execute(raw('alter table x_jobs drop column progress'));
      await db().execute(raw('drop index x_job_steps_waiting_idx'));
      const job = await session();
      try {
        // SQL_STEP_PUT's order, held open between the two locks: the step row, then the job row.
        await job.run('begin');
        await job.run(
          `insert into x_job_steps (run_id, name, status) values ('${crypto.randomUUID()}', 's', 'completed')`,
        );
        const applying = applyLockedSchema(db()).then(
          () => 'applied',
          (error: unknown) => codeOf(error),
        );
        // Long enough for the apply to have asked for its first lock and be holding or waiting.
        await Bun.sleep(300); // real-clock: a lock wait inside Postgres, which no fake timer moves
        const step = await job
          .run('select 1 from x_jobs for share')
          .then(() => job.run('commit'))
          .then(
            () => 'committed',
            (error: unknown) => codeOf(error),
          );
        expect({ step, apply: await applying }).toEqual({ step: 'committed', apply: 'applied' });
      } finally {
        await job.end();
      }
      const present = await relations();
      expect(present).toContain('x_job_steps_waiting_idx');
      expect(await db().query(raw('select progress from x_jobs'))).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    'claims, steps and acks of the real driver run through repeated applies and none of them fails',
    async () => {
      const executor = dbExecutor(() => db());
      const driver = postgresJobDriver({ executor });
      const failures: string[] = [];
      let written = 0;
      let applying = true;
      const work = async (workerId: string): Promise<void> => {
        for (let n = 0; applying; n += 1) {
          try {
            const runId = crypto.randomUUID();
            await driver.enqueue({
              name: 'probe',
              queue: 'default',
              input: {},
              idempotencyKey: `${workerId}:${String(n)}`,
              runId,
              maxAttempts: 1,
            });
            const [claimed] = await driver.claim({
              queues: ['default'],
              workerId,
              limit: 1,
              visibilityTimeoutMs: 30_000,
            });
            if (claimed === undefined) continue;
            await driver.steps.put(
              {
                runId: claimed.runId,
                name: 'one',
                status: 'completed',
                startedAt: Date.now(),
                attempts: 1,
              },
              { job: claimed.name, jobId: claimed.id, workerId, claim: claimed.claim },
            );
            written += 1;
          } catch (error) {
            failures.push(codeOf(error));
          }
        }
      };
      const fleet = [work('w1'), work('w2'), work('w3'), work('w4')];
      const applies: string[] = [];
      for (let round = 0; round < 12; round += 1) {
        // Half the rounds find a current schema, half find one behind it on both tables.
        if (round % 2 === 1) {
          await db().execute(raw('drop index if exists x_job_steps_waiting_idx'));
          await db().execute(raw('drop index if exists x_jobs_run_idx'));
        }
        applies.push(
          await applyLockedSchema(db()).then(
            () => 'applied',
            (error: unknown) => codeOf(error),
          ),
        );
      }
      applying = false;
      await Promise.all(fleet);
      expect(failures).toEqual([]);
      expect(new Set(applies)).toEqual(new Set(['applied']));
      expect(written).toBeGreaterThan(0);
    },
    TIMEOUT_MS,
  );

  test(
    'what a hand dropped comes back on the next apply: a table, a column, an index, a setting',
    async () => {
      const before = await relations();
      await db().execute(raw('drop table x_job_steps'));
      await db().execute(raw('alter table x_outbox drop column claimed_by'));
      await db().execute(raw('drop index x_jobs_claim_idx'));
      await db().execute(raw('alter table x_jobs reset (fillfactor)'));
      await db().execute(
        raw('drop function x_meter_key_counted(text, text, text, text, timestamptz)'),
      );
      await applyLockedSchema(db());
      expect(await relations()).toEqual(before);
      const rows = await db().query<{ readonly fill: string; readonly fn: string | null }>(
        raw(
          "select array_to_string(reloptions, ',') as fill, to_regproc('x_meter_key_counted')::text as fn from pg_class where relname = 'x_jobs'",
        ),
      );
      expect(rows[0]).toEqual({ fill: 'fillfactor=80', fn: 'x_meter_key_counted' });
      expect(await db().query(raw('select claimed_by from x_outbox'))).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    'an index that takes longer to build than this role may run a statement is built all the same',
    async () => {
      await db().execute(raw('drop index x_accounts_user_id_idx'));
      // Every `create index` takes a second, standing in for a table that is large.
      await db().execute(
        raw(
          'create function slow_build() returns event_trigger language plpgsql as $$ begin perform pg_sleep(1); end $$',
        ),
      );
      await db().execute(
        raw(
          "create event trigger slow_build on ddl_command_start when tag in ('CREATE INDEX') execute function slow_build()",
        ),
      );
      const hurried = postgresClient({ url: probeUrl(), profile: { statementTimeoutMs: 200 } });
      try {
        await applyLockedSchema(hurried);
        // Lifted for the step alone: what this client sends next is bounded as it was.
        const after = await hurried.execute(raw('select pg_sleep(1)')).catch(codeOf);
        expect(after).toBe('X_DB_STATEMENT_TIMEOUT');
      } finally {
        await hurried.close();
      }
      expect(await indexOf('x_accounts_user_id_idx')).toMatchObject({ valid: true });
    },
    TIMEOUT_MS,
  );

  test(
    'an index a failed concurrent build left INVALID is dropped and built again, and said',
    async () => {
      const declared = await indexOf('x_accounts_user_id_idx');
      await db().execute(raw('drop index x_accounts_user_id_idx'));
      await db().execute(
        raw("insert into x_users (id, email) values (gen_random_uuid(), 'ada@example.test')"),
      );
      await db().execute(
        raw(
          "insert into x_accounts (id, user_id, provider, provider_account_id) select gen_random_uuid(), id, 'p', '1' from x_users",
        ),
      );
      const failed = await db()
        .execute(
          raw(
            'create index concurrently x_accounts_user_id_idx on x_accounts ((1 / (length(provider) - 1)))',
          ),
        )
        .then(
          () => 'built',
          () => 'failed',
        );
      expect(failed).toBe('failed');
      expect(await indexOf('x_accounts_user_id_idx')).toMatchObject({ valid: false });

      const lines: string[] = [];
      const restore = installLogSink((line) => lines.push(line));
      try {
        await applyLockedSchema(db());
      } finally {
        restore();
      }
      expect(await indexOf('x_accounts_user_id_idx')).toEqual(declared);
      expect(lines.filter((line) => line.includes('x_accounts_user_id_idx'))).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  test(
    'an index somebody is still building concurrently is left to them',
    async () => {
      await db().execute(raw('drop index x_accounts_user_id_idx'));
      const writer = await session();
      const operator = await session();
      let building: Promise<unknown> = Promise.resolve();
      try {
        // An open write holds the concurrent build in its first wait, the index made and INVALID.
        await writer.run('begin');
        await writer.run('lock table x_accounts in row exclusive mode');
        // `then`, or the driver never sends it: its query runs once somebody waits for it.
        building = operator
          .run('create index concurrently x_accounts_user_id_idx on x_accounts (user_id)')
          .then(() => undefined);
        const deadline = performance.now() + 10_000;
        while ((await indexOf('x_accounts_user_id_idx')) === undefined) {
          expect(performance.now()).toBeLessThan(deadline);
          await Bun.sleep(20); // real-clock: a build inside Postgres, which no fake timer moves
        }
        await applyLockedSchema(db(), { retries: 0 });
        await writer.run('commit');
        await building;
      } finally {
        await writer.end();
        await building.catch(() => undefined);
        await operator.end();
      }
      expect(await indexOf('x_accounts_user_id_idx')).toMatchObject({ valid: true });
    },
    TIMEOUT_MS,
  );
});
