// The form-key cases on Postgres 17: the copy waits on, and lands by, a row two processes would
// share. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw, sql } from '@ultimat3/db';
import { formAgainCases } from './form-again-fixture';
import { formGateCases } from './form-gate-fixture';
import type { FormStore } from './form-harness-fixture';
import { postgresUnderTest } from './idempotency-tx-fixture';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_action_form_gate_live');

describe.skipIf(!hasPostgres)('live · postgres · form keys', () => {
  let admin: PostgresClient;
  let client: PostgresClient;

  beforeAll(async () => {
    admin = postgresClient({ url: url ?? '', role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    const probe = new URL(url ?? 'postgres://localhost/postgres');
    probe.pathname = `/${PROBE_DB}`;
    client = postgresClient({ url: probe.toString(), role: 'web', profile: { max: 6 } });
  });

  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin.close();
  });

  // The preload freezes this process in another year, and nothing here sets it right: a record's age
  // is told by the database's clock alone.
  const postgres = async (): Promise<FormStore> => {
    const { store, reset } = await postgresUnderTest(client);
    await reset();
    return {
      store,
      age: async (ms) => {
        const gone = sql`(${ms}::bigint * interval '1 millisecond')`;
        await client.execute(
          sql`update x_idempotency set created_at = created_at - ${gone}, settled_at = settled_at - ${gone}`,
        );
      },
    };
  };

  formGateCases('postgres', postgres);
  formAgainCases('postgres', postgres);
});
