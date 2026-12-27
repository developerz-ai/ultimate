// A step still running when the body beside it is over (`steps-in-flight-fixture.ts`,
// `steps-left-behind-fixture.ts`), on the pg driver and a real server: a pool of sessions, where the
// embedded database (`.job.test.ts`) runs one statement at a time. Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, describe, setDefaultTimeout } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import { postgresJobDriver } from './driver-pg';
import { SQL_JOBS_TABLE } from './driver-pg-sql';
import { catalogOf } from './embedded-pg-fixture';
import { postgresEventBus } from './events-pg';
import { useFakeTime } from './fake-time-fixture';
import type { EndingsHarness } from './saga-endings-fixture';
import { stepsCutShort } from './steps-cut-short-fixture';
import { stepsHeldAround } from './steps-held-around-fixture';
import { stepsInFlight } from './steps-in-flight-fixture';
import { stepsLateWrites } from './steps-late-write-fixture';
import { stepsLeftBehind } from './steps-left-behind-fixture';
import { stepsThatLose } from './steps-losers-fixture';
import { stepsInOrder } from './steps-order-fixture';
import { stepsWokenFor } from './steps-woken-for-fixture';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const PROBE_DB = probeDatabaseName('x_jobs_in_flight_live');

/** Creating the database and its tables rides the first scenario. */
setDefaultTimeout(60_000);

describe.skipIf(url === '')('live · postgres · a step still running when its body is over', () => {
  let admin: PostgresClient;
  let client: PostgresClient;
  let catalog: Awaited<ReturnType<typeof catalogOf>>;
  const query = <R>(text: string, values: readonly unknown[]): Promise<readonly R[]> =>
    client.query<R>({ text, values });
  const executor: PgExecutor = { query };

  beforeAll(async () => {
    admin = postgresClient({ url, role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    const own = new URL(url);
    own.pathname = `/${PROBE_DB}`;
    client = postgresClient({ url: own.toString(), role: 'web', profile: { max: 4 } });
    for (const statement of SQL_JOBS_TABLE.split(';')) {
      if (statement.trim().length > 0) await client.execute(raw(statement));
    }
    catalog = await catalogOf(query);
  });

  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin.close();
  });

  const harness: EndingsHarness = {
    async driver() {
      for (const table of catalog.tables) await query(`delete from ${table}`, []);
      return postgresJobDriver({ executor });
    },
    async now() {
      const [row] = await query<{ ms: string }>(
        'select (extract(epoch from now()) * 1000)::bigint::text as ms',
        [],
      );
      return Number(row?.ms);
    },
    async elapse(_driver, ms) {
      for (const statement of catalog.age) await query(statement, [ms]);
    },
    time: useFakeTime(),
  };
  stepsInFlight('real pg', harness);
  stepsLateWrites('real pg', harness);
  stepsLeftBehind('real pg', harness);
  stepsHeldAround('real pg', harness);
  stepsInOrder('real pg', harness);
  stepsWokenFor('real pg', harness);
  stepsThatLose('real pg', harness);
  stepsCutShort('real pg', harness, {
    bus: async () => postgresEventBus({ executor, wakes: true }),
  });
});
