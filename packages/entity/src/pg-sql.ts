// Single responsibility: compile a `QueryPlan` into parameterised SQL. Nothing here builds a
// string from a value — `sql` binds every scalar to `$n` and refuses anything else — and every
// identifier is resolved through the entity, so a column name can only ever be one the entity
// declared. That is the whole reason this file exists instead of a template literal per method.

import { identifier, join, raw, type SqlFragment, sql } from '@ultimat3/db';
import { columnFor } from './column';
import { isNullableKey, kindOf } from './cursor';
import type { EntityCore } from './entity';
import { SOFT_DELETE_COLUMN } from './entity';
import { searchUndeclared } from './feature-errors';
import { microsToIso, seekAlias } from './instant';
import { isNullish } from './is-null';
import { JudgedJson } from './json-operand';
import { equalsNoValue } from './operand-value';
import { operatorUnknown } from './operator';
import { allColumns, arrayLiteral, columnsOf, physicalName } from './pg-row';
import { inListSql, jsonBind, NEVER } from './pg-sql-in';
import { isHop, orMembers, predicateNodeInvalid, viaValue } from './predicate-node';
import { operandFor, operandKind } from './predicate-operand';
import { viaTarget } from './predicate-screen';
import type { Predicate, QueryPlan, SortKey } from './tenancy';
import { isTextContains, textContainsSql } from './text-contains';
import type { ColumnKind } from './types';
import { isScopedVia } from './via-scope';

export interface ReadShape {
  /** Soft-deleted rows are hidden unless the caller asked for them. */
  readonly includeDeleted: boolean;
  /** The keyset position, already revived to typed values. */
  readonly seek?: readonly unknown[] | undefined;
}

export const columnRef = <Row>(entity: EntityCore<Row>, path: string): SqlFragment =>
  identifier(physicalName(entity, path));

/**
 * `websearch_to_tsquery`, and the choice is the point of the whole feature.
 *
 * `to_tsquery` reads its argument as tsquery SYNTAX — `&`, `|`, `!`, `<->`, `:*`, parentheses — so
 * a term straight out of a search box is either a `42601` on the first unbalanced paren or, worse,
 * an operator the caller did not write. `plainto_tsquery` is safe but ANDs every word and throws
 * the user's own operators away silently. `websearch_to_tsquery` is the parser Postgres ships for
 * untrusted input: it never raises a syntax error, and it gives `"quoted phrase"`, `or` and a
 * leading `-` the meaning every search box on the web already has. Cats & dogs is three terms.
 *
 * The term crosses as a BOUND PARAMETER either way — nothing here interpolates it — so the choice
 * is not what stops an injection; the parameter is. What the parser decides is whether the user's
 * punctuation is read as syntax, which is the second half of the same question.
 *
 * The configuration is spliced through `raw()`, from `SEARCH_LANGUAGES`, exactly as `asc|desc` is:
 * a closed set of one word, chosen by this file from the ENTITY's declaration and never from a
 * value on the wire. `regconfig` cannot be a bound parameter and stay index-matchable anyway.
 */
const searchSql = <Row>(entity: EntityCore<Row>, predicate: Predicate): SqlFragment => {
  const vector = entity.$search;
  if (vector === null) throw searchUndeclared(entity.$name);
  const column = identifier(vector.column);
  // The term as TEXT, whatever arrived: `websearch_to_tsquery` takes text, and a number or a null
  // reaching it as a parameter is a `42883` where the caller is owed "no rows".
  const term = predicate.value === null || predicate.value === undefined ? '' : predicate.value;
  return sql`${column} @@ websearch_to_tsquery(${raw(`'${vector.language}'`)}, ${String(term)})`;
};

/**
 * The path a predicate's column resolves through. A NULL test on a whole money property asks about
 * its amount, the one thing that is NULL when the money is: memory answers it off the property, and
 * resolving the property here refused it. An amount compared whole stays refused: no single column
 * holds one, so naming a part is the caller's to do.
 */
