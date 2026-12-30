// Single responsibility: which foreign keys stand on a unique index that a migration replaces with
// another over the same columns, before it and after it. What moves them is `key-swap.ts`; the plan
// that asks is `concurrent-plan.ts`.

import type { EntityDescriptionLike, IndexDescriptionLike } from './entity-shape';
import { foreignKeysOf, keysPastTransaction } from './foreign-key-plan';
import { indexShape } from './index-ddl';
import { indexMethodOf } from './index-method';
import {
  type ForeignKeyDescription,
  findTable,
  type IndexDescription,
  type SchemaDescription,
} from './introspect';
import { declaredIndexes } from './invariant-ddl';
import {
  type KeysUnderIndexes,
  NO_KEYS_UNDER_INDEXES,
  type OwnedKey,
  stagingNameFor,
} from './key-swap';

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

/**
 * Where a recorded unique index leaves and a declared one over the same columns takes its place.
 * Not where the primary key is over those columns too: a key to it stands on ITS index, the older
 * one, and taking every key of the schema off it would lock their tables for nothing.
 */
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
    covered.delete(setOf(entity.primaryKey));
    for (const recorded of findTable(current, entity.table)?.indexes ?? []) {
      if (recorded.primary || !canCarryAKey(recorded)) continue;
      if (shapes.has(JSON.stringify([recorded.name, indexShape(recorded)]))) continue;
      if (covered.has(setOf(recorded.columns))) places.add(place(entity.table, recorded.columns));
    }
  }
  return places;
}

/** What a retired column's key is still recorded as: its column left the entity, not the table. */
const retiredKeys = (
  entity: EntityDescriptionLike,
  current: SchemaDescription,
): readonly ForeignKeyDescription[] => {
  const retired = new Set(entity.retired ?? []);
  if (retired.size === 0) return [];
  return (findTable(current, entity.table)?.foreignKeys ?? []).filter((key) =>
    key.columns.some((column) => retired.has(column)),
  );
};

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
  const after = new Map<string, OwnedKey[]>();
  const before = new Map<string, OwnedKey[]>();
  const recorded = new Set<string>();
  const file = (into: Map<string, OwnedKey[]>, table: string, key: ForeignKeyDescription): void => {
    const at = place(key.referencedTable, key.referencedColumns);
    if (places.has(at)) into.set(at, [...(into.get(at) ?? []), { table, key }]);
  };
  for (const entity of entities) {
    for (const key of [...foreignKeysOf(entity), ...retiredKeys(entity, current)]) {
      file(after, entity.table, key);
    }
    // The table a dropped key was on is one an entity still declares, or `down` has none to put it on.
    const live = findTable(current, entity.table);
    for (const key of keysPastTransaction(entity, live)) file(before, entity.table, key);
    for (const key of live?.foreignKeys ?? []) {
      recorded.add(place(key.referencedTable, key.referencedColumns));
    }
  }
  return {
    after: (table, columns) => after.get(place(table, columns)) ?? [],
    before: (table, columns) => before.get(place(table, columns)) ?? [],
    held: (table, columns) => {
      const at = place(table, columns);
      return places.has(at) && (recorded.has(at) || after.has(at));
    },
    stagingName: (index) => stagingNameFor(index, taken),
  };
}
