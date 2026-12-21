// Single responsibility: issue #340's exact shape, end to end — a database carrying an extension
// in `public` must produce ZERO drift findings, while a table nobody declared must STILL be
// reported. The only file here that drives `introspectSchema()` and `diffSchema()` together,
// because the fix is in the first and the symptom was in the second; on the real embedded catalog
// since issue #1781, because canned rows could not say whether Postgres agrees.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { appTables, diffSchema } from './drift';
import { introspectSchema, type SchemaDescription } from './introspect';
import { pgliteClient } from './pglite';
import { raw } from './sql';
import { statementsOf } from './statement-split';

// A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
const PGLITE_BOOT_MS = 30_000;
const client = pgliteClient({ extensions: ['pg_stat_statements'] });
const apply = async (script: string): Promise<void> => {
  for (const statement of statementsOf(script)) await client.execute(raw(statement));
};

/**
 * The exact row `create extension` writes for a relation it owns. By hand because no bundle PGlite
 * ships installs a TABLE — `postgis`' `spatial_ref_sys` is the real one — and a table is the kind
 * only the ownership rule can exclude. `plpgsql` is the extension every database already has.
 */
const ownedByExtension = (table: string): string => `
  insert into pg_depend (classid, objid, objsubid, refclassid, refobjid, refobjsubid, deptype)
  select 'pg_class'::regclass, '${table}'::regclass, 0, 'pg_extension'::regclass,
         (select oid from pg_extension where extname = 'plpgsql'), 0, 'e';
`;

/** What the newest migration's snapshot declares: one app table, nothing else. */
const DECLARED: SchemaDescription = {
  tables: [
    {
      schema: 'public',
      name: 'posts',
      columns: [{ name: 'id', dataType: 'text', nullable: true, default: null, position: 1 }],
      primaryKey: [],
      indexes: [],
      foreignKeys: [],
    },
  ],
};

afterAll(async () => {
  await client.close();
});

afterEach(async () => {
  // The real extension drops its own members; the hand-written row goes before its table, because
  // `drop table` on an extension member is refused while the row stands.
  await apply(`
    drop extension if exists pg_stat_statements;
    delete from pg_depend where deptype = 'e' and classid = 'pg_class'::regclass
      and objid in (select oid from pg_class where relname = 'spatial_ref_sys');
    drop table if exists posts, scratch, spatial_ref_sys;
  `);
});

describe('drift against a database carrying an extension in `public` (issue #340)', () => {
  test(
    'an extension-owned relation is invisible to the audit, so the deploy is not refused',
    async () => {
      // The CNPG/RDS/Supabase shape: `create extension pg_stat_statements` in `public`, so the
      // extension's relations sit beside the app's tables in every database — and a table an
      // extension owns too, which no "views are not app schema" rule alone would exclude.
      await apply(`
        create table posts (id text);
        create extension pg_stat_statements schema public;
        create table spatial_ref_sys (srid int primary key);
        ${ownedByExtension('spatial_ref_sys')}
      `);

      const live = await introspectSchema({ client });
      const report = diffSchema(appTables(live), DECLARED);

      expect(live.tables.map((t) => t.name)).toEqual(['posts']);
      expect(report.differences).toEqual([]);
      expect(report.ok).toBe(true);
    },
    PGLITE_BOOT_MS,
  );

  test('a table nobody declared is still `unexpected-table` — the audit keeps its teeth', async () => {
    // `scratch` was created by hand: no extension owns it.
    await apply('create table posts (id text); create table scratch (id text);');

    const live = await introspectSchema({ client });
    const report = diffSchema(appTables(live), DECLARED);

    expect(report.ok).toBe(false);
    expect(report.differences).toEqual([
      {
        kind: 'unexpected-table',
        table: 'scratch',
        column: null,
        cause: 'table "scratch" is not present in any migration',
        fix: `psql "$DATABASE_URL" -c '\\d "scratch"'   # nothing declares it: put create table if not exists "scratch" (…) in a migration, then x db migrate — or, if nothing owns it, run drop table "scratch"; here`,
      },
    ]);
  });

  test('an explicit `exclude` cannot bring an extension-owned relation back into the audit', async () => {
    await apply(`
      create table posts (id text);
      create table spatial_ref_sys (srid int primary key);
      ${ownedByExtension('spatial_ref_sys')}
    `);

    // The caller replaces the `x_migrations` default; the derived set is never a caller's to
    // override, because an extension's relation is not app schema in any deployment.
    const live = await introspectSchema({ client, exclude: ['something_else'] });

    expect(live.tables.map((t) => t.name)).toEqual(['posts']);
  });
});
