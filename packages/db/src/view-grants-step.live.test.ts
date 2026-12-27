// A right taken away from a view while a migration rebuilds it outside a transaction: it stays taken,
// since what reads the rights and what gives them again are one transaction in every file. Skips
// unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import type { DbClient } from './client';
import { applyMigrationStep } from './migration-step';
import { openPartitionDatabase, type PartitionDatabase } from './partition-live-fixture';
import { run } from './partition-security-fixture';
import { raw } from './sql';
import { giveViewGrantsSql, keepViewGrantsSql } from './view-grants';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;

describe.skipIf(!hasPostgres)('live · postgres · a revoke beside a view that is rebuilt', () => {
  let database: PartitionDatabase;
  beforeAll(async () => {
    database = await openPartitionDatabase(url ?? '');
  });
  afterAll(() => database?.close());

  // Committed after the rights were read: they were given back to who had just lost them.
  test('a right taken away while a step runs statement by statement stays taken', async () => {
    const { migrator, serving, tool } = database;
    const other = database.as();
    await run(
      migrator,
      'create view rebuilt as select 1 as one',
      `grant select on rebuilt to ${serving}, ${tool}`,
    );
    let revoked: Promise<unknown> | undefined;
    const between: DbClient = {
      query: (fragment) => migrator.query(fragment),
      one: (fragment) => migrator.one(fragment),
      execute: async (query) => {
        // The other session is quick: its revoke is sent the moment the view is about to go.
        if (query.text.startsWith('drop view')) {
          revoked = run(other, `revoke select on rebuilt from ${tool}`).catch((error) => error);
          await Promise.race([revoked, Bun.sleep(300)]); // real-clock: Postgres queues the lock
        }
        return migrator.execute(query);
      },
    };
    await applyMigrationStep(between, {
      id: '20261227120000_rebuilt',
      up: '-- transaction: false',
      script: [
        '-- transaction: false',
        keepViewGrantsSql(['rebuilt']),
        'drop view if exists rebuilt;',
        'create view rebuilt as select 2 as one;',
        giveViewGrantsSql(['rebuilt']),
      ].join('\n'),
      lockTimeoutMs: 0,
      record: async () => {},
    });
    const held = await other.one<{ had: boolean; has: boolean }>(
      raw(
        `select has_table_privilege('${serving}', 'rebuilt', 'select') as had, has_table_privilege('${tool}', 'rebuilt', 'select') as has`,
      ),
    );
    // Either it was committed and holds, or it waited for the migration and says that it failed.
    const failed = (await revoked) instanceof UltimateError;
    expect({ ...held, failed }).toEqual({ had: true, has: failed, failed });
    await run(migrator, 'drop view rebuilt');
  });

  test('rights read in one transaction are given back in no other, and the error says which they were', async () => {
    const { migrator, serving } = database;
    const create = 'create view rebuilt as select 1 as one';
    await run(migrator, create, `grant select on rebuilt to ${serving}`);
    const alone = await run(
      migrator,
      keepViewGrantsSql(['rebuilt']),
      'drop view rebuilt',
      create,
      giveViewGrantsSql(['rebuilt']),
    ).catch((error) => error);
    expect(alone).toMatchObject({ meta: { sqlState: '25000' } });
    expect(String(alone.cause)).toContain(`select to ${serving}`);
    await run(migrator, 'drop view rebuilt');
  });
});
