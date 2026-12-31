// Which framework DDL a database still needs, decided from ONE catalog read that locks no framework
// table: every statement of `FRAMEWORK_SCHEMA` read as the object it creates or drops, held against
// what is there, and cut into steps that each lock at most one table. `framework-schema-apply.ts`
// runs the steps.
//
// WHY the catalog and not `if not exists`: Postgres takes the table's lock BEFORE it looks. `alter
// table … add column if not exists` is ACCESS EXCLUSIVE and `create index if not exists` is SHARE
// with nothing to add, so re-applying a current schema stopped every job on `x_jobs`, on each deploy.

import type { DbClient } from '@ultimat3/db';
import { sql } from '@ultimat3/db';
import { FRAMEWORK_SCHEMA, frameworkTableNames, schemaStatements } from './framework-schema';

/** The object one statement is about. `unknown` is a shape this file cannot judge: always sent. */
type Target =
  | { readonly kind: 'table' | 'sequence' | 'function'; readonly name: string }
  | { readonly kind: 'index'; readonly name: string; readonly table: string }
  | { readonly kind: 'drop-index'; readonly name: string }
  | { readonly kind: 'column'; readonly table: string; readonly name: string }
  | { readonly kind: 'persistence'; readonly table: string; readonly unlogged: boolean }
  | {
      readonly kind: 'settings';
      readonly table: string;
      readonly settings: ReadonlyMap<string, number>;
    }
  | { readonly kind: 'unknown' };

export interface FrameworkStatement {
  readonly pkg: string;
  /** Every relation of the entry, for the refusal that names them. */
  readonly tables: readonly string[];
  readonly text: string;
  readonly target: Target;
  /** An index built `concurrently`: alone, and in no transaction. */
  readonly beside?: true;
}

/** `fillfactor=80, autovacuum_vacuum_threshold=20`, as the catalog and the DDL both spell a list. */
function settingsOf(list: string): ReadonlyMap<string, number> {
  const settings = new Map<string, number>();
  for (const pair of list.split(',')) {
    const at = pair.indexOf('=');
    if (at !== -1) settings.set(pair.slice(0, at).trim(), Number(pair.slice(at + 1).trim()));
  }
  return settings;
}

/** The statement on one line, its `--` comment lines dropped. */
const oneLine = (statement: string): string =>
  statement
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join(' ');

/** What a statement is about. A shape not listed is `unknown`, which `framework-schema-plan.test.ts` refuses. */
export function targetOf(statement: string): Target {
  const text = oneLine(statement);
  const made = /^create (?:unlogged )?(table|sequence) if not exists (\w+)/.exec(text);
  if (made?.[2] !== undefined) {
    return { kind: made[1] === 'table' ? 'table' : 'sequence', name: made[2] };
  }
  const routine = /^create or replace function (\w+)/.exec(text);
  if (routine?.[1] !== undefined) return { kind: 'function', name: routine[1] };
  const index = /^create (?:unique )?index if not exists (\w+) on (\w+)/.exec(text);
  if (index?.[1] !== undefined && index[2] !== undefined) {
    return { kind: 'index', name: index[1], table: index[2] };
  }
  const dropped = /^drop index if exists (\w+)$/.exec(text);
  if (dropped?.[1] !== undefined) return { kind: 'drop-index', name: dropped[1] };
  const column = /^alter table (\w+) add column if not exists (\w+)/.exec(text);
  if (column?.[1] !== undefined && column[2] !== undefined) {
    return { kind: 'column', table: column[1], name: column[2] };
  }
  const persistence = /^alter table (\w+) set (logged|unlogged)$/.exec(text);
  if (persistence?.[1] !== undefined) {
    return {
      kind: 'persistence',
      table: persistence[1],
      unlogged: persistence[2] === 'unlogged',
    };
  }
  const settings = /^alter table (\w+) set \(([^()]+)\)$/.exec(text);
  if (settings?.[1] !== undefined && settings[2] !== undefined) {
    return { kind: 'settings', table: settings[1], settings: settingsOf(settings[2]) };
  }
  return { kind: 'unknown' };
}

/** Every statement of the framework schema, in the order the one applier runs them. */
export const FRAMEWORK_STATEMENTS: readonly FrameworkStatement[] = FRAMEWORK_SCHEMA.flatMap(
  ({ pkg, tables, ddl }) =>
    schemaStatements(ddl).map((text) => ({ pkg, tables, text, target: targetOf(text) })),
);

interface CatalogRelation {
  readonly isIndex: boolean;
  readonly unlogged: boolean;
  readonly settings: ReadonlyMap<string, number>;
  readonly columns: ReadonlySet<string>;
  /** The table an index is on; `null` for anything else. */
  readonly onTable: string | null;
  /** An index a failed `create index concurrently` left behind: written to, never read. */
  readonly invalid: boolean;
}

