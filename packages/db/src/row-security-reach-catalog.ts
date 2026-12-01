// Single responsibility: read, once at boot, what `reachesRowSecurity` judges a bare statement
// against — from the live catalog, the one record of which tables Postgres guards, rather than from
// any declaration a layer above this one could disagree with. Every schema the app owns is read;
// Postgres' own (`pg_catalog`, `information_schema`, `pg_toast*`, `pg_temp*`) are never open.

import type { DbClient } from './client';
import { CROSS_TENANT_SETTING, TENANT_SETTING } from './row-security';
import type { RowSecurityReach } from './row-security-reach';
import { sql } from './sql';

interface RelationRow {
  readonly name: string;
  readonly open: boolean;
}

interface NameRow {
  readonly name: string;
}

interface FunctionRow extends NameRow {
  /** A `create cast` runs it: a cast spelled as a type (`x::app_type`, `to_json(row)`). */
  readonly casts: boolean;
}

/**
 * Every session's temporary relations, read as guarded: one shadows the public relation of its
 * name in its own session, so that name is never judged open while one exists.
 */
const TEMP_SCHEMA = sql`n.nspname ~ '^pg_temp'`;

const APP_SCHEMA = sql`n.nspname not in ('pg_catalog', 'information_schema')
  and n.nspname !~ '^pg_(toast|temp)'`;

/**
 * A function `p` whose body is SQL a reader could not see (`sql`, `plpgsql`, any other procedural
 * language), or any aggregate: one is catalogued `internal` whatever its transition function runs.
 * One in C or `internal` otherwise is an extension's compiled code (`citext`'s `=`, `vector`'s
 * `<->`): listing those would frame every read using a common operator for nothing.
 */
const RUNS_SQL = sql`(p.prokind = 'a' or p.prolang not in
  (select oid from pg_language where lanname in ('c', 'internal')))`;

interface DomainRow {
  readonly checked: boolean;
  /** The role, database or connection sets `x.tenant` or `x.cross` before any transaction does. */
  readonly preset: boolean;
}

/**
 * Four reads on `client`, the role the app serves as. A table created after this ran is not
 * `open`, so a read of it is framed; `watchRowSecurityReach` reads again on every migration.
 */
export async function rowSecurityReachOf(client: DbClient): Promise<RowSecurityReach> {
  const relations = await client.query<RelationRow>(sql`
    select lower(c.relname) as name, (c.relkind in ('r', 'p') and not c.relrowsecurity and not ${TEMP_SCHEMA}) as open
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'v', 'm', 'f') and (${APP_SCHEMA} or ${TEMP_SCHEMA})`);
  const functions = await client.query<FunctionRow>(sql`
    select lower(p.proname) as name,
      exists (select 1 from pg_cast c where c.castfunc = p.oid) as casts
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where ${APP_SCHEMA} and ${RUNS_SQL}`);
  // An operator over SQL (one in C is an extension's `=` for its own type, never listed).
  const operators = await client.query<NameRow>(sql`
    select distinct o.oprname as name
    from pg_operator o join pg_namespace n on n.oid = o.oprnamespace
    join pg_proc p on p.oid = o.oprcode
    where ${APP_SCHEMA} and ${RUNS_SQL}`);
  const domains = await client.one<DomainRow>(sql`
    select exists (
      select 1 from pg_constraint k join pg_type t on t.oid = k.contypid
      join pg_namespace n on n.oid = t.typnamespace
      where t.typtype = 'd' and ${APP_SCHEMA}
    ) as checked,
    coalesce(current_setting(${TENANT_SETTING}, true), '') <> ''
      or coalesce(current_setting(${CROSS_TENANT_SETTING}, true), '') <> '' as preset`);
  const guarded = new Set([
    ...relations.filter((row) => !row.open).map((row) => row.name),
    ...functions.map((row) => row.name),
  ]);
  // A preset tenant (`alter role … set x.tenant`) is what an unframed statement would run under:
  // a table given row security after this reading would answer that tenant's rows, so none is open.
  const open = new Set(
    domains?.preset === false
      ? relations.filter((row) => row.open && !guarded.has(row.name)).map((row) => row.name)
      : [],
  );
  return {
    open,
    guarded,
    // An app operator over SQL can run unspelled too: `nullif`, `in`, `distinct`, a sort or a join
    // compares through `=` and `<` without the text naming either.
    typesRunCode:
      functions.some((row) => row.casts) || domains?.checked === true || operators.length > 0,
  };
}
