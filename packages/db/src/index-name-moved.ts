// Single responsibility: an index name that leaves one table for another. A name is one per schema
// in Postgres, so the index that has it goes first, whatever takes the name after: a renamed index, a
// new table's, a build in a later step, whose `if not exists` would find the old one and make none.

import type { EntityDescriptionLike } from './entity-shape';
import type { Plan } from './foreign-key-plan';
import { asDeclared, createIndex, unhookIndex } from './index-ddl';
import type { SchemaDescription } from './introspect';
import { declaredIndexes } from './invariant-ddl';
import { withSameTenantIndexes } from './same-tenant';
import { identifier } from './sql';

export interface MovedNames extends Plan {
  /** The recorded schema without them: no later arm drops one a second time. */
  readonly current: SchemaDescription;
}

/**
 * Each recorded index its own table no longer declares and another one does, dropped in the
 * transaction and not in the concurrent step: that is the only place ahead of everything that can
 * take the name. `down` builds it again last, over the names the columns had, unless its table is
 * dropped too. Nothing moved answers `current` itself and no statement.
 */
export function freeMovedNames(
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
): MovedNames {
  const names = new Map(
    withSameTenantIndexes(entities, current).map((entity) => [
      entity.table,
      new Set(declaredIndexes(entity).map((index) => index.name)),
    ]),
  );
  const plan: Plan = { up: [], down: [] };
  const freed = new Set<string>();
  for (const table of current.tables) {
    for (const index of table.indexes) {
      const own = names.get(table.name);
      if (index.primary || own?.has(index.name) === true) continue;
      if (![...names].some(([other, held]) => other !== table.name && held.has(index.name)))
        continue;
      // `if exists`: the constraint, where there was one, took the index with it.
      const drop = `drop index if exists ${identifier(index.name).text};`;
      plan.up.push(...unhookIndex(table.name, index), drop);
      if (own !== undefined) plan.down.push(createIndex(table.name, asDeclared(index)));
      freed.add(index.name);
    }
  }
  if (freed.size === 0) return { ...plan, current };
  const tables = current.tables.map((table) => ({
    ...table,
    indexes: table.indexes.filter(
      (index) => !freed.has(index.name) || names.get(table.name)?.has(index.name) === true,
    ),
  }));
  return { ...plan, current: { ...current, tables } };
}
