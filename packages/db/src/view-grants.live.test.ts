// A right granted on a view by another session while a migration rebuilds it: refused aloud, never
// given to the view that is about to go. Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  openPartitionDatabase,
  type PartitionDatabase,
  startedWhileHeld,
} from './partition-live-fixture';
import { run } from './partition-security-fixture';
import { giveViewGrantsSql, keepViewGrantsSql } from './view-grants';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;

describe.skipIf(!hasPostgres)('live · postgres · a grant beside a view that is rebuilt', () => {
  let database: PartitionDatabase;
  beforeAll(async () => {
    database = await openPartitionDatabase(url ?? '');
  });
  afterAll(() => database?.close());

  test.each(['view', 'materialized view'])(
    'one on the %s waits for the migration, and then fails',
    async (kind) => {
      const { migrator, tool } = database;
      const other = database.as();
      const create = `create ${kind} rebuilt as select 1 as one`;
      await run(migrator, create);
      const outcome = await startedWhileHeld(
        database,
        [keepViewGrantsSql(['rebuilt'])],
        () => run(other, `grant select on rebuilt to ${tool}`),
        [`drop ${kind} rebuilt`, create, giveViewGrantsSql(['rebuilt'])],
      );
      expect(outcome).toMatchObject({ meta: { sqlState: 'XX000' } });
      // Made again, as its error asks, it is on the view that is there.
      await run(other, `grant select on rebuilt to ${tool}`);
      await run(database.as(tool), 'select one from rebuilt');
      await run(migrator, `drop ${kind} rebuilt`);
    },
  );
});
