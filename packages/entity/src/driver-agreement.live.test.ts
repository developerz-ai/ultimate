// `driver-agreement.test.ts` on a real server, through `Bun.SQL`'s own binds and decoding, over seeds
// that file does not ask. In a database of its own: two runs at once would empty each other's tables
// between the rows and the questions. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import {
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import { memoryDriver } from './database';
import { agreementEntities, disagreements } from './driver-agreement-fixture';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;

const FIRST_SEED = 1_001;
const SEEDS = 60;
const QUESTIONS = 40;
/** Past Bun's five seconds: `create database` waits for a busy disk. */
const SETUP_MS = 60_000;

describe.skipIf(!hasPostgres)('live · postgres · memory answers alike', () => {
  const entities = agreementEntities();
  const name = probeDatabaseName('x_entity_agreement');
  let admin: PostgresClient | undefined;
  let client: PostgresClient | undefined;

  beforeAll(async () => {
    const server = postgresClient({ url: adminUrl ?? '', profile: { max: 1 } });
    admin = server;
    // What a run that was cut off left on the server: its `afterAll` never came.
    await sweepProbeDatabases(
      { query: (text, values) => server.query({ text, values: [...values] }) },
      name,
    );
    await server.execute(raw(`create database ${name}`));
    const own = new URL(adminUrl ?? '');
    own.pathname = `/${name}`;
    client = postgresClient({ url: own.href, profile: { max: 1 } });
    setDbClient(client);
    const { up } = generateMigration({
      entities: [entities.heads.$describe(), entities.lines.$describe()],
      name: 'agreement live',
    });
    for (const statement of statementsOf(up)) await client.execute(raw(statement));
  }, SETUP_MS);

  afterAll(async () => {
    setDbClient(undefined);
    try {
      await client?.close();
      await admin?.execute(raw(`drop database if exists ${name} with (force)`));
    } finally {
      await admin?.close();
    }
  }, SETUP_MS);

  test(`${SEEDS * QUESTIONS} questions of ${SEEDS} tables`, async () => {
    const apart: unknown[] = [];
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed += 1) {
      await client?.execute(raw('truncate agreement_heads, agreement_lines'));
      apart.push(
        ...(await disagreements(
          entities,
          () => [memoryDriver(), postgresDriver()],
          seed,
          QUESTIONS,
        )),
      );
    }
    expect(apart).toEqual([]);
  }, 60_000);
});

afterAll(() => {
  clearRegistry();
});