const nullTestPath = <Row>(entity: EntityCore<Row>, predicate: Predicate): string => {
  const asksNull =
    predicate.op === 'is-null' ||
    predicate.op === 'is-not-null' ||
    ((predicate.op === 'eq' || predicate.op === 'neq') && predicate.value === null);
  return asksNull && columnFor(entity.$columns, predicate.column)?.$meta.kind === 'money'
    ? `${predicate.column}.minor`
    : predicate.column;
};

const predicateSql = <Row>(entity: EntityCore<Row>, asked: Predicate): SqlFragment => {
  // BEFORE the column is resolved: a `matches` predicate names `SEARCH_PROPERTY`, and an `or` group
  // `OR_PROPERTY` — neither is a column, and neither must ever be looked up as one.
  if (asked.op === 'matches') return searchSql(entity, asked);
  if (asked.op === 'or') return orSql(entity, asked);
  if (asked.op === 'and') return andSql(entity, asked);
  if (isHop(asked)) return hopSql(entity, asked);
  // The operand memory compares (`predicate-operand.ts`), or the same refusal: a fraction bound to
  // an `int4` parameter was a 500 here and rows there.
  const predicate = operandFor(entity, asked);
  const column = columnRef(entity, nullTestPath(entity, predicate));
  const value = predicate.value;
  const json = kindOf(entity, predicate.column) === 'jsonb' && !isNullish(value);
  switch (predicate.op) {
    case 'eq':
      if (json) return inListSql(column, 'jsonb', [value]);
      return value === null ? sql`${column} is null` : sql`${column} = ${value}`;
    case 'neq':
      // A value the kind cannot hold is distinct from every row, the NULL ones included — memory's
      // answer; bound, it was `22P02` or `22003` (`operand-value.ts`).
      if (equalsNoValue(operandKind(entity, predicate.column), value)) return sql`true`;
      // `is distinct from` so a null on either side compares as a value, not as unknown.
      if (value instanceof JudgedJson) {
        return sql`${column} is distinct from ${jsonBind(value.text)}`;
      }
      return sql`${column} is distinct from ${value}`;
    case 'in':
      return inListSql(column, kindOf(entity, predicate.column), value);
    case 'gt':
      return sql`${column} > ${value}`;
    case 'gte':
      return sql`${column} >= ${value}`;
    case 'lt':
      return sql`${column} < ${value}`;
    case 'lte':
      return sql`${column} <= ${value}`;
    case 'like':
      return sql`${column} like ${value}`;
    case 'is-null':
      return sql`${column} is null`;
    case 'is-not-null':
      return sql`${column} is not null`;
    // The containment half. The OPERAND crosses as a bound parameter in every one of them — a
    // jsonb operand as its TEXT with the same `::text::jsonb` cast an insert cell uses (the driver
    // seam refuses a plain object as a parameter), an array operand as the array literal
    // `bindValues` already builds. What is written into the statement is the operator, and the
    // operator is chosen here from a closed set of four.
    // On a `text()`/`char()` column `contains` is a case-insensitive substring (`text-contains.ts`),
    // the one meaning `@>` cannot have there; on `jsonb` and arrays it stays containment.
    case 'contains':
      return isTextContains(kindOf(entity, predicate.column))
        ? textContainsSql(
            column,
            value,
            columnFor(entity.$columns, predicate.column)?.$meta.collation,
          )
        : containmentSql(entity, predicate, 'contains');
    case 'contained-by':
      return containmentSql(entity, predicate, 'contained-by');
    case 'overlaps':
      return containmentSql(entity, predicate, 'overlaps');
    // The `?` OPERATOR, schema-qualified — not `jsonb_exists(col, $1)`, which is the same test and
    // is **not indexable**. Measured on Postgres 16 over 20,000 rows with a GIN index and
    // `enable_seqscan = off`: `data ? 'k'` plans as a Bitmap Index Scan and
    // `jsonb_exists(data, 'k')` is a Seq Scan the planner will not convert, because an index is
    // matched against an OPERATOR expression and a bare function call is not one. Shipping the
    // function form would have made `has-key` the one containment operator a declared GIN index
    // cannot serve — which is the whole reason the index is declarable.
    //
    // `operator(pg_catalog.?)` rather than a bare `?`: both round-trip through Bun's client today
    // (measured), and the qualified spelling is immune to any client that reads `?` as a
    // placeholder and to a search_path that shadows the operator. Postgres matches the index
    // against it identically — verified in the same EXPLAIN run.
    //
    // A key is a STRING or the test matches no row — `jsonHasKey`'s rule (`containment.ts`).
    // `String(value)` bound `"null"` for a null operand and `"1"` for the number 1, so Postgres
    // answered rows the memory driver never did.
    case 'has-key':
      return typeof value === 'string' ? sql`${column} operator(pg_catalog.?) ${value}` : NEVER;
    // An operator outside the vocabulary, cast past the type: the statement used to be built around
    // an `undefined` fragment and refused as `X_SQL_UNSAFE`, which names the wrong mistake. The
    // memory driver's refusal, word for word (`memory-match.ts`).
    default:
      throw operatorUnknown(entity.$name, predicate.column, predicate.op);
  }
};

