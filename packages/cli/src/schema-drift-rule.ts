// Single responsibility: what a recorded check, foreign key or unique index held once no entity
// declares it, and the declaration that puts it back under the name the migrations gave it. It is a
// rule the app relied on until a declaration went missing, so nothing here leads with its drop.

import type { EntityDescriptionLike, SchemaDescription, TableDescription } from '@ultimat3/db';
import { quoted } from './repro-literal';
import type { SchemaDifference } from './schema-diff';
import { columnsOf, conditionOf } from './schema-dump-drift-condition';
import { indexesEntry } from './schema-dump-drift-entry';
import { quoteArg } from './shell-quote';

export interface LostRule {
  readonly table: string;
  readonly name: string;
  /** What the database refuses while it stands, for the cause. */
  readonly holds: string;
  /** The edit, or the command that shows the one to make: what a fix leads with. */
  readonly declare: string;
}

/** The two schemas a difference was read between, and the entities one of them came from. */
export interface DriftSides {
  readonly declared: SchemaDescription;
  readonly recorded: SchemaDescription;
  readonly entities: readonly EntityDescriptionLike[];
}

type Of = (table: string) => EntityDescriptionLike | undefined;
type Index = TableDescription['indexes'][number];
type Key = TableDescription['foreignKeys'][number];

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

const sqlName = (column: string): string =>
  /^[a-z_][a-z0-9_$]*$/.test(column) ? column : `"${column}"`;

const within = (entity: EntityDescriptionLike): string => `in entity('${entity.name}')`;

/**
 * For a rule no line can be written for: the newest commit that touched the line declaring it, which
 * holds that line whether it was taken out, changed or only ever added. The needle is an invariant's
 * name or a column's property.
 */
const shown = (needle: string, entity: EntityDescriptionLike): string =>
  `git log -p -1 -G${quoteArg(needle.replaceAll(/[^\w-]/g, '.'))} -- '*.ts'   # shows the declaration to put back ${within(entity)}`;

const edit = (line: string, where: string): string =>
  `${line}   # ${where}: the migrations hold it already, so there is nothing to generate`;

/** The property a column is declared under, or the one it would have been once it is gone. */
const propertyFor = (entity: EntityDescriptionLike, column: string): string | undefined =>
  entity.columns.find((one) => one.column === column)?.property;
const spelled = (column: string): string =>
  column.replaceAll(/_([a-z0-9])/g, (_, next: string) => next.toUpperCase());

/** What `<table>_<own><suffix>` calls its own, or `undefined` for a name no entity would mint. */
const ownName = (name: string, table: string, suffix: string): string | undefined =>
  name.startsWith(`${table}_`) && name.endsWith(suffix)
    ? name.slice(table.length + 1, -suffix.length)
    : undefined;

/** A column's own check, as the type that carries it; any other, as the invariant it is named for. */
function checkLine(
  name: string,
  expression: string,
  recorded: TableDescription,
  entity: EntityDescriptionLike,
): string {
  const own = ownName(name, recorded.name, '_check');
  if (own === undefined) return shown(name, entity);
  const property = propertyFor(entity, own);
  if (property === undefined && recorded.columns.some((column) => column.name === own)) {
    return shown(spelled(own), entity);
  }
  if (property !== undefined) {
    const where = `as the type of ${property} ${within(entity)}`;
    const values = /^\S+ in \((.*)\)$/s.exec(expression)?.[1];
    if (values !== undefined && !values.includes('\\')) {
      const each = [...values.matchAll(/'((?:[^']|'')*)'/g)].map((one) => one[1] ?? '');
      const list = each.map((value) => quoted(value.replaceAll("''", "'"))).join(', ');
      return edit(`enumerated([${list}])`, where);
    }
    const length = /^char_length\(\S+\) <= (\d+)$/.exec(expression)?.[1];
    if (length !== undefined) return edit(`text({ max: ${length} })`, where);
  }
  const rule = conditionOf(expression, columnsOf(entity));
  return rule === undefined
    ? shown(property ?? own, entity)
    : edit(`invariants: (c) => [invariant(${quoted(own)}, ${rule})]`, within(entity));
}

/** The last column of a key is the reference's own: a tenant's stands before it. */
function referenceLine(key: Key, entity: EntityDescriptionLike, of: Of): string {
  const column = key.columns.at(-1) ?? '';
  const property = propertyFor(entity, column);
  const target = of(key.referencedTable);
  const targets = target && propertyFor(target, key.referencedColumns.at(-1) ?? '');
  if (property === undefined || targets === undefined || !IDENTIFIER.test(target?.name ?? '')) {
    return shown(property ?? spelled(column), entity);
  }
  // `set null (column)` is how a key inside a tenant spells the one column it clears.
  const rule = key.onDelete?.replace(/ \(.*\)$/, '');
  const options = rule === undefined ? '' : `, { onDelete: '${rule}' }`;
  const at = IDENTIFIER.test(targets) ? `.${targets}` : `[${quoted(targets)}]`;
  return edit(
    `.references(() => ${target?.name}${at}${options})`,
    `on ${property} ${within(entity)}`,
  );
}

/** The index in the words the dump has for one, which is what the entry writer reads. */
function definitionOf(index: Index): string {
  const keys =
    index.expression === undefined
      ? index.columns.map((column, at) => {
          const direction = index.orders === undefined ? index.order : index.orders[at];
          return `${sqlName(column)}${direction === 'desc' ? ' DESC' : ''}`;
        })
      : [index.expression];
  const payload = index.include?.map(sqlName).join(', ');
  const include = payload === undefined ? '' : ` INCLUDE (${payload})`;
  return `(${keys.join(', ')})${include}${index.where === null ? '' : ` WHERE ${index.where}`}`;
}

