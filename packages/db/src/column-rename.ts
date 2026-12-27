// Single responsibility: a renamed column as SQL. `alter table … rename column` keeps the values and
// moves every index, key, CHECK, policy and view with them, so the recorded schema is moved the same
// way first: what the diff then still finds is what the author changed besides the name.

import { declaredChecks } from './check-ddl';
import type { DropConsent } from './column-drop';
import { withColumnRenamed } from './column-names';
import type { EntityDescriptionLike } from './entity-shape';
import { foreignKeyTarget } from './foreign-key';
import { foreignKeysOf, type Plan } from './foreign-key-plan';
import { indexShape } from './index-ddl';
import { declaredRules, notedRename, relationsOf, takenNames } from './index-name-moved';
import { findTable, type SchemaDescription, type TableDescription } from './introspect';
import { declaredIndexes } from './invariant-ddl';
import { type Fate, renamedColumns } from './rename-answer';
import { withSameTenantIndexes } from './same-tenant';
import { identifier } from './sql';

/**
 * What the entity now declares under another name and is otherwise the same: its own name came from
 * the column's. Renamed too, since the diff would build it a second time and drop the first. Not onto
 * a name in `taken` (`takenNames`): there the diff does just that, once the name is free.
 */
function sameThing<T extends { readonly name: string }, D extends { readonly name: string }>(
  recorded: readonly T[],
  declared: readonly D[],
  shape: (item: T | D) => string,
  taken: (name: string) => boolean,
): ReadonlyMap<string, string> {
  const wanted = new Set(declared.map((item) => item.name));
  const free = declared.filter((item) => !taken(item.name));
  const names = new Map<string, string>();
  for (const item of recorded) {
    if (wanted.has(item.name)) continue;
    const at = free.findIndex((candidate) => shape(candidate) === shape(item));
    const [match] = at === -1 ? [] : free.splice(at, 1);
    if (match !== undefined) names.set(item.name, match.name);
  }
  return names;
}

const renamed = <T extends { readonly name: string }>(
  items: readonly T[],
  names: ReadonlyMap<string, string>,
): readonly T[] => items.map((item) => ({ ...item, name: names.get(item.name) ?? item.name }));

function moveNames(
  entity: EntityDescriptionLike,
  live: TableDescription,
  relations: Set<string>,
  plan: Plan,
): TableDescription {
  const taken = takenNames(relations, live);
  const rules = declaredRules(entity);
  const table = identifier(entity.table).text;
  const push = (names: ReadonlyMap<string, string>, opening: (name: string) => string): void => {
    for (const [from, to] of names) {
      const [was, is] = [identifier(from).text, identifier(to).text];
      plan.up.push(notedRename(`${opening(was)} to ${is};`));
      plan.down.push(notedRename(`${opening(is)} to ${was};`));
    }
  };
  const constraint = (name: string): string => `alter table ${table} rename constraint ${name}`;
  const indexes = sameThing(
    live.indexes.filter((index) => !index.primary),
    declaredIndexes(entity),
    indexShape,
    (name) => taken(name) || rules.has(name),
  );
  for (const name of indexes.values()) relations.add(name);
  const expressionOf = (each: { readonly expression: string }): string => each.expression;
  const checks = sameThing(live.checks ?? [], declaredChecks(entity), expressionOf, taken);
  const keys = sameThing(live.foreignKeys, foreignKeysOf(entity), foreignKeyTarget, taken);
  // An index behind a UNIQUE constraint takes the constraint's name with it.
  push(indexes, (name) => `alter index ${name} rename`);
  push(checks, constraint);
  push(keys, constraint);
  return {
    ...live,
    indexes: renamed(live.indexes, indexes),
    foreignKeys: renamed(live.foreignKeys, keys),
    ...(live.checks === undefined ? {} : { checks: renamed(live.checks, checks) }),
  };
}

export interface ColumnRenames extends Plan {
  /** What the diff runs against: the recorded schema as these statements leave it. */
  readonly current: SchemaDescription;
  /** What the migration's name said of each column that leaves. */
  readonly fates: readonly Fate[];
}

/** Nothing renamed answers `current` itself and no statement, so no other migration moves a byte. */
export function renameColumns(
  entities: readonly EntityDescriptionLike[],
  recorded: SchemaDescription,
  consent: DropConsent,
): ColumnRenames {
  const plan: Plan = { up: [], down: [] };
  const { renamed: columns, dropped } = renamedColumns(entities, recorded, consent);
  const fates: readonly Fate[] = [...columns, ...dropped];
  let current = recorded;
  for (const { entity, from, to } of columns) {
    const rename = (old: string, next: string): string =>
      `alter table ${identifier(entity.table).text} rename column ${identifier(old).text} to ${identifier(next).text};`;
    plan.up.push(rename(from, to));
    plan.down.push(rename(to, from));
    current = { ...current, tables: withColumnRenamed(current.tables, entity.table, from, to) };
  }
  if (columns.length === 0) return { ...plan, current, fates };
  const touched = new Set(columns.map(({ entity }) => entity.table));
  const relations = new Set(relationsOf(current));
  for (const entity of withSameTenantIndexes(entities, current)) {
    const live = touched.has(entity.table) ? findTable(current, entity.table) : undefined;
    if (live === undefined) continue;
    const named = moveNames(entity, live, relations, plan);
    current = {
      ...current,
      tables: current.tables.map((table) => (table === live ? named : table)),
    };
  }
  return { ...plan, current, fates };
}