/** A containment operand, cast to the column's own type: JSON text for a `jsonb` (`jsonBind`). */
const containmentSql = <Row>(
  entity: EntityCore<Row>,
  predicate: Predicate,
  op: 'contains' | 'contained-by' | 'overlaps',
): SqlFragment => {
  const column = columnRef(entity, predicate.column);
  const kind = kindOf(entity, predicate.column);
  const operand =
    kind === 'jsonb'
      ? jsonBind(JSON.stringify(predicate.value ?? null))
      : sql`${arrayLiteral(predicate.value)}`;
  if (op === 'contains') return sql`${column} @> ${operand}`;
  if (op === 'contained-by') return sql`${column} <@ ${operand}`;
  return sql`${column} && ${operand}`;
};

/**
 * The bind a seek compares against, at the precision the COLUMN keeps. Every kind but one binds
 * the revived value itself; a `timestamptz` cursor carries MICROSECONDS since the epoch
 * (`cursor.ts`), because binding a JS `Date` is the row's own position floored to the millisecond
 * — and the `order by` beside it sorts at microseconds, so the two ranked rows differently and a
 * `desc` page dropped every row inside the boundary millisecond. Proven against a real server:
 * `pg-cursor-precision.live.test.ts`.
 *
 * The cast is part of this template and not a `raw()` call: what crosses as a parameter is the ISO
 * text, and `${…}::timestamptz` is what makes the server parse it as an instant rather than infer
 * a type for it. The column stays BARE on the left, so an index can still range-scan.
 */
const seekBind = (kind: ColumnKind | undefined, value: unknown): SqlFragment | null => {
  // `null` and not a bound parameter: NULL is never the VALUE being tested, it is the shape of the
  // term. `col = $n` and `col > $n` are both unknown against a NULL bind, so binding one would
  // answer no rows where the ordering says there are some.
  if (value === null || value === undefined) return null;
  return kind === 'timestamptz' && typeof value === 'bigint'
    ? sql`${microsToIso(value)}::timestamptz`
    : sql`${value}`;
};

/**
 * Strictly past the cursor's position in this key's direction, under the ordering `orderSql`
 * writes — so NULL is the largest value on both sides of the comparison.
 *
 * `desc` is `nulls first`: a NULL cursor is at the very top, and every non-null row follows it
 * (`is not null`); a value cursor's `< $n` already excludes the NULLs above it. `asc` is
 * `nulls last`: the NULLs follow every value, so a value cursor has to REACH them explicitly or
 * page two ends at the first NULL — and a NULL cursor is the end of the listing, which is why the
 * ascending null case answers `undefined` and `seekSql` drops the whole term rather than emitting
 * SQL that can never be true.
 *
 * `or col is null` only when the column can actually hold one: on a not-null column it is dead SQL
 * the planner has to defeat before it can seek the index, on every paged read.
 */
