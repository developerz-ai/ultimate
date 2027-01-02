// `write-transaction-fixture.ts` on a server, where a copy is a COPY and the savepoints are its own.
// Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe } from 'bun:test';
import {
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import { postgresRepo } from './pg-driver';
import { postgresTransactor } from './pg-transactor';
import { clearRegistry } from './registry';
import { judged, wide, writesOfAnEndedScope } from './write-transaction-fixture';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const DROP = 'drop table if exists wt_wide, wt_judged';

afterAll(() => {
  clearRegistry();
});

describe.skipIf(!hasPostgres)('live · postgres', () => {
  let client: PostgresClient;

  beforeAll(async () => {
    client = postgresClient({ url: url ?? '', role: 'web', profile: { max: 2 } });
    setDbClient(client);
    await client.execute(raw(DROP));
    const { up } = generateMigration({
      entities: [wide.$describe(), judged.$describe()],
      name: 'write transaction live',
    });
    for (const statement of statementsOf(up)) await client.execute(raw(statement));
  });

  afterAll(async () => {
    await client.execute(raw(DROP));
    setDbClient(undefined);
    await client.close();
  });

  writesOfAnEndedScope('postgres', () => ({
    transactor: postgresTransactor(),
    wide: postgresRepo(wide),
    judged: postgresRepo(judged),
    clear: () => client.execute(raw('truncate wt_wide, wt_judged')),
  }));
});
