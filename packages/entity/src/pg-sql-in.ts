// Single responsibility: compile an `in` list to SQL — the `in ($1, …)` it always was, or one array
// parameter once the list is long enough to spend the statement's bind budget on its own. A
// `json()` list is one parameter at any length.

import { join, type SqlFragment, sql } from '@ultimat3/db';
import { jsonOperand } from './json-operand';
import { arrayLiteral } from './pg-row';
import { bindsAsArray } from './predicate-operand';
import type { ColumnKind } from './types';

/** Nothing matches. `in ()` is a syntax error in Postgres, so an empty set needs a constant. */
export const NEVER = sql`1 = 0`;

/**
 * JSON text as a `jsonb` operand. A `jsonb` is the one kind that cannot bind as itself: the seam
 * refuses a plain object (`X_SQL_UNSAFE`), so it crosses as TEXT and the cast turns it back, exactly
 * as an insert cell does. `::text::jsonb` and not `::jsonb`: with the single cast the client
 * JSON-encodes the string it was given and `{"a":1}` arrives as the JSON *string*.
 */
export const jsonBind = (text: string): SqlFragment => sql`${text}::text::jsonb`;

/** Each `json()` operand's text; none for one nothing holds, which `operandFor` has refused. */
const jsonTexts = (list: readonly unknown[]): readonly string[] =>
  list.map((each) => jsonOperand(each)).filter((text) => text !== undefined);

/** One bind per value: a `jsonb` list of one, which an index on the column serves as `=` does. */
const bindsOf = (kind: ColumnKind | undefined, list: readonly unknown[]): readonly SqlFragment[] =>
  kind === 'jsonb' ? jsonTexts(list).map(jsonBind) : list.map((each) => sql`${each}`);

/** One bind for the list: an array literal, or for `jsonb`, which has none, one JSON list. */
const packed = (column: SqlFragment, kind: ColumnKind | undefined, list: readonly unknown[]) =>
  kind === 'jsonb'
    ? sql`${column} in (select jsonb_array_elements(${jsonBind(`[${jsonTexts(list).join()}]`)}))`
    : sql`${column} = any(${arrayLiteral(list)})`;

/**
 * `in` reads a LIST or nothing. A scalar used to be wrapped into a one-element list, which matched
 * a row here that `memoryRepo`'s `matches` refuses outright — 0 rows in memory, 1 in Postgres, from
 * a call `andWhere(column, op, value: unknown)` compiles. One answer, and it is the one
 * `@ultimat3/query`'s `filterClause` already gives: no rows.
 *
 * A NULL bound as a parameter is `col = null`, which is UNKNOWN and therefore excludes the very row
 * the caller listed — while memory's `sameValue(null, null)` includes it. Postgres has no `in` that
 * compares a null as a value, so the list is partitioned and the nulls are asked for as `is null`:
 * the `(… in (…) or … is null)` pair `eq` and `neq` already emit.
 *
 * A list past `IN_LIST_AS_ARRAY_FROM` is `= any($1)`: one parameter, the array literal, typed by
 * the column it is compared to. Bound one by one, 65,536 values are `08P01` — or a dropped
 * connection (measured on `Bun.SQL`: `X_DB_UNAVAILABLE`) — for a list memory answers. The planner
 * reads both spellings as the same `ScalarArrayOpExpr`, so the index serves either.
 */
export const inListSql = (
  column: SqlFragment,
  kind: ColumnKind | undefined,
  value: unknown,
): SqlFragment => {
  if (!Array.isArray(value)) return NEVER;
  const present = value.filter((each) => each !== null && each !== undefined);
  const list =
    present.length === 0
      ? undefined
      : bindsAsArray(kind, present.length)
        ? packed(column, kind, present)
        : sql`${column} in (${join(bindsOf(kind, present))})`;
  const nulls = present.length === value.length ? undefined : sql`${column} is null`;
  if (list === undefined) return nulls ?? NEVER;
  return nulls === undefined ? list : sql`(${list} or ${nulls})`;
};