const seekAfter = (
  column: SqlFragment,
  direction: string,
  bind: SqlFragment | null,
  nullable: boolean,
): SqlFragment | undefined => {
  if (direction === 'desc') {
    return bind === null ? sql`${column} is not null` : sql`${column} < ${bind}`;
  }
  if (bind === null) return undefined;
  return nullable ? sql`(${column} > ${bind} or ${column} is null)` : sql`${column} > ${bind}`;
};

/**
 * At the cursor's position for this key — the prefix a later key's tiebreak hangs off. `= $n` is
 * never true of a NULL in Postgres, so an absent position is `is null`: the same pair
 * `predicateSql` above already emits for `eq`, one page later.
 */
const seekEqual = (column: SqlFragment, bind: SqlFragment | null): SqlFragment =>
  bind === null ? sql`${column} is null` : sql`${column} = ${bind}`;

/**
 * The keyset seek. Two shapes, and which one is legal is decided by the ORDER, never by taste.
 *
 * Every key sorting the same way is a ROW COMPARISON — `(a, b) < ($1, $2)`. That is the shape
 * Postgres can push into a multicolumn index: measured on Postgres 16 over 20,000 rows with an
 * index on `(org, at desc, id desc)`, the row form plans as an Index Only Scan carrying the whole
 * seek as its Index Cond, while the or-chain below plans as a BitmapOr of two index scans plus a
 * Sort over everything they matched.
 *
 * A MIXED order — `published_at desc, id asc` — has no row comparison, so it is spelled out as the
 * or-chain instead. `totalOrder` no longer produces one by accident (the tiebreak follows the last
 * declared key's direction), so this branch is now reached only by a caller who wrote the mixed
 * order themselves.
 *
 * Either way every term is a plain comparison against a bare column, which is what carrying the
 * cursor at the column's own precision bought: the equality class this seek cuts on is exactly the
 * one `orderSql` sorts by, so no row can fall between the two.
 */
/**
 * A row comparison `(a, b) < ($1, $2)` is legal only when the ordering it stands for is the one
 * Postgres gives it — and a row comparison has NO null ordering: a NULL anywhere in either side
 * makes the whole comparison unknown, so under `asc nulls last` every NULL row would be excluded
 * from the very page the ordering puts it on. Uniform direction is therefore not enough; every key
 * has to be a column that cannot hold a NULL.
 */
const rowComparable = <Row>(entity: EntityCore<Row>, orderBy: readonly SortKey[]): boolean => {
  const [first] = orderBy;
  if (first === undefined || orderBy.length < 2) return false;
  return orderBy.every(
    (entry) => entry.direction === first.direction && !isNullableKey(entity, entry.column),
  );
};

const seekSql = <Row>(
  entity: EntityCore<Row>,
  orderBy: readonly SortKey[],
  seek: readonly unknown[],
): SqlFragment => {
  const binds = orderBy.map((entry, index) => seekBind(kindOf(entity, entry.column), seek[index]));
  // One key is already a scalar comparison; `(("id") > ($1))` is the same plan spelled worse.
  if (rowComparable(entity, orderBy)) {
    const columns = join(orderBy.map((entry) => columnRef(entity, entry.column)));
    // Not-null columns, so no bind here can be `null` — but the type says it can, and `sql`null``
    // for one would be a seek from a position no row is after.
    const values = join(binds.map((bind) => bind ?? sql`null`));
    return orderBy[0]?.direction === 'desc'
      ? sql`((${columns}) < (${values}))`
      : sql`((${columns}) > (${values}))`;
  }
  const terms = orderBy.flatMap((entry, index) => {
    const after = seekAfter(
      columnRef(entity, entry.column),
      entry.direction,
      binds[index] ?? null,
      isNullableKey(entity, entry.column),
    );
    // Nothing sorts after a NULL under `nulls last`, so this key's term is dead SQL — dropped
    // rather than emitted. The remaining keys still carry the page: the equality prefix below
    // reaches them as `col is null`.
    if (after === undefined) return [];
    const equal = orderBy
      .slice(0, index)
      .map((earlier, position) =>
        seekEqual(columnRef(entity, earlier.column), binds[position] ?? null),
      );
    return [sql`(${join([...equal, after], ' and ')})`];
  });
  // Every key NULL under an ascending order is the very end of the listing — no row follows it,
  // and `()` is a syntax error.
  return terms.length === 0 ? NEVER : sql`(${join(terms, ' or ')})`;
};

