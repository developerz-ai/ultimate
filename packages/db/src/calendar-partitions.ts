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
  /**
   * `databaseClock` of it from before anything ran. What ran past the end of a month holds partitions
   * of two calls, one on each side: both are asked for again, this one and the one of now.
   */
  readonly started: Date;
}

/** What `now()` is to the migrations and to the function: the server's, and not this process's. */
export async function databaseClock(client: DbClient): Promise<Date> {
  const row = await client.one<{ at: Date | string }>(raw('select now() as at'));
  return new Date(row?.at ?? Date.now());
}

/** One statement of the migrations, read once for all tables: its words, and its literals unquoted. */
interface Statement {
  readonly words: readonly string[];
  readonly literals: readonly string[];
}

const statementOf = (text: string): Statement => {
  const literals: string[] = [];
  const words = tokensOf(pastComments(text), literals);
  return { words, literals: literals.map((each) => each.slice(1, -1).replaceAll("''", "'")) };
};

/** `table`, and every name it had before a migration renamed it: its partitions keep the old one. */
function namesOf(table: string, statements: readonly Statement[]): ReadonlySet<string> {
  const names = new Set([table]);
  for (const { words } of statements.toReversed()) {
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
  statements: readonly Statement[],
): number {
  const asked = statements.flatMap(({ words, literals }) => {
    if (!isWord(words[0], 'select') || !CALLS.includes(nameOf(words[1] ?? ''))) return [];
    const [table, , unit] = literals;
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

/** One look at the database, each thing in it found by the partition it is on. */
interface Held {
  /** Everything there is of a partition but its name and whether it is closed, as one text. */
  readonly described: (partition: CatalogTable) => string;
  readonly flags: ReadonlyMap<string, CatalogRowSecurity>;
  /** The partition of a table that holds these bounds. */
  readonly holding: (parent: string, bound: string) => CatalogTable | undefined;
}

/** Rows by the table they are on, each without its name: a remade partition may have another. */
function byTable(all: readonly { readonly table: string | null }[]): ReadonlyMap<string, object[]> {
  const out = new Map<string, object[]>();
  for (const { table, ...rest } of all) {
    if (table === null) continue;
    const found = out.get(table);
    if (found === undefined) out.set(table, [rest]);
    else found.push(rest);
  }
  return out;
}

function heldOf(catalog: CatalogDescription, more: ReadonlyMap<string, string>): Held {
  const { indexes, foreignKeys, triggers, policies, unrendered } = catalog;
  const on = Object.entries({ indexes, foreignKeys, triggers, policies, unrendered }).map(
    ([kind, all]) => [kind, byTable(all)] as const,
  );
  const children = new Map(
    catalog.tables.flatMap((each) =>
      each.partitionOf === undefined
        ? []
        : [[canonicalJson([each.partitionOf.table, each.partitionOf.bound]), each] as const],
    ),
  );
  return {
    described: ({ name, ...table }) =>
      canonicalJson({
        ...table,
        ...Object.fromEntries(on.map(([kind, by]) => [kind, by.get(name) ?? []])),
        besides: more.get(name) ?? null,
      }),
    flags: new Map(catalog.rowSecurity.map((each) => [each.table, each])),
    holding: (parent, bound) => children.get(canonicalJson([parent, bound])),
  };
}

/** Whether the server took all of `statements`, in the open transaction. Refused one, it is as it was. */
async function taken(...statements: readonly string[]): Promise<boolean> {
  try {
    await withTransaction(async (tx) => {
      for (const statement of statements) await tx.execute(raw(statement));
    });
    return true;
  } catch (error) {
    if (error instanceof DbError) return false;
    throw error;
  }
}

/** `children` dropped, and which of them went: not one that a view or a key over it alone needs. */
async function dropped(
  { table }: PartitionRegistration,
  children: readonly CatalogTable[],
): Promise<readonly CatalogTable[]> {
  const gone: CatalogTable[] = [];
  for (const child of children) {
    const drop = [
      `alter table ${quoted(table)} detach partition ${quoted(child.name)}`,
      `drop table ${quoted(child.name)}`,
    ];
    if (await taken(...drop)) gone.push(child);
  }
  return gone;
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
  const { client, catalog, started } = options;
  const ups = options.migrations.map(({ up }) => up);
  const partitioned = new Set(
    catalog.tables.filter((each) => each.partitionBy !== undefined).map((each) => each.name),
  );
  const registered = catalog.functions
    .flatMap(registeredPartitions)
    .filter((entry) => partitioned.has(entry.table));
  if (registered.length === 0) return NO_CALENDAR;
  const text = ups.join('\n').toLowerCase();
  const statements = ups.flatMap((up) => statementsOf(up).map(statementOf));
  const omitted = new Set<string>();
  const maintained: PartitionRegistration[] = [];
  await withTransaction(
    async (tx) => {
      const before = heldOf(catalog, await besides(tx));
      await tx.execute(raw('savepoint as_replayed'));
      const asked: (readonly [
        PartitionRegistration,
        readonly CatalogTable[],
        names: ReadonlySet<string>,
      ])[] = [];
      for (const each of registered) {
        const names = namesOf(each.table, statements);
        const entry = { ...each, ahead: aheadOf(each, names, statements) };
        const children = catalog.tables.filter(
          (table) =>
            table.partitionOf?.table === entry.table && !text.includes(table.name.toLowerCase()),
        );
        const gone = await dropped(entry, children);
        // For what a replay made before a month ended. A refusal counts for nothing here: the day the
        // dump is loaded is the call's own.
        await taken(partitionCallSql(entry, started));
        // Refused, nothing it would make is known, and the dump does not hold a call that failed in the
        // very database it is of. On another day, with other bounds, it may not fail.
        if (await taken(partitionCallSql(entry))) asked.push([entry, gone, names]);
      }
      const after = heldOf(await introspectCatalog({ client: tx }), await besides(tx));
      await tx.execute(raw('rollback to savepoint as_replayed'));
      // As the dump is loaded: what stays was out of the call's way when it was asked, and is not now.
      for (const [entry, gone, names] of asked) {
        const again = gone.filter((child) => isRemade(before, after, child, names));
        await dropped(entry, again);
        if (!(await taken(partitionCallSql(entry)))) continue;
        maintained.push(entry);
        for (const child of again) omitted.add(child.name);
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
  const { table: parent, bound } = child.partitionOf ?? { table: '', bound: '' };
  const again = after.holding(parent, bound);
  if (again === undefined) return false;
  const suffix = again.name.slice(parent.length);
  if (![...names].some((name) => `${name}${suffix}` === child.name)) return false;
  const was = before.flags.get(child.name);
  const is = after.flags.get(again.name);
  if ((was?.enabled && !is?.enabled) || (was?.forced && !is?.forced)) return false;
  return before.described(child) === after.described(again);
}
