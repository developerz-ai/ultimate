// A renamed column on a real Postgres, rows in it, each case in a schema of one database of its own:
// `column-rename-fixture.ts`. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, beforeEach, describe, test } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import { proveRename, RENAMES } from './column-rename-fixture';
import { dbExecutor } from './db-executor';
import { raw } from './sql';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_col_rename');

const connect = (database?: string): PostgresClient => {
  const parsed = new URL(url ?? 'postgres://localhost/postgres');
  if (database !== undefined) parsed.pathname = `/${database}`;
  // Two: the migration lock is held by a connection of its own.
  return postgresClient({ url: parsed.toString(), role: 'migrate', profile: { max: 2 } });
};

describe.skipIf(!hasPostgres)('live · postgres · a renamed column keeps its values', () => {
  let admin: PostgresClient;
  let client: PostgresClient;
  const drop = (): Promise<unknown> =>
    admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));

  beforeAll(async () => {
    admin = connect();
    await drop();
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    client = connect(PROBE_DB);
  });
  afterAll(async () => {
    await client?.close();
    await drop();
    await admin.close();
  });
  beforeEach(async () => {
    await client.execute(raw('drop schema public cascade'));
    await client.execute(raw('create schema public'));
  });

  for (const [what, given] of Object.entries(RENAMES)) {
    test(what, () => proveRename(client, given));
  }
});