/**
 * A list of predicates as one conjunction, `true` when there are none — a measure's own filter
 * (`count(*) filter (where …)`) compiled by the very `predicateSql` the chain's `where` is, so a
 * filtered aggregate and a filtered read cannot mean two things.
 */
export const predicatesSql = <Row>(
  entity: EntityCore<Row>,
  where: readonly Predicate[],
): SqlFragment =>
  where.length === 0
    ? sql`true`
    : join(
        where.map((predicate) => predicateSql(entity, predicate)),
        ' and ',
      );

/** `( a or b … )`, each member compiled as any predicate is. No member is no row, never every row. */
const orSql = <Row>(entity: EntityCore<Row>, predicate: Predicate): SqlFragment => {
  const members = orMembers(predicate).map((member) => predicateSql(entity, member));
  return members.length === 0 ? NEVER : sql`(${join(members, ' or ')})`;
};

/** The one output a `none` hop's derived table has: a name no entity can declare. */
const HOP_TARGET = identifier('$hop');

/**
 * `via` is `"col" in (select "target" from "table" where …)` — one statement, the hop inlined as a
 * semi-join the planner can drive from either side. `null` in the target column never matches, as
 * `in` already answers.
 *
 * `none` is its anti-join, `not exists` and never `not in`: one NULL target makes `not in` answer no
 * row at all, and Postgres never plans it as a join. The target is read through a derived table with
 * one output, so the row's own column needs no qualifier — nothing inside can shadow its name, a hop
 * back into the same table included.
 *
 * Only a hop `readPlan` scoped is compiled: its inner where already carries the target's tenant,
 * and the target's soft delete is applied here as a top-level read of it would be.
 */
const hopSql = <Row>(entity: EntityCore<Row>, predicate: Predicate): SqlFragment => {
  if (!isScopedVia(predicate.value)) {
    throw predicateNodeInvalid(
      entity.$name,
      'a hop reached the driver without readPlan scoping it',
    );
  }
  const target = viaTarget(entity as EntityCore, predicate);
  const hop = viaValue(predicate);
  const parts = hop.where.map((inner) => predicateSql(target, inner));
  if (target.$softDelete) {
    parts.push(sql`${identifier(physicalName(target, SOFT_DELETE_COLUMN))} is null`);
  }
  const where = parts.length === 0 ? sql`true` : join(parts, ' and ');
  const column = columnRef(entity, predicate.column);
  const named = columnRef(target, hop.target);
  const from = sql`from ${identifier(target.$table)} where ${where}`;
  return predicate.op === 'none'
    ? sql`not exists (select 1 from (select ${named} as ${HOP_TARGET} ${from}) as "hop" where ${HOP_TARGET} = ${column})`
    : sql`${column} in (select ${named} ${from})`;
};

/** `( a and b … )`; no member holds for every row, as an empty conjunction does. */
const andSql = <Row>(entity: EntityCore<Row>, predicate: Predicate): SqlFragment => {
  const members = orMembers(predicate).map((member) => predicateSql(entity, member));
  return members.length === 0 ? sql`true` : sql`(${join(members, ' and ')})`;
};

export const conditions = <Row>(
  entity: EntityCore<Row>,
  plan: QueryPlan,
  shape: ReadShape,
): SqlFragment => {
  const parts = plan.where.map((predicate) => predicateSql(entity, predicate));
  if (entity.$softDelete && !shape.includeDeleted) {
    parts.push(sql`${identifier(physicalName(entity, SOFT_DELETE_COLUMN))} is null`);
  }
  if (shape.seek !== undefined) parts.push(seekSql(entity, plan.orderBy, shape.seek));
  return parts.length === 0 ? sql`true` : join(parts, ' and ');
};

