// Single responsibility: which partitions of a replayed database the schema dump leaves out, and what it
// says instead. `partitionBy`'s function makes partitions around the day a migration is APPLIED, so the
// same migrations are another catalog next month. One is left out only if the call the dump holds makes
// the very same one, and the server is asked, never its name: each is dropped and made again, and undone.

import { canonicalJson } from '@ultimat3/core';
import type { CatalogDescription, CatalogRowSecurity, CatalogTable } from './catalog';
import type { DbClient } from './client';
import { DbError } from './errors';
import { introspectCatalog } from './introspect-catalog';
import {
  EARLIER_PARTITION_FUNCTION,
  PARTITION_FUNCTION,
  type PartitionRegistration,
  partitionCallSql,
  registeredPartitions,
} from './partition-function';
import { type CalendarPartitions, NO_CALENDAR } from './schema-dump-partitions';
import { quoted, raw } from './sql';
import { isWord, itemsOf, nameOf, pastComments, qualifiedNameAt, tokensOf } from './sql-tokens';
import { statementsOf } from './statement-split';
import { withTransaction } from './transaction';

export interface CalendarPartitionsOptions {
  /** A SCRATCH database, as the migrations left it: tables are dropped in it, in a transaction undone. */
  readonly client: DbClient;
  /** `introspectCatalog` of that database, as it stands. */
  readonly catalog: CatalogDescription;
  /** What it was replayed from. A partition their text names, however, is never left out. */
  readonly migrations: readonly { readonly up: string }[];
}

type Statements = readonly string[];

/** `table`, and every name it had before a migration renamed it: its partitions keep the old one. */
function namesOf(table: string, statements: Statements): ReadonlySet<string> {
  const names = new Set([table]);
  for (const statement of statements.toReversed()) {
    const words = tokensOf(statement);
    const at = words.findIndex((word, i) => isWord(word, 'rename') && isWord(words[i + 1], 'to'));
    if (at === -1 || !isWord(words[0], 'alter') || !isWord(words[1], 'table')) continue;
    if (!names.has(nameOf(words[at + 2] ?? ''))) continue;
    const from = qualifiedNameAt(words, isWord(words[2], 'if') ? 4 : 2);
    if (from !== undefined) names.add(from.name);
  }
  return names;
}

const CALLS: readonly string[] = [PARTITION_FUNCTION, EARLIER_PARTITION_FUNCTION];

/**
 * The most partitions ahead a migration asked for. `ahead` may have been lowered since: that writes the
 * function again and calls nothing, so the replay still holds what the first call made.
 */
function aheadOf(
  entry: PartitionRegistration,
  names: ReadonlySet<string>,
  statements: Statements,
): number {
  const asked = statements.flatMap((statement) => {
    const literals: string[] = [];
    const words = tokensOf(statement, literals);
    if (!isWord(words[0], 'select') || !CALLS.includes(nameOf(words[1] ?? ''))) return [];
    const [table, , unit] = literals.map((each) => each.slice(1, -1).replaceAll("''", "'"));
    const ahead = Number(itemsOf(words.slice(3))[3]?.[0]);
    return names.has(table ?? '') && unit === entry.unit && Number.isInteger(ahead) ? [ahead] : [];
  });
  return Math.max(entry.ahead, ...asked);
}

/**
 * What no dump of a table holds and a partition may have all the same: owner, rights, comments. Of a
 * column's options the two a person can set: the server may keep one of its own there, new for each table.
 */
async function besides(client: DbClient): Promise<ReadonlyMap<string, string>> {
  const rows = await client.query<{ name: string; held: string }>(
    raw(`select c.relname::text as name, jsonb_build_array(pg_get_userbyid(c.relowner), c.relacl::text, c.reltablespace::text,
      (select jsonb_agg(jsonb_build_array(d.objsubid, d.description) order by d.objsubid) from pg_description d
        where d.classoid = 'pg_class'::regclass and d.objoid = c.oid),
      (select jsonb_agg(jsonb_build_array(a.attname, a.attacl::text, a.attstattarget,
        (select string_agg(o, ',' order by o) from unnest(a.attoptions) o where o like 'n\\_distinct%')) order by a.attname)
        from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped))::text as held
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = current_schema() and c.relispartition`),
  );
  return new Map(rows.map((row) => [row.name, row.held]));
}

interface Held {
  readonly catalog: CatalogDescription;
  readonly besides: ReadonlyMap<string, string>;
}

/** Everything `held` says of one partition but its name and whether it is closed, as one text. */
function described({ catalog, besides: more }: Held, { name, ...table }: CatalogTable): string {
  const on = <T extends { readonly table: string | null }>(all: readonly T[]) =>
    all.filter((each) => each.table === name).map((each) => ({ ...each, table: null }));
  return canonicalJson({
    ...table,
    indexes: on(catalog.indexes),
    foreignKeys: on(catalog.foreignKeys),
    triggers: on(catalog.triggers),
    policies: on(catalog.policies),
    unrendered: on(catalog.unrendered),
    besides: more.get(name) ?? null,
  });
}

