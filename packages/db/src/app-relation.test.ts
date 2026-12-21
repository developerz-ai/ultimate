// Single responsibility: `nonAppRelations()` against the real embedded catalog — which relations
// Postgres itself says are not app schema. A recording client pinned only the predicate's TEXT
// (issue #1781); every case here builds the relation and asks the catalog it reads.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { DbStatementEvent } from '@ultimat3/core';
import { resetInstrumentation, subscribe } from '@ultimat3/core';
import { nonAppRelations } from './app-relation';
import { pgliteClient } from './pglite';
import { raw } from './sql';
import { statementsOf } from './statement-split';

// A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
const PGLITE_BOOT_MS = 30_000;
// `file_fdw` because a foreign table needs a wrapper, and it is the one contrib bundle that is one.
const client = pgliteClient({ extensions: ['pg_stat_statements', 'file_fdw'] });
const apply = async (script: string): Promise<void> => {
  for (const statement of statementsOf(script)) await client.execute(raw(statement));
};

/**
 * The exact row `create extension` writes for a relation it owns. By hand because no bundle PGlite
 * ships installs a TABLE, and a table is the kind only the ownership rule can exclude; `plpgsql` is
 * the extension every database already has.
 */
const ownedByExtension = (table: string): string => `
  insert into pg_depend (classid, objid, objsubid, refclassid, refobjid, refobjsubid, deptype)
  select 'pg_class'::regclass, '${table}'::regclass, 0, 'pg_extension'::regclass,
         (select oid from pg_extension where extname = 'plpgsql'), 0, 'e';
`;

// The boot is paid here, under its own timeout: the first statement of a `beforeEach` gets 5 s.
beforeAll(() => client.ping(), PGLITE_BOOT_MS);

afterAll(async () => {
  await client.close();
});

// Every case starts from an empty schema of its own, so no relation one case built answers another.
beforeEach(async () => {
  await apply('drop schema if exists ar cascade; create schema ar; set search_path = ar, public;');
});

afterEach(async () => {
  // The real extension drops its own members; the hand-written rows go next, because `drop …
  // cascade` on an extension member is refused while one stands.
  await apply(`
    drop extension if exists pg_stat_statements;
    delete from pg_depend where deptype = 'e' and classid = 'pg_class'::regclass
      and objid in (select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace
                    where n.nspname = 'ar');
  `);
});

describe('nonAppRelations · the real embedded catalog', () => {
  test(
    'answers what an extension installed, in name order, and never the app table beside it',
    async () => {
      // Issue #340's shape: the extension lands in the app's own schema.
      await apply(`
        create table posts (id int primary key);
        create extension pg_stat_statements schema ar;
        create table spatial_ref_sys (srid int primary key);
        ${ownedByExtension('ar.spatial_ref_sys')}
      `);

      expect(await nonAppRelations(client, 'ar')).toEqual([
        'pg_stat_statements',
        'pg_stat_statements_info',
        'spatial_ref_sys',
      ]);
    },
    PGLITE_BOOT_MS,
  );

  test('a schema holding only app tables answers nothing, not `undefined`', async () => {
    await apply('create table posts (id int primary key); create table tags (id int);');
    expect(await nonAppRelations(client, 'ar')).toEqual([]);
  });

  test('the schema is bound, never spliced, and a relation of another schema is not read', async () => {
    await apply(`
      create view ar.mine as select 1 as one;
      drop schema if exists tenant_a cascade;
      create schema tenant_a;
      create view tenant_a.theirs as select 1 as one;
    `);
    const seen: DbStatementEvent[] = [];
    const off = subscribe('db.statement', (event) => void seen.push(event.payload));
    try {
      expect(await nonAppRelations(client, 'tenant_a')).toEqual(['theirs']);
    } finally {
      off();
      resetInstrumentation();
      await apply('drop schema tenant_a cascade');
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]?.values).toEqual(['tenant_a']);
    expect(seen[0]?.text).not.toContain('tenant_a');
  });

  // The whole point of issue #340's fix: an extension may install a relation under ANY name, so a
  // `like 'pg_%'` rule covers `pg_stat_statements` and misses `spatial_ref_sys`.
  test('ownership is read out of `pg_depend`, never guessed from a name', async () => {
    await apply(`
      create table pg_stats_app (id int primary key);
      create table spatial_ref_sys (srid int primary key);
      ${ownedByExtension('ar.spatial_ref_sys')}
    `);
    expect(await nonAppRelations(client, 'ar')).toEqual(['spatial_ref_sys']);
  });

  // A view reaches `information_schema.columns` while the index query fences on `relkind = 'r'` —
  // so it arrived as a table with no primary key and no indexes, which cannot be true.
  test('a view, a materialised view and a foreign table are disqualified; tables are not', async () => {
    await apply(`
      create extension if not exists file_fdw;
      create server if not exists ar_files foreign data wrapper file_fdw;
      create table posts (id int primary key);
      create table events (at date not null) partition by range (at);
      create view recent as select id from posts;
      create materialized view ranked as select id from posts;
      create foreign table imported (a int) server ar_files options (filename '/dev/null');
    `);
    expect(await nonAppRelations(client, 'ar')).toEqual(['imported', 'ranked', 'recent']);
  });

  // Its parent is what migrations declare; counted, every partition was `unexpected-table`. The
  // partitions carry no date in their names and an ordinary table does, so a rule reading the name
  // (`_2026_11`, a parent's prefix) instead of `relispartition` answers the wrong set.
  test('a partition is disqualified by the catalog, a sub-partition too, the parent never', async () => {
    await apply(`
      create table events (at date not null, kind text not null) partition by range (at);
      create table hot partition of events
        for values from ('2026-11-01') to ('2026-12-01') partition by list (kind);
      create table clicks partition of hot for values in ('click');
      create table events_2026_10 (at date not null);
    `);
    expect(await nonAppRelations(client, 'ar')).toEqual(['clicks', 'hot']);
  });
});
