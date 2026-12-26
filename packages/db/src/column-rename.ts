// Single responsibility: a renamed column as SQL. `alter table … rename column` keeps the values and
// moves every index, key, CHECK, policy and view with them, so the recorded schema is moved the same
// way first: what the diff then still finds is what the author changed besides the name.

import { declaredChecks } from './check-ddl';
import type { DropConsent } from './column-drop';
import type { EntityDescriptionLike } from './entity-shape';
import { foreignKeyTarget } from './foreign-key';
import { foreignKeysOf, type Plan } from './foreign-key-plan';
import { indexShape } from './index-ddl';
import { findTable, type SchemaDescription, type TableDescription } from './introspect';
import { declaredIndexes } from './invariant-ddl';
import { type Fate, renamedColumns } from './rename-answer';
import { withSameTenantIndexes } from './same-tenant';
import { identifier } from './sql';
import { foldIdentifier, IDENTIFIER_CHAR, noiseAt, RESERVED_WORDS } from './sql-scan';

/** After these a name is a type's or a collation's, whether or not its schema stands between. */
const NAMES_A_TYPE = /(?:::|\bas|\bcollate)$/i;
/** After these it is a part of a date: `extract(year from at)`. */
const NAMES_A_PART = /(?:\bextract\s*\(|\binterval\s*'[^']*'(?:\s*\w+\s+to)?)$/i;
/** Before these it is a function's, a qualifier or an argument's. */
const IS_ANOTHER = /^(?:[(.]|=>|:=)/;

/**
 * `code` without the qualifier it ends in: `at::pg_catalog.` is `at::`. A walk and no pattern, which
 * would look for the end of the name again from every `::` in the text.
 */
function unqualified(code: string): string {
  let rest = code.trimEnd();
  while (rest.endsWith('.')) {
    rest = rest.slice(0, -1).trimEnd();
    let start = rest.length;
    if (rest.endsWith('"')) {
      start = rest.lastIndexOf('"', start - 2);
      // Two quotes are one quote of the name.
      while (start > 0 && rest[start - 1] === '"') start = rest.lastIndexOf('"', start - 2);
      start = Math.max(start, 0);
    } else {
      while (start > 0 && IDENTIFIER_CHAR.test(rest[start - 1] ?? '')) start -= 1;
    }
    rest = rest.slice(0, start).trimEnd();
  }
  return rest;
}

/** Whether what stands before a name says it is no column's. */
const namesAnother = (code: string): boolean =>
  NAMES_A_PART.test(code.trimEnd()) || NAMES_A_TYPE.test(unqualified(code));

/** The code from `at` on: a comment is a space to Postgres. */
function nextCode(expression: string, at: number): string {
  let next = at;
  while (next < expression.length) {
    const noise = noiseAt(expression, next);
    if (noise?.kind === 'line-comment' || noise?.kind === 'block-comment') next = noise.end;
    else if (/\s/.test(expression[next] ?? '')) next += 1;
    else break;
  }
  return expression.slice(next);
}

/**
 * `expression` with the column under its new name, quoted or bare as it was. A literal is data, and
 * what stands around a name says when it is another thing's. A bare word Postgres keeps for itself is
 * never a column's: the `null` of `flag is null` stays, and a new name that is one is quoted.
 */
export function respelled(expression: string, from: string, to: string): string {
  let out = '';
  /** `out` without its comments, for what stands before a name. */
  let code = '';
  const isColumn = (end: number): boolean =>
    !namesAnother(code) && !IS_ANOTHER.test(nextCode(expression, end));
  const bare = RESERVED_WORDS.has(to) ? `"${to}"` : to;
  let at = 0;
  while (at < expression.length) {
    const noise = noiseAt(expression, at);
    if (noise !== null) {
      const span = expression.slice(at, noise.end);
      const named = noise.kind === 'identifier' && span === `"${from}"` && isColumn(noise.end);
      out += named ? `"${to}"` : span;
      code += noise.kind.endsWith('comment') ? ' ' : span;
      at = noise.end;
      continue;
    }
    let end = at;
    while (end < expression.length && IDENTIFIER_CHAR.test(expression[end] ?? '')) end += 1;
    if (end === at) {
      out += expression[at];
      code += expression[at];
      at += 1;
      continue;
    }
    const word = expression.slice(at, end);
    const name = foldIdentifier(word);
    out += name === from && !RESERVED_WORDS.has(name) && isColumn(end) ? bare : word;
    code += word;
    at = end;
  }
  return out;
}

/** The recorded schema once the column has its new name: its own table, and each key onto it. */
function moved(
  schema: SchemaDescription,
  table: string,
  from: string,
  to: string,
): SchemaDescription {
  const name = (column: string): string => (column === from ? to : column);
  const text = (expression: string): string => respelled(expression, from, to);
  const keysOf = (owner: TableDescription): TableDescription['foreignKeys'] =>
    owner.foreignKeys.map((key) => ({
      ...key,
      ...(owner.name === table
        ? {
            columns: key.columns.map(name),
            onDelete: key.onDelete === null ? null : text(key.onDelete),
          }
        : {}),
      ...(key.referencedTable === table
        ? { referencedColumns: key.referencedColumns.map(name) }
        : {}),
    }));
  return {
    ...schema,
    tables: schema.tables.map((each) => {
      const foreignKeys = keysOf(each);
      if (each.name !== table) return { ...each, foreignKeys };
      return {
        ...each,
        foreignKeys,
        primaryKey: each.primaryKey.map(name),
        columns: each.columns.map((column) => ({
          ...column,
          name: name(column.name),
          ...(column.generated === undefined ? {} : { generated: text(column.generated) }),
        })),
        indexes: each.indexes.map((index) => ({
          ...index,
          columns: index.columns.map(name),
          where: index.where === null ? null : text(index.where),
          ...(index.expression === undefined ? {} : { expression: text(index.expression) }),
          ...(index.include === undefined ? {} : { include: index.include.map(name) }),
        })),
        ...(each.checks === undefined
          ? {}
          : {
              checks: each.checks.map((check) => ({
                ...check,
                expression: text(check.expression),
              })),
            }),
      };
    }),
  };
}

/**
 * What the entity now declares under another name and is otherwise the same: its own name came from
 * the column's. Renamed too, since the diff would build it a second time and drop the first. Not onto
 * a name in `taken`: a table has each constraint name once, whatever kind it is.
 */
function sameThing<T extends { readonly name: string }, D extends { readonly name: string }>(
  recorded: readonly T[],
  declared: readonly D[],
  shape: (item: T | D) => string,
  taken: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const wanted = new Set(declared.map((item) => item.name));
  const free = declared.filter((item) => !taken.has(item.name));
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

function moveNames(entity: EntityDescriptionLike, live: TableDescription, plan: Plan) {
  const table = identifier(entity.table).text;
  const push = (names: ReadonlyMap<string, string>, opening: (name: string) => string): void => {
    for (const [from, to] of names) {
      plan.up.push(`${opening(identifier(from).text)} to ${identifier(to).text};`);
      plan.down.push(`${opening(identifier(to).text)} to ${identifier(from).text};`);
    }
  };
  const constraint = (name: string): string => `alter table ${table} rename constraint ${name}`;
  const own = [...live.indexes, ...(live.checks ?? []), ...live.foreignKeys];
  const taken = new Set(own.map((each) => each.name));
  const indexes = sameThing(
    live.indexes.filter((index) => !index.primary),
    declaredIndexes(entity),
    indexShape,
    taken,
  );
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
    current = moved(current, entity.table, from, to);
  }
  if (columns.length === 0) return { ...plan, current, fates };
  const touched = new Set(columns.map(({ entity }) => entity.table));
  for (const entity of withSameTenantIndexes(entities, current)) {
    const live = touched.has(entity.table) ? findTable(current, entity.table) : undefined;
    if (live === undefined) continue;
    const named = moveNames(entity, live, plan);
    current = {
      ...current,
      tables: current.tables.map((table) => (table === live ? named : table)),
    };
  }
  return { ...plan, current, fates };
}
