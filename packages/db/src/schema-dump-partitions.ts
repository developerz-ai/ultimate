// Single responsibility: the schema dump of a database with partitions the calendar made. Pure: which
// ones those are is `calendar-partitions.ts`'s to find out. Here they leave the catalog, and the call
// that makes them again, on the day the dump is loaded, comes in.

import type { CatalogDescription } from './catalog';
import { type PartitionRegistration, partitionCallSql } from './partition-function';
import { inLoadOrder } from './partition-order';
import { quoted } from './sql';

export interface CalendarPartitions {
  /** Left out of the dump, with everything on them: loading it makes each again. */
  readonly omitted: ReadonlySet<string>;
  /** The tables whose partitions the function makes, and what the dump has it called with for each. */
  readonly maintained: readonly PartitionRegistration[];
}

/** Of a database whose calendar nobody looked at: every partition is rendered. */
export const NO_CALENDAR: CalendarPartitions = { omitted: new Set(), maintained: [] };

/** `catalog` without the partitions that are left out, and without what is on them. */
export function withoutCalendar(
  catalog: CatalogDescription,
  { omitted }: CalendarPartitions,
): CatalogDescription {
  if (omitted.size === 0) return catalog;
  const stays = ({ table }: { readonly table: string | null }): boolean =>
    table === null || !omitted.has(table);
  return {
    ...catalog,
    tables: catalog.tables.filter((table) => !omitted.has(table.name)),
    rowSecurity: catalog.rowSecurity.filter(stays),
    unrendered: catalog.unrendered.filter(stays),
  };
}

/**
 * For each maintained table the call, then each partition the migrations left open to a statement that
 * names it. The function closes every partition of a table with row security, and one declared since
 * its last call was not: a dump loads as the migrations leave the database, a door left open included.
 */
export function partitionStatements(
  { tables, rowSecurity }: CatalogDescription,
  maintained: readonly PartitionRegistration[],
): ReadonlyMap<string, readonly string[]> {
  const out = new Map(maintained.map((entry) => [entry.table, [partitionCallSql(entry)]]));
  const flags = new Map(rowSecurity.map((each) => [each.table, each]));
  /** Each partition's maintained table with row security, filled parent before partition. */
  const roots = new Map(
    maintained.flatMap(({ table }) => (flags.get(table)?.enabled === true ? [[table, table]] : [])),
  );
  for (const { table } of out.size === 0 ? [] : inLoadOrder(tables)) {
    const root = roots.get(table.partitionOf?.table ?? '');
    if (root === undefined) continue;
    roots.set(table.name, root);
    const { enabled = false, forced = false } = flags.get(table.name) ?? {};
    const open = [...(forced ? [] : ['no force']), ...(enabled ? [] : ['disable'])];
    if (open.length === 0) continue;
    const verbs = open.map((verb) => `${verb} row level security`).join(', ');
    out.get(root)?.push(`alter table ${quoted(table.name)} ${verbs};`);
  }
  return out;
}