/** Named for its columns, as `.unique()` and `indexes:` name one; else for a `c.unique()` rule. */
function uniqueLine(index: Index, table: string, entity: EntityDescriptionLike): string {
  const own = ownName(index.name, table, '_key');
  const over = index.columns.join('_');
  const property = propertyFor(entity, index.columns[0] ?? '') ?? spelled(index.columns[0] ?? '');
  if (own === undefined) return shown(index.name, entity);
  if (own === over || (own.startsWith(`${over}_`) && /_[0-9a-f]{8}$/.test(own))) {
    const entry =
      index.operatorClass === undefined
        ? indexesEntry(`USING btree ${definitionOf(index)}`, entity)
        : undefined;
    return entry === undefined
      ? shown(property, entity)
      : edit(`indexes: [${entry}]`, within(entity));
  }
  const properties = index.columns.map(columnsOf(entity).propertyOf);
  // `c.unique()` carries no predicate but the one a soft-deleted entity gives every such rule.
  const deleted = entity.columns.find((one) => one.property === 'deletedAt')?.column;
  const partial = index.where !== null && index.where !== `${deleted} is null`;
  if (partial || !properties.every((one) => one !== undefined)) return shown(own, entity);
  const list = properties.map(quoted).join(', ');
  return edit(
    `invariants: (c) => [invariant(${quoted(own)}, c.unique([${list}]))]`,
    within(entity),
  );
}

/** Whether rows this index refuses are refused without it: by the same keys, or by fewer of them. */
function keptUnique(index: Index, declared: TableDescription): boolean {
  const holds = (keys: readonly string[]): boolean =>
    keys.length > 0 && keys.every((key) => index.columns.includes(key));
  if (index.expression === undefined && holds(declared.primaryKey)) return true;
  return declared.indexes.some(
    (one) =>
      one.unique &&
      one.expression === index.expression &&
      (one.where === null || one.where === index.where) &&
      holds(one.columns),
  );
}

/**
 * `undefined` for a difference that is no lost rule: a column, a table, an index only a reader
 * uses, and a rule that still stands under another name, whose old one is a copy to drop.
 */
export function lostRule(difference: SchemaDifference, sides: DriftSides): LostRule | undefined {
  const { name, part } = difference;
  const of: Of = (table) => sides.entities.find((one) => one.table === table);
  const table = sides.recorded.tables.find((one) => one.name === difference.table);
  const now = sides.declared.tables.find((one) => one.name === difference.table);
  const entity = of(difference.table);
  if (difference.direction !== 'undeclared') return undefined;
  if (table === undefined || now === undefined || entity === undefined) return undefined;
  if (part === 'check') {
    const check = table.checks?.find((one) => one.name === name);
    if (check === undefined) return undefined;
    if (now.checks?.some((one) => one.expression === check.expression)) return undefined;
    return {
      table: table.name,
      name,
      holds: `every row must hold ${check.expression}`,
      declare: checkLine(name, check.expression, table, entity),
    };
  }
  if (part === 'foreign key') {
    const key = table.foreignKeys.find((one) => one.name === name);
    if (key === undefined || now.foreignKeys.some((one) => sameReference(one, key))) {
      return undefined;
    }
    return {
      table: table.name,
      name,
      holds: `every "${key.columns.at(-1)}" names a row of "${key.referencedTable}"`,
      declare: referenceLine(key, entity, of),
    };
  }
  const index = table.indexes.find((one) => one.name === name);
  if (part !== 'index' || index?.unique !== true) return undefined;
  return targetOfLost(index, table, sides, of) ?? lostUnique(index, table, now, entity);
}

const sameReference = (one: Key, other: Key): boolean =>
  one.columns.at(-1) === other.columns.at(-1) && one.referencedTable === other.referencedTable;

function lostUnique(
  index: Index,
  table: TableDescription,
  now: TableDescription,
  entity: EntityDescriptionLike,
): LostRule | undefined {
  if (keptUnique(index, now)) return undefined;
  return {
    table: table.name,
    name: index.name,
    holds: `it keeps one row per ${definitionOf(index)}`,
    declare: uniqueLine(index, table.name, entity),
  };
}

/**
 * A key inside a tenant stands on a unique index of its target, which no entity spells: it comes
 * back with the reference, and with that reference gone on purpose it holds nothing.
 */
function targetOfLost(
  index: Index,
  table: TableDescription,
  sides: DriftSides,
  of: Of,
): LostRule | undefined {
  const over = index.columns.join();
  for (const source of sides.recorded.tables) {
    const holder = of(source.name);
    const now = sides.declared.tables.find((one) => one.name === source.name);
    const key = source.foreignKeys.find(
      (one) =>
        one.referencedTable === table.name &&
        one.referencedColumns.length > 1 &&
        one.referencedColumns.join() === over &&
        now?.foreignKeys.some((held) => sameReference(held, one)) === false,
    );
    if (key === undefined || holder === undefined) continue;
    return {
      table: table.name,
      name: index.name,
      holds: `"${key.name}" on table "${source.name}" stands on it, so it comes back with that reference`,
      declare: referenceLine(key, holder, of),
    };
  }
  return undefined;
}
