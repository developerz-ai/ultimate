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
    const oid = (): Promise<unknown> => other.one(raw(`select 'rebuilt'::regclass::oid as oid`));
    const named = await oid();
    let revoked: Promise<unknown> | undefined;
    const waiting = async (): Promise<boolean> =>
      (
        await database.server.one<{ n: number }>(
          raw(`select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
            where not l.granted and a.datname = '${database.name}' and a.query like 'revoke select%'`),
        )
      )?.n === 1;
    const between: DbClient = {
      query: (fragment) => migrator.query(fragment),
      one: (fragment) => migrator.one(fragment),
      execute: async (query) => {
        // The other session is quick: its revoke is there before the view goes.
        if (query.text.startsWith('drop view')) {
          revoked = run(other, `revoke select on rebuilt from ${tool}`).catch((error) => error);
          const limit = performance.now() + 4000;
          while (!(await waiting())) {
            if (performance.now() > limit) return expect.unreachable('the revoke never waited');
            await Bun.sleep(10); // real-clock: Postgres queues the lock, in another process
          }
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
    const may = (): Promise<unknown> =>
      other.one(
        raw(
          `select has_table_privilege('${serving}', 'rebuilt', 'select') as serving, has_table_privilege('${tool}', 'rebuilt', 'select') as tool`,
        ),
      );
    // It waited for the migration, which wrote the view's row and replaced the view, and says that it
    // failed: nobody is told that a right is gone.
    const failed = await revoked;
    expect(failed).toBeInstanceOf(UltimateError);
    expect(String((failed as UltimateError).cause)).toContain('tuple concurrently updated');
    expect(await oid()).not.toEqual(named);
    expect(await may()).toEqual({ serving: true, tool: true });
    // Made again, on the view that is there, it holds.
    await run(other, `revoke select on rebuilt from ${tool}`);
    expect(await may()).toEqual({ serving: true, tool: false });
    await run(migrator, 'drop view rebuilt');
  });

  // By `public, app` a bare name is of the view in `app`, where nothing before that has the name.
  test.each([
    [
      'the path is of the session: the rebuild goes back',
      'set search_path = public, pathed',
      '',
      1,
    ],
    [
      'the step sets the path: the rebuild goes back',
      'reset search_path',
      'set search_path = public, pathed;',
      1,
    ],
    [
      'a temporary table shadows the view, and the index is on that: the rebuild stays',
      'set search_path = public, pathed; create temp table totals as select 1 as one union all select 1',
      '',
      2,
    ],
  ])(
    'an index that the new rows refuse, and the rebuild of its view: %s',
    async (_, before, own, n) => {
      const { migrator, server, owner } = database;
      const rows = async (): Promise<unknown> =>
        migrator.one(raw('select count(*)::int as n from pathed.totals'));
      const view = (body: string): string => `create materialized view pathed.totals as ${body}`;
      await run(server, `create schema pathed authorization ${owner}`);
      await run(migrator, view('select 1 as one'), ...before.split('; '));
      const refused = await applyMigrationStep(migrator, {
        id: '20261227130000_totals',
        up: '-- transaction: false',
        script: [
          '-- transaction: false',
          own,
          keepViewGrantsSql(['totals']),
          'drop materialized view pathed.totals;',
          `${view('select 1 as one union all select 1')};`,
          giveViewGrantsSql(['totals']),
          'create unique index totals_one_key on totals (one);',
        ].join('\n'),
        lockTimeoutMs: 0,
        record: async () => {},
      }).catch((error: unknown) => error);
      expect(refused).toMatchObject({ meta: { sqlState: '23505' } });
      expect(await rows()).toEqual({ n });
      await run(migrator, 'drop table if exists pg_temp.totals', 'reset search_path');
      await run(migrator, 'drop schema pathed cascade');
    },
  );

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