const flagsOf = ({ rowSecurity }: CatalogDescription, name: string): CatalogRowSecurity =>
  rowSecurity.find((each) => each.table === name) ?? { table: name, enabled: false, forced: false };

/** In the open transaction: dropped, unless a view or a key over it alone needs it. Then it is as it was. */
async function dropped(parent: string, name: string): Promise<boolean> {
  try {
    await withTransaction(async (tx) => {
      await tx.execute(raw(`alter table ${quoted(parent)} detach partition ${quoted(name)}`));
      await tx.execute(raw(`drop table ${quoted(name)}`));
    });
    return true;
  } catch (error) {
    if (error instanceof DbError) return false;
    throw error;
  }
}

/** `children` dropped and the call made: those that went, or `undefined` where the server refuses it. */
async function remade(
  entry: PartitionRegistration,
  children: readonly CatalogTable[],
): Promise<readonly CatalogTable[] | undefined> {
  try {
    return await withTransaction(async (tx) => {
      const gone: CatalogTable[] = [];
      for (const child of children) {
        if (await dropped(entry.table, child.name)) gone.push(child);
      }
      await tx.execute(raw(partitionCallSql(entry)));
      return gone;
    });
  } catch (error) {
    // A call that fails here fails in every database the dump is loaded into: it holds none, and every
    // partition of the table.
    if (error instanceof DbError) return undefined;
    throw error;
  }
}

/**
 * Which partitions of `catalog` the function makes again just as they are, whatever the day: bounds,
 * owner, rights, and nothing on them that it does not put there. One that is open where the function
 * would close it is the same: an earlier release's left it so, and the first run of the job closes it.
 *
 * In doubt a partition stays in the dump. A table that only the function of a release up to 33.3
 * maintains keeps them all, since that one holds no list of its tables to go by.
 */
export async function calendarPartitions(
  options: CalendarPartitionsOptions,
): Promise<CalendarPartitions> {
  const { client, catalog } = options;
  const ups = options.migrations.map(({ up }) => up);
  const partitioned = new Set(
    catalog.tables.filter((each) => each.partitionBy !== undefined).map((each) => each.name),
  );
  const registered = catalog.functions
    .flatMap(registeredPartitions)
    .filter((entry) => partitioned.has(entry.table));
  if (registered.length === 0) return NO_CALENDAR;
  const text = ups.join('\n').toLowerCase();
  const statements = ups.flatMap((up) => statementsOf(up).map(pastComments));
  const omitted = new Set<string>();
  const maintained: PartitionRegistration[] = [];
  await withTransaction(
    async (tx) => {
      const before: Held = { catalog, besides: await besides(tx) };
      await tx.execute(raw('savepoint as_replayed'));
      const gone: (readonly [child: CatalogTable, names: ReadonlySet<string>])[] = [];
      for (const each of registered) {
        const names = namesOf(each.table, statements);
        const entry = { ...each, ahead: aheadOf(each, names, statements) };
        const children = catalog.tables.filter(
          (table) =>
            table.partitionOf?.table === entry.table && !text.includes(table.name.toLowerCase()),
        );
        const went = await remade(entry, children);
        if (went === undefined) continue;
        maintained.push(entry);
        gone.push(...went.map((child) => [child, names] as const));
      }
      const after: Held = {
        catalog: await introspectCatalog({ client: tx }),
        besides: await besides(tx),
      };
      for (const [child, names] of gone) {
        if (isRemade(before, after, child, names)) omitted.add(child.name);
      }
      await tx.execute(raw('rollback to savepoint as_replayed'));
    },
    { client, isolation: 'read committed' },
  );
  return { omitted, maintained };
}

/** Whether `after` holds `child` again, under its own name or, in a renamed table, under the new one. */
function isRemade(
  before: Held,
  after: Held,
  child: CatalogTable,
  names: ReadonlySet<string>,
): boolean {
  const parent = child.partitionOf?.table ?? '';
  const again = after.catalog.tables.find(
    (each) =>
      each.partitionOf?.table === parent && each.partitionOf.bound === child.partitionOf?.bound,
  );
  if (again === undefined) return false;
  const suffix = again.name.slice(parent.length);
  if (![...names].some((name) => `${name}${suffix}` === child.name)) return false;
  const was = flagsOf(before.catalog, child.name);
  const is = flagsOf(after.catalog, again.name);
  if ((was.enabled && !is.enabled) || (was.forced && !is.forced)) return false;
  return described(before, child) === described(after, again);
}