/** What the database holds of the framework's own objects, by name. */
export interface FrameworkCatalog {
  readonly relations: ReadonlyMap<string, CatalogRelation>;
  readonly functions: ReadonlySet<string>;
}

interface CatalogRow {
  readonly name: string;
  readonly kind: string;
  readonly unlogged: boolean;
  readonly settings: string;
  readonly columns: string;
  readonly on_table: string | null;
  readonly invalid: boolean;
}

const namesOf = (...kinds: readonly Target['kind'][]): readonly string[] =>
  FRAMEWORK_STATEMENTS.flatMap(({ target }) =>
    'name' in target && kinds.includes(target.kind) ? [target.name] : [],
  );

/**
 * ONE read of the system catalogs, so no framework table is locked, whoever holds one. Names are
 * read in `current_schema()`, where an unqualified `create … if not exists` looks for them.
 *
 * An INVALID index somebody is building or repairing is left to them, with any other of its table:
 * nothing could drop it before they end. Which index a build is on, Postgres tells only the role
 * running it; the lock on the table it tells everyone. `SHARE` is taken to build an index and for
 * nothing else. A concurrent build shares its lock with a vacuum, and a `vacuum full` or `cluster`
 * still copying rows shares its own with any DDL, so there the pid has to be one that reports
 * building. A rewrite that reports nothing is waited for, and `dropInvalid` looks again.
 */
export async function readFrameworkCatalog(client: DbClient): Promise<FrameworkCatalog> {
  const rows = await client.query<CatalogRow>(sql`
    with here as (select oid from pg_namespace where nspname = current_schema())
    select c.relname::text as name, c.relkind::text as kind, c.relpersistence = 'u' as unlogged,
           coalesce(array_to_string(c.reloptions, ','), '') as settings,
           coalesce((select string_agg(a.attname::text, ',') from pg_attribute a
                      where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped), '') as columns,
           t.relname::text as on_table,
           coalesce(not i.indisvalid and not exists (
             select 1 from pg_locks l
              where l.locktype = 'relation' and l.relation = i.indrelid and l.granted
                and l.pid <> pg_backend_pid()
                and l.database = (select oid from pg_database where datname = current_database())
                and (l.mode = 'ShareLock'
                     or l.mode in ('ShareUpdateExclusiveLock', 'AccessExclusiveLock')
                        and l.pid in (select pid from pg_stat_progress_create_index
                                      union all select pid from pg_stat_progress_cluster))
           ), false) as invalid
      from pg_class c join here on here.oid = c.relnamespace
      left join pg_index i on i.indexrelid = c.oid
      left join pg_class t on t.oid = i.indrelid
     where c.relname = any(${namesOf('table', 'sequence', 'index', 'drop-index')}::text[])
    union all
    select p.proname::text, 'function', false, '', '', null, false
      from pg_proc p join here on here.oid = p.pronamespace
     where p.proname = any(${namesOf('function')}::text[])`);
  const functions = new Set<string>();
  const relations = new Map<string, CatalogRelation>();
  for (const row of rows) {
    if (row.kind === 'function') functions.add(row.name);
    else {
      relations.set(row.name, {
        isIndex: row.on_table !== null,
        unlogged: row.unlogged,
        settings: settingsOf(row.settings),
        columns: new Set(row.columns.split(',')),
        onTable: row.on_table,
        invalid: row.invalid,
      });
    }
  }
  return { relations, functions };
}

/**
 * True when sending the statement would change nothing. The same question `if not exists` asks, by
 * NAME alone, so nothing here is stricter than the DDL was. `stamped` is whether the last build to
 * apply was this one: a function's body is not read back, so another build's is replaced.
 */
function satisfied(target: Target, { relations, functions }: FrameworkCatalog, stamped: boolean) {
  switch (target.kind) {
    case 'table':
    case 'sequence':
      return relations.has(target.name);
    case 'index':
      return relations.get(target.name)?.invalid === false;
    case 'drop-index':
      return relations.get(target.name)?.isIndex !== true;
    case 'function':
      return stamped && functions.has(target.name);
    case 'column':
      return relations.get(target.table)?.columns.has(target.name) === true;
    case 'persistence':
      return relations.get(target.table)?.unlogged === target.unlogged;
    case 'settings': {
      const held = relations.get(target.table)?.settings;
      return [...target.settings].every(([name, value]) => held?.get(name) === value);
    }
    case 'unknown':
      return false;
  }
}

/** The framework's indexes this database lacks, or holds INVALID. */
export const missingIndexes = (
  catalog: FrameworkCatalog,
): readonly { readonly name: string; readonly table: string; readonly invalid: boolean }[] =>
  FRAMEWORK_STATEMENTS.flatMap(({ target }) =>
    target.kind !== 'index' || satisfied(target, catalog, true)
      ? []
      : [{ ...target, invalid: catalog.relations.has(target.name) }],
  );

