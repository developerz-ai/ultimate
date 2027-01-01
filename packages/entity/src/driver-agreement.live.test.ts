// `driver-agreement.test.ts` on a real server, through `Bun.SQL`'s own binds and decoding, over seeds
// that file does not ask. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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

describe.skipIf(!hasPostgres)('live · postgres · memory answers alike', () => {
  const entities = agreementEntities();
  let client: PostgresClient;
  const drop = () =>
    client.execute(raw('drop table if exists agreement_heads, agreement_lines cascade'));

  beforeAll(async () => {
    client = postgresClient({ url: adminUrl ?? '', profile: { max: 1 } });
    setDbClient(client);
    await drop();
    const { up } = generateMigration({
      entities: [entities.heads.$describe(), entities.lines.$describe()],
      name: 'agreement live',
    });
    for (const statement of statementsOf(up)) await client.execute(raw(statement));
  });

  afterAll(async () => {
    await drop();
    setDbClient(undefined);
    await client.close();
  });

  test(`${SEEDS * QUESTIONS} questions of ${SEEDS} tables`, async () => {
    const apart: unknown[] = [];
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed += 1) {
      await client.execute(raw('truncate agreement_heads, agreement_lines'));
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
