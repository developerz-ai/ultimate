// Single responsibility: what the calendar put into a catalog, taken out of it before it is dumped.
// `entity({ partitionBy })`'s function makes the partitions around the day a migration is APPLIED,
// so replaying the same migrations in the next month is another catalog. The dump holds the table
// and the call that makes its partitions, and only the partitions a migration declares.

import type { CatalogDescription, CatalogTable } from './catalog';
import {
  PARTITION_FUNCTION,
  type PartitionRegistration,
  partitionCallSql,
  registeredPartitions,
} from './partition-function';
import { inLoadOrder } from './partition-order';
import { quoted } from './sql';
import { blockBody, isWord, nameOf, qualifiedNameAt, tokensOf } from './sql-tokens';
import { statementsOf } from './statement-split';

/** The partitions a migration's text makes by name: `<name> partition of`, `attach partition <name>`. */
function* partitionsNamedIn(script: string): Generator<string | undefined> {
  for (const statement of statementsOf(script)) {
    const block = blockBody(statement);
    if (block !== undefined) yield* partitionsNamedIn(block);
    const words = tokensOf(statement);
    for (const [at, word] of words.entries()) {
      if (!isWord(word, 'partition')) continue;
      if (isWord(words[at + 1], 'of')) yield nameOf(words[at - 1] ?? '');
      else if (isWord(words[at - 1], 'attach')) yield qualifiedNameAt(words, at + 1)?.name;
    }
  }
}

const BOUND = /^FOR VALUES FROM \('([^']+)'\) TO \('([^']+)'\)$/;
const ISO = /^(\d{4}-\d\d-\d\d)(?: (\d\d:\d\d:\d\d(?:\.\d+)?)([+-]\d\d)(?::?(\d\d))?)?$/;

/** A bound as the server prints it, a date or an instant in the session's zone. `NaN` for any other. */
function instantOf(bound: string | undefined): number {
  const [, day, time = '00:00:00', hours = '+00', minutes = '00'] = ISO.exec(bound ?? '') ?? [];
  return Date.parse(`${day}T${time}${hours}:${minutes}`);
}

const NEXT: ReadonlyMap<string, (from: Date) => number> = new Map([
  ['day', (from: Date) => from.setUTCDate(from.getUTCDate() + 1)],
  ['week', (from: Date) => from.setUTCDate(from.getUTCDate() + 7)],
  ['month', (from: Date) => from.setUTCMonth(from.getUTCMonth() + 1)],
  ['year', (from: Date) => from.setUTCFullYear(from.getUTCFullYear() + 1)],
]);

/**
 * Whether `table` is as the function makes one: of the table it maintains, one interval wide, and
 * called by the first day it holds. By the end of the name alone: a table that was renamed keeps the
 * partitions of its old name.
 */
function madeByFunction(table: CatalogTable, { unit }: PartitionRegistration): boolean {
  const [, from, to] = BOUND.exec(table.partitionOf?.bound ?? '') ?? [];
  const start = instantOf(from);
  if (Number.isNaN(start) || table.partitionBy !== undefined) return false;
  const day = new Date(start).toISOString().slice(0, 10).replaceAll('-', '');
  return table.name.endsWith(`_p${day}`) && NEXT.get(unit)?.(new Date(start)) === instantOf(to);
}

export interface TimelessCatalog {
  /** The catalog with nothing in it that another day would have made otherwise. */
  readonly catalog: CatalogDescription;
  /** The tables the function maintains, each to be given its partitions when the dump is loaded. */
  readonly maintained: readonly PartitionRegistration[];
}

/**
 * `migrations` is what tells a partition somebody declared under the function's own name from one it
 * made: nothing in the catalog does. A table that only an earlier release's function maintains keeps
 * every partition it has, since that function holds no list of its tables to go by.
 */
export function timelessCatalog(
  catalog: CatalogDescription,
  migrations: readonly { readonly up: string }[],
): TimelessCatalog {
  const partitioned = new Set(
    catalog.tables.filter((table) => table.partitionBy !== undefined).map((table) => table.name),
  );
  const maintained = catalog.functions
    .filter((fn) => fn.name === PARTITION_FUNCTION)
    .flatMap((fn) => registeredPartitions(fn.definition))
    .filter((entry) => partitioned.has(entry.table));
  if (maintained.length === 0) return { catalog, maintained };
  const byTable = new Map(maintained.map((entry) => [entry.table, entry]));
  const named = new Set(migrations.flatMap(({ up }) => [...partitionsNamedIn(up)]));
  const made = new Set(
    catalog.tables
      .filter((table) => {
        const entry = byTable.get(table.partitionOf?.table ?? '');
        return entry !== undefined && !named.has(table.name) && madeByFunction(table, entry);
      })
      .map((table) => table.name),
  );
  const stays = ({ table }: { readonly table: string | null }): boolean =>
    table === null || !made.has(table);
  return {
    catalog: {
      ...catalog,
      tables: catalog.tables.filter((table) => !made.has(table.name)),
      indexes: catalog.indexes.filter(stays),
      foreignKeys: catalog.foreignKeys.filter(stays),
      triggers: catalog.triggers.filter(stays),
      rowSecurity: catalog.rowSecurity.filter(stays),
      policies: catalog.policies.filter(stays),
      unrendered: catalog.unrendered.filter(stays),
    },
    maintained,
  };
}

/**
 * The call, then each partition the migrations left open to a statement that names it. The function
 * closes every partition of a table with row security, and one declared since its last call was not:
 * a dump loads as the migrations leave the database, and says so where that is a door left open.
 */
export function partitionStatements(
  { tables, rowSecurity }: CatalogDescription,
  entry: PartitionRegistration,
): readonly string[] {
  const call = partitionCallSql(entry);
  const held = new Map(rowSecurity.map((each) => [each.table, each]));
  if (held.get(entry.table)?.enabled !== true) return [call];
  const family = new Set([entry.table]);
  for (const { table } of inLoadOrder(tables)) {
    if (family.has(table.partitionOf?.table ?? '')) family.add(table.name);
  }
  family.delete(entry.table);
  return [
    call,
    ...[...family].flatMap((name) => {
      const { enabled = false, forced = false } = held.get(name) ?? {};
      const open = [...(forced ? [] : ['no force']), ...(enabled ? [] : ['disable'])];
      if (open.length === 0) return [];
      const verbs = open.map((verb) => `${verb} row level security`).join(', ');
      return [`alter table ${quoted(name)} ${verbs};`];
    }),
  ];
}
