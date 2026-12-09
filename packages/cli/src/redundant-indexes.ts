// Single responsibility: which implicit indexes the app's entities leave out because another index
// already serves them (`RegistryEntry.coveredIndexes`), and which of those the newest snapshot still
// holds — the drop the next plain `x db gen` writes (since major 32 a covered index is never described).

import type { SchemaDescription } from '@ultimat3/db';
import type { RegistryEntry } from '@ultimat3/entity';

export interface RedundantIndex {
  readonly table: string;
  readonly name: string;
  /** Physical columns, in index order. */
  readonly columns: readonly string[];
  /** The index, primary key or unique invariant that already leads with them. */
  readonly coveredBy: string;
}

/** Every covered implicit index of the registry, in registry order. */
export const redundantIndexes = (entries: readonly RegistryEntry[]): readonly RedundantIndex[] =>
  entries.flatMap((entry) =>
    (entry.coveredIndexes ?? []).map((index) => ({
      table: entry.tableName,
      name: index.name,
      columns: index.columns,
      coveredBy: index.coveredBy,
    })),
  );

/** Each table the snapshot records, to the index names it holds. */
const recordedIndexes = (current: SchemaDescription): ReadonlyMap<string, ReadonlySet<string>> =>
  new Map(
    current.tables.map((table) => [table.name, new Set(table.indexes.map((index) => index.name))]),
  );

/**
 * The covered indexes still in the newest snapshot: what the next `x db gen` drops. A
 * table the snapshot does not hold yet is left out — its first migration has not been written.
 */
export const pendingRedundant = (
  redundant: readonly RedundantIndex[],
  current: SchemaDescription,
): readonly RedundantIndex[] => {
  const recorded = recordedIndexes(current);
  return redundant.filter((index) => recorded.get(index.table)?.has(index.name) === true);
};
