// Single responsibility: which unique indexes a migration replaces with another over the same columns
// while a foreign key points at them. What moves the keys is `key-swap.ts`; the plan that asks is
// `concurrent-plan.ts`.

import type { EntityDescriptionLike, IndexDescriptionLike } from './entity-shape';
import { foreignKeysOf } from './foreign-key-plan';
import { indexShape } from './index-ddl';
import { indexMethodOf } from './index-method';
import { findTable, type IndexDescription, type SchemaDescription } from './introspect';
import { declaredIndexes } from './invariant-ddl';
import { type KeysUnderIndexes, NO_KEYS_UNDER_INDEXES, stagingNameFor } from './key-swap';

/** A column SET: Postgres matches a key to a unique index whichever way round either spells them. */
const setOf = (columns: readonly string[]): string => JSON.stringify([...new Set(columns)].sort());
const place = (table: string, columns: readonly string[]): string =>
  JSON.stringify([table, setOf(columns)]);

/** Whether a foreign key can stand on it: unique over every row, on plain columns. */
const canCarryAKey = (index: IndexDescriptionLike | IndexDescription): boolean =>
  index.unique &&
  index.where === null &&
  index.expression === undefined &&
  indexMethodOf(index) === 'btree';

/** Where a recorded unique index leaves and a declared one over the same columns takes its place. */
function replacedPlaces(
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
): ReadonlySet<string> {
  const places = new Set<string>();
  for (const entity of entities) {
    // A partitioned parent's index is neither built nor dropped concurrently: not this step's.
    if (entity.partition !== undefined) continue;
    const declared = declaredIndexes(entity).filter(canCarryAKey);
    const shapes = new Set(
      declared.map((index) => JSON.stringify([index.name, indexShape(index)])),
    );
    const covered = new Set(declared.map((index) => setOf(index.columns)));
    for (const recorded of findTable(current, entity.table)?.indexes ?? []) {
      if (recorded.primary || !canCarryAKey(recorded)) continue;
      if (shapes.has(JSON.stringify([recorded.name, indexShape(recorded)]))) continue;
      if (covered.has(setOf(recorded.columns))) places.add(place(entity.table, recorded.columns));
    }
  }
  return places;
}

/** One namespace in Postgres for tables, views and indexes, whichever side of the migration has them. */
const relationNames = (
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
): ReadonlySet<string> =>
  new Set([
    ...entities.flatMap((entity) => [
      entity.table,
      `${entity.table}_pkey`,
      ...declaredIndexes(entity).map((index) => index.name),
    ]),
    ...current.tables.flatMap((table) => [table.name, ...table.indexes.map(({ name }) => name)]),
  ]);

/**
 * `views` are the declared ones, which the generator keeps apart: they hold no key, only names. One
 * that leaves is gone before a build starts, and is back only once the way back has built its own.
 */
export function keysUnderIndexes(
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
  views: readonly EntityDescriptionLike[] = [],
): KeysUnderIndexes {
  const places = replacedPlaces(entities, current);
  if (places.size === 0) return NO_KEYS_UNDER_INDEXES;
  const taken = relationNames([...entities, ...views], current);
  const pointed = new Set(
    [
      ...entities.flatMap(foreignKeysOf),
      ...current.tables.flatMap(({ foreignKeys }) => foreignKeys),
    ].map((key) => place(key.referencedTable, key.referencedColumns)),
  );
  return {
    held: (table, columns) => {
      const at = place(table, columns);
      return places.has(at) && pointed.has(at);
    },
    stagingName: (index) => stagingNameFor(index, taken),
  };
}