/** The table a statement locks, or `undefined` when it locks none that exists by name here. */
function tableOf(target: Target, { relations }: FrameworkCatalog): string | undefined {
  if (target.kind === 'table') return target.name;
  if (target.kind === 'drop-index') return relations.get(target.name)?.onTable ?? undefined;
  return 'table' in target ? target.table : undefined;
}

/**
 * Drops an index only if it is still INVALID once nobody else holds its table: a build that ended
 * after the catalog was read, or while this waited, left a good one. The migration lock keeps other
 * migrators out and no builder. One statement, so the look costs no round trip.
 */
export const dropInvalid = (index: string, table: string): string =>
  `do $$ begin lock table ${table} in access exclusive mode; if exists (select 1 from pg_index where indexrelid = to_regclass('${index}') and not indisvalid) then drop index ${index}; end if; end $$`;

/**
 * 8 MB on disk, some 50,000 rows. From here on an index is built `concurrently`: a plain build stops
 * every write to its table, about a second for each million rows. Not below, where it is over in
 * milliseconds: a concurrent one waits for every statement the database is running, a dump too.
 *
 * Never the catalog's own count (`relpages`), which is as old as the last vacuum or analyze: 0 for a
 * table that was filled since.
 */
export const LARGE_TABLE_BYTES = 8 * 1024 * 1024;

export interface FrameworkPlanInput {
  readonly catalog: FrameworkCatalog;
  readonly stamped: boolean;
  /** Statement texts this apply already ran, which are not planned again. */
  readonly ran: ReadonlySet<string>;
  /** The tables this apply found past `LARGE_TABLE_BYTES`, asked when an index of one was due. */
  readonly large?: ReadonlySet<string>;
  /** No connection of the client's own: nothing may be built outside a transaction. */
  readonly sessionless?: boolean;
}

/**
 * The next statements to run in ONE transaction, empty when the schema is current.
 *
 * One statement, so the transaction holds one table's lock and waits for nothing while it does —
 * that is what makes a deadlock with a running job impossible, whatever order the job locks in.
 * An index left INVALID is dropped first, before anything else is planned: `create index if not
 * exists` would find its name and build nothing. Alone, so its rebuild, the next step, blocks
 * writes and not reads.
 *
 * Three cases take more, and none adds a second contended table:
 *
 *  - no framework table exists: everything, since nobody can hold a lock on what is not there;
 *  - a table that does not exist yet: its own `create` and what follows it on that table;
 *  - dropped indexes: with the index after them that replaces them, so no moment is without a
 *    unique rule. The drop is first, and its ACCESS EXCLUSIVE covers the build: no lock upgrade.
 *
 * On a large table the index of a step is built `beside` its writes instead, in a step of its own
 * and before the drops it came with, which then go alone: the rule stands twice for a while.
 */
export function nextSchemaStep(input: FrameworkPlanInput): readonly FrameworkStatement[] {
  const step = lockedStep(input);
  const build = step.at(-1);
  if (build?.target.kind !== 'index' || input.sessionless === true) return step;
  if (input.large?.has(build.target.table) !== true) return step;
  const text = oneLine(build.text).replace(/ index /, ' index concurrently ');
  // Sent and not there all the same: somebody else's by that name, which `if not exists` passes.
  return input.ran.has(text) ? step : [{ ...build, text, beside: true }];
}

function lockedStep(input: FrameworkPlanInput): readonly FrameworkStatement[] {
  const { catalog } = input;
  const missing = FRAMEWORK_STATEMENTS.filter(
    ({ text, target }) => !input.ran.has(text) && !satisfied(target, catalog, input.stamped),
  );
  const first = missing[0];
  if (first === undefined) return [];
  for (const { pkg, tables, target } of missing) {
    if (target.kind !== 'index' || !catalog.relations.has(target.name)) continue;
    const text = dropInvalid(target.name, target.table);
    if (input.ran.has(text)) continue;
    return [{ pkg, tables, text, target: { kind: 'drop-index', name: target.name } }];
  }
  if (!frameworkTableNames().some((table) => catalog.relations.has(table))) return missing;
  const table = tableOf(first.target, catalog);
  if (table === undefined) return [first];
  const elsewhere = missing.findIndex(({ target }) => tableOf(target, catalog) !== table);
  const here = elsewhere === -1 ? missing : missing.slice(0, elsewhere);
  if (!catalog.relations.has(table)) return here;
  if (first.target.kind !== 'drop-index') return [first];
  const replaced = here.findIndex(({ target }) => target.kind !== 'drop-index');
  if (replaced === -1) return here;
  return here.slice(0, here[replaced]?.target.kind === 'index' ? replaced + 1 : replaced);
}