/**
 * NULL's place in the ordering, WRITTEN DOWN rather than inherited from the server's default —
 * `asc nulls last`, `desc nulls first`. Identical to `@ultimat3/query`'s `orderTerm`, deliberately:
 * two pagination systems in one framework disagreeing about where a NULL sorts is the ambiguity
 * axiom 1 exists to forbid, and until 2026-08-24 this package refused a nullable sort key outright
 * rather than answer the question. Saying it out loud is also what keeps a driver whose default
 * differs from re-opening the divergence.
 *
 * `raw()` is the same closed set of one word it always was — now four words instead of two, all
 * written here and never derived from a value.
 */
const NULLS_LAST = raw('asc nulls last');
const NULLS_FIRST = raw('desc nulls first');

/**
 * Exported so every statement that orders rows (`latest-by-sql.ts`) writes NULL's place with these
 * words and no copy of them. `qualifier` prefixes each column (`"L$LB"."at"`) for a statement
 * ordering the output of a subquery.
 */
export const orderSql = <Row>(
  entity: EntityCore<Row>,
  orderBy: readonly SortKey[],
  qualifier?: SqlFragment,
): SqlFragment =>
  join(
    orderBy.map((entry) => {
      const column = columnRef(entity, entry.column);
      const ref = qualifier === undefined ? column : sql`${qualifier}.${column}`;
      return sql`${ref} ${entry.direction === 'desc' ? NULLS_FIRST : NULLS_LAST}`;
    }),
  );

/**
 * The microsecond half of every `timestamptz` sort key, under an output name no entity can declare
 * (`seekAlias`). Bun's client hands a `timestamptz` back as a JS `Date`, which is milliseconds, so
 * the row itself CANNOT carry the value the `order by` actually sorted by — a cursor minted from
 * it cuts the page at a position no row occupies, and every row inside the boundary millisecond is
 * then served on no page at all.
 *
 * `at time zone 'UTC'` rather than a bare `::text`: the bare cast renders in the session's
 * `TimeZone`, and a page position must not depend on a connection setting.
 */
const seekPrecision = <Row>(entity: EntityCore<Row>, plan: QueryPlan): readonly SqlFragment[] => {
  const seen = new Set<string>();
  return plan.orderBy.flatMap((entry) => {
    if (kindOf(entity, entry.column) !== 'timestamptz') return [];
    const physical = physicalName(entity, entry.column);
    if (seen.has(physical)) return [];
    seen.add(physical);
    return [
      sql`(${identifier(physical)} at time zone 'UTC')::text as ${identifier(seekAlias(physical))}`,
    ];
  });
};

/**
 * A projection always carries the primary key and the sort keys even when the caller did not
 * ask for them: without those values the page cannot produce the cursor that continues it.
 */
const projection = <Row>(entity: EntityCore<Row>, plan: QueryPlan): SqlFragment => {
  const precise = seekPrecision(entity, plan);
  if (plan.select === undefined) {
    return join([...allColumns(entity).map(identifier), ...precise]);
  }
  const wanted = new Set([
    ...plan.select,
    ...entity.$primaryKey,
    ...plan.orderBy.map((entry) => entry.column.split('.')[0] ?? entry.column),
  ]);
  const names = [...wanted].flatMap((property) => {
    const column = columnFor(entity.$columns, property);
    return column === undefined ? [] : columnsOf(property, column);
  });
  return join([...names.map(identifier), ...precise]);
};

export const selectStatement = <Row>(
  entity: EntityCore<Row>,
  plan: QueryPlan,
  shape: ReadShape,
  limit: number,
): SqlFragment =>
  sql`select ${projection(entity, plan)} from ${identifier(entity.$table)} where ${conditions(
    entity,
    plan,
    shape,
  )} order by ${orderSql(entity, plan.orderBy)} limit ${limit}`;

export const countStatement = <Row>(
  entity: EntityCore<Row>,
  plan: QueryPlan,
  shape: ReadShape,
): SqlFragment =>
  sql`select count(*) as count from ${identifier(entity.$table)} where ${conditions(entity, plan, shape)}`;
