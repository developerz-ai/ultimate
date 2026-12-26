// Single responsibility: an index name that leaves one table for another. A name is one per schema
// in Postgres, so the index that has it is renamed aside, whatever takes the name after: a renamed
// index, a new table's, a build in a later step, whose `if not exists` would find the old one.

import { declaredChecks } from './check-ddl';
import type { EntityDescriptionLike } from './entity-shape';
import type { Plan } from './foreign-key-plan';
import { viewDescriptionOf } from './generate-view';
import { indexShape, mayBeConstraintBacked } from './index-ddl';
import {
  findTable,
  type IndexDescription,
  type SchemaDescription,
  type TableDescription,
} from './introspect';
import { declaredIndexes } from './invariant-ddl';
import { withSameTenantIndexes } from './same-tenant';
import { identifier } from './sql';

export interface MovedNames extends Plan {
  /** The recorded schema with each of them under its new name, which every later arm reads. */
  readonly current: SchemaDescription;
}

const CREATES_INDEX = /^create (?:unique )?index "([^"]+)"/;

/** `name` marked as the one before, within Postgres' 63 bytes, and nobody else's. */
function aside(name: string, taken: Set<string>): string {
  for (let pass = 1; ; pass += 1) {
    const suffix = pass === 1 ? '_was' : `_was${pass}`;
    let kept = name;
    while (new TextEncoder().encode(kept + suffix).length > 63)
      kept = [...kept].slice(0, -1).join('');
    if (taken.has(kept + suffix)) continue;
    taken.add(kept + suffix);
    return kept + suffix;
  }
}

/**
 * Each recorded index its own table no longer declares and another one does, renamed before anything
 * can take the name: to the name its own table now declares the same index under, which a foreign key
 * onto it outlives, else aside. Aside, it goes where any undeclared index goes, after what replaces it
 * is there and the foreign keys that leave are gone. So nothing is unique for a moment less than it
 * was. `down` gives the name back last, unless the table is dropped. Nothing moved answers `current`.
 *
 * The index of a UNIQUE constraint renames that with it, and a table has each constraint name once. So
 * a CHECK that leaves its table while an index there takes its name goes aside ahead of them all, for a
 * column's rename too. A name whose constraint stays is no index's to take.
 */
export function freeMovedNames(
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
  views: readonly EntityDescriptionLike[] = [],
): MovedNames {
  const names = new Map(
    withSameTenantIndexes(entities, current).map((entity) => [
      entity.table,
      new Map(declaredIndexes(entity).map((index) => [index.name, indexShape(index)])),
    ]),
  );
  const recorded = new Set(
    current.tables.flatMap((table) => table.indexes.map((index) => index.name)),
  );
  // A table and a view have their names in the same namespace, and so has a materialized one's index.
  const relations = [...entities, ...current.tables.map(({ name }) => ({ table: name }))]
    .map(({ table }) => table)
    .concat(
      [...(current.views ?? []), ...views.map(viewDescriptionOf)].flatMap(({ name, create }) => [
        name,
        ...create.flatMap((sql) => CREATES_INDEX.exec(sql)?.[1] ?? []),
      ]),
    );
  const declared = [...names.values()].flatMap((held) => [...held.keys()]);
  // And the index of a constraint renames that, which has its name among its table's.
  const constraints = current.tables.flatMap((table) =>
    [...(table.checks ?? []), ...table.foreignKeys].map((each) => each.name),
  );
  const taken = new Set([...recorded, ...declared, ...relations, ...constraints]);
  const plan: Plan = { up: [], down: [] };
  const stay = new Map(
    entities.map((entity) => {
      const keys = findTable(current, entity.table)?.foreignKeys ?? [];
      return [entity.table, new Set([...declaredChecks(entity), ...keys].map(({ name }) => name))];
    }),
  );
  const checksOf = (table: TableDescription): Pick<TableDescription, 'checks'> => {
    const own = names.get(table.name);
    const unnamed = table.indexes.some(
      (index) => mayBeConstraintBacked(index) && own?.has(index.name) !== true,
    );
    if (table.checks === undefined || own === undefined || !unnamed) return {};
    const checks = table.checks.map((check) => {
      if (!own.has(check.name) || stay.get(table.name)?.has(check.name) === true) return check;
      const name = aside(check.name, taken);
      const rename = (from: string, to: string): string =>
        `alter table ${identifier(table.name).text} rename constraint ${identifier(from).text} to ${identifier(to).text};`;
      plan.up.push(rename(check.name, name));
      plan.down.push(rename(name, check.name));
      return { ...check, name };
    });
    return { checks };
  };
  const renamed = (table: string, index: IndexDescription): IndexDescription => {
    const own = names.get(table);
    const elsewhere = [...names].some(([other, held]) => other !== table && held.has(index.name));
    if (index.primary || own?.has(index.name) === true || !elsewhere) return index;
    const same = [...(own ?? [])].find(
      ([each, shape]) =>
        !recorded.has(each) && stay.get(table)?.has(each) !== true && shape === indexShape(index),
    );
    const name = same?.[0] ?? aside(index.name, taken);
    recorded.add(name);
    const [was, is] = [identifier(index.name).text, identifier(name).text];
    // A constraint over it takes the name with it.
    plan.up.push(`alter index ${was} rename to ${is};`);
    if (own !== undefined) plan.down.push(`alter index ${is} rename to ${was};`);
    return { ...index, name };
  };
  const tables = current.tables.map((table) => ({
    ...table,
    ...checksOf(table),
    indexes: table.indexes.map((index) => renamed(table.name, index)),
  }));
  return plan.up.length === 0 ? { ...plan, current } : { ...plan, current: { ...current, tables } };
}
