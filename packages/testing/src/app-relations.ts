// Every name of the app's database a statement can read a row from, off the catalog: what the tenant
// proof looks for beside a read of `x_users` (`tenant-evidence.ts`).

import type { DbClient } from '@ultimat3/db';

/** Relations and functions by client, asked once: the schema does not move during a pass. */
const catalogs = new WeakMap<DbClient, Promise<readonly string[]>>();

/**
 * Every table, view and function of the app's database, an extension's functions left out. Read from
 * the catalog, not from the SQL's `from` and `join`: a view, a function in a select list and a table
 * behind a subquery's comma are all somewhere a tenant's row comes from, and none of them is declared.
 */
export function appRelations(client: DbClient): Promise<readonly string[]> {
  let known = catalogs.get(client);
  if (known === undefined) {
    known = import('@ultimat3/db').then(async ({ sql }) => {
      const rows = await client.query<{ name: string }>(sql`
        select c.relname::text as name from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
         where c.relkind in ('r', 'p', 'v', 'm', 'f')
           and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        union
        select p.proname::text as name from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
         where n.nspname not in ('pg_catalog', 'information_schema')
           and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`);
      return rows.map((row) => row.name.toLowerCase());
    });
    catalogs.set(client, known);
  }
  return known;
}
