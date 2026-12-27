// Single responsibility: an index name that leaves one table for another. A name is one per schema
// in Postgres, so the index that has it is renamed aside, whatever takes the name after: a renamed
// index, a new table's, a build in a later step, whose `if not exists` would find the old one.

import { declaredChecks } from './check-ddl';
import type { EntityDescriptionLike } from './entity-shape';
import { foreignKeysOf, type Plan } from './foreign-key-plan';
import { viewDescriptionOf } from './generate-view';
import { indexShape, mayBeConstraintBacked } from './index-ddl';
import type { IndexDescription, SchemaDescription, TableDescription } from './introspect';
import { declaredIndexes } from './invariant-ddl';
import { withSameTenantIndexes } from './same-tenant';
import { identifier } from './sql';
import { isWord, nameOf, pastComments, tokensOf } from './sql-tokens';

export interface MovedNames extends Plan {
  /** The recorded schema with each of them under its new name, which every later arm reads. */
  readonly current: SchemaDescription;
}

/** The name of the index that a view's own statement makes. */
function createdIndex(statement: string): readonly string[] {
  const tokens = tokensOf(statement);
  const at = isWord(tokens[1], 'unique') ? 2 : 1;
  const name = isWord(tokens[at], 'index') ? tokens[at + 1] : undefined;
  return name === undefined ? [] : [nameOf(name)];
}

/**
 * What stands over a rename of an index or a constraint that `x db gen` writes. The text alone could
 * not say it: one by hand reads the same, and a squash loses that one (`ungeneratable.ts`).
 */
const RENAME_NOTE = '-- x db gen: only the name moves';

export const notedRename = (statement: string): string => `${RENAME_NOTE}\n${statement}`;
/** The last comment before it: the file's own header may stand over that. */
export const isNotedRename = (statement: string): boolean =>
  statement.slice(0, -pastComments(statement).length).trimEnd().endsWith(RENAME_NOTE);

/** Every name of the schema's one namespace: tables, views and the indexes of both. */
export const relationsOf = ({ tables, views = [] }: SchemaDescription): readonly string[] => [
  ...tables.flatMap(({ name, indexes }) => [name, ...indexes.map((index) => index.name)]),
  ...views.flatMap(({ name, create }) => [name, ...create.flatMap(createdIndex)]),
];

const constraintsOf = ({ checks = [], foreignKeys }: TableDescription): readonly string[] =>
  [...checks, ...foreignKeys].map(({ name }) => name);

/**
 * Whether no index and no constraint of `table` can be renamed to a name: the index of a UNIQUE
 * constraint is one of the namespace, `relations`, and one of its table's constraints. The renames run
 * ahead of every drop, so a name that a table gives up in the same migration is still taken. What was
 * to have it is then built under it instead, after the drops.
 */
export function takenNames(
  relations: ReadonlySet<string>,
  table: TableDescription,
): (name: string) => boolean {
  const own = new Set(constraintsOf(table));
  return (name) => relations.has(name) || own.has(name);
}

/** What `entity` calls its CHECKs and keys: `add constraint` asks for each after every rename ran. */
export const declaredRules = (entity: EntityDescriptionLike): ReadonlySet<string> =>
  new Set([...declaredChecks(entity), ...foreignKeysOf(entity)].map(({ name }) => name));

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
  // What takes a name and is no table's index: each table, each view and a materialized one's indexes.
  const others = new Set([
    ...entities.map(({ table }) => table),
    ...relationsOf({ tables: [], views: views.map(viewDescriptionOf) }),
  ]);
  const declared = [...names.values()].flatMap((held) => [...held.keys()]);
  const constraints = current.tables.flatMap(constraintsOf);
  const relations = new Set(relationsOf(current));
  const taken = new Set([...relations, ...declared, ...others, ...constraints]);
  const plan: Plan = { up: [], down: [] };
  const rules = new Map(entities.map((entity) => [entity.table, declaredRules(entity)]));
  const checksOf = (table: TableDescription): Pick<TableDescription, 'checks'> => {
    const own = names.get(table.name);
    const unnamed = table.indexes.some(
      (index) => mayBeConstraintBacked(index) && own?.has(index.name) !== true,
    );
    if (table.checks === undefined || own === undefined || !unnamed) return {};
    const checks = table.checks.map((check) => {
      if (!own.has(check.name) || rules.get(table.name)?.has(check.name) === true) return check;
      const name = aside(check.name, taken);
      const rename = (from: string, to: string): string =>
        notedRename(
          `alter table ${identifier(table.name).text} rename constraint ${identifier(from).text} to ${identifier(to).text};`,
        );
      plan.up.push(rename(check.name, name));
      plan.down.push(rename(name, check.name));
      return { ...check, name };
    });
    return { checks };
  };
  const renamed = (table: TableDescription, index: IndexDescription): IndexDescription => {
    const own = names.get(table.name);
    const elsewhere =
      others.has(index.name) ||
      [...names].some(([other, held]) => other !== table.name && held.has(index.name));
    if (index.primary || own?.has(index.name) === true || !elsewhere) return index;
    const isTaken = takenNames(relations, table);
    const same = [...(own ?? [])].find(
      ([each, shape]) =>
        !isTaken(each) && rules.get(table.name)?.has(each) !== true && shape === indexShape(index),
    );
    const name = same?.[0] ?? aside(index.name, taken);
    relations.add(name);
    const [was, is] = [identifier(index.name).text, identifier(name).text];
    // A constraint over it takes the name with it.
    plan.up.push(notedRename(`alter index ${was} rename to ${is};`));
    if (own !== undefined) plan.down.push(notedRename(`alter index ${is} rename to ${was};`));
    return { ...index, name };
  };
  const tables = current.tables.map((table) => {
    const own = { ...table, ...checksOf(table) };
    return { ...own, indexes: own.indexes.map((index) => renamed(own, index)) };
  });
  return plan.up.length === 0 ? { ...plan, current } : { ...plan, current: { ...current, tables } };
}
