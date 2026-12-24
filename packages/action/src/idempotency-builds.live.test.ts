// A keyed write retried on another build (`idempotency-builds-fixture.ts`), over Postgres 17 and a
// pool, as two pods of a roll share it. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import { buildPairs } from './idempotency-builds-fixture';
import { postgresUnderTest } from './idempotency-tx-fixture';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const PROBE_DB = probeDatabaseName('x_action_builds_live');

describe.skipIf(url === '')('live · postgres · a keyed write retried on another build', () => {
  let admin: PostgresClient;
  let client: PostgresClient;
  let under: Awaited<ReturnType<typeof postgresUnderTest>>;

  beforeAll(async () => {
    admin = postgresClient({ url, role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    const probe = new URL(url);
    probe.pathname = `/${PROBE_DB}`;
    client = postgresClient({ url: probe.toString(), role: 'web', profile: { max: 4 } });
    under = await postgresUnderTest(client);
  });
  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin.close();
  });

  buildPairs('postgres', async () => {
    await under.reset();
    return under.store;
  });
});
