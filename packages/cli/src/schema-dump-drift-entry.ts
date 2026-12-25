// Single responsibility: a UNIQUE index, as the `indexes: [...]` entry that declares the same one.
// Reads `pg_get_indexdef`'s spelling and answers `undefined` for any part an entry has no word for:
// a line that drops half a rule is worse than none.

import type { EntityDescriptionLike } from '@ultimat3/db';
import { quoted } from './repro-literal';
import {
  COLUMN,
  type Columns,
  columnsOf,
  conditionOf,
  parenthesised,
  split,
} from './schema-dump-drift-condition';

const KEY = new RegExp(`^(${COLUMN})( DESC)?$`);

const list = (values: readonly string[]): string => `[${values.join(', ')}]`;

/** `on:` and what else the key list says: a direction, or the one expression the index is over. */
function keysOf(text: string, propertyOf: Columns['propertyOf']): readonly string[] | undefined {
  const keys = split(text, ', ');
  const plain = keys.map((key) => KEY.exec(key));
  const columns = plain.map((key) => propertyOf(key?.[1] ?? ''));
  if (columns.every((property) => property !== undefined)) {
    const on = `on: ${list(columns.map(quoted))}, unique: true`;
    const descending = plain.map((key) => key?.[2] !== undefined);
    if (!descending.includes(true)) return [on];
    if (!descending.includes(false)) return [on, "order: 'desc'"];
    return [on, `orders: ${list(descending.map((down) => (down ? "'desc'" : 'null')))}`];
  }
  // One expression, `lower(email)` or `((a || b))`, and nothing after it: a direction, a collation
  // or an operator class on an expression key is not a thing to guess at.
  const [only = '', ...others] = keys;
  const open = only.indexOf('(');
  if (others.length > 0 || !/^[a-z0-9_]*$/.test(only.slice(0, Math.max(open, 0)))) return undefined;
  const body = parenthesised(only.slice(Math.max(open, 0)));
  if (body?.rest !== '') return undefined;
  const names = body.inner.replaceAll(/'[^']*'/g, ' ').match(new RegExp(COLUMN, 'g')) ?? [];
  const reads = [...new Set(names.map(propertyOf))].filter((name) => name !== undefined);
  if (reads.length === 0) return undefined;
  const expression = open === 0 ? body.inner : only;
  return [`on: ${list(reads.map(quoted))}, unique: true`, `expression: ${quoted(expression)}`];
}

/**
 * `definition` is an index statement past its table: `USING btree (…) [INCLUDE (…)] [WHERE …]`.
 * Any other clause (`NULLS NOT DISTINCT`, `WITH (…)`) is one no entry can carry, so it answers none.
 */
export function indexesEntry(
  definition: string,
  entity: EntityDescriptionLike,
): string | undefined {
  const columns = columnsOf(entity);
  const { propertyOf } = columns;
  const method = 'USING btree ';
  const keys = definition.startsWith(method)
    ? parenthesised(definition.slice(method.length))
    : undefined;
  if (keys === undefined) return undefined;
  const parts = [...(keysOf(keys.inner, propertyOf) ?? [])];
  if (parts.length === 0) return undefined;
  let { rest } = keys;
  if (rest.startsWith(' INCLUDE ')) {
    const payload = parenthesised(rest.slice(' INCLUDE '.length));
    const named = split(payload?.inner ?? '', ', ').map(propertyOf);
    if (payload === undefined || !named.every((name) => name !== undefined)) return undefined;
    parts.push(`include: ${list(named.map(quoted))}`);
    rest = payload.rest;
  }
  if (rest.startsWith(' WHERE ')) {
    const where = conditionOf(rest.slice(' WHERE '.length), columns);
    if (where === undefined) return undefined;
    parts.push(`where: (c) => ${where}`);
    rest = '';
  }
  return rest === '' ? `{ ${parts.join(', ')} }` : undefined;
}
