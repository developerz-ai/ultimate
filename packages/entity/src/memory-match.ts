// Single responsibility: what a `Predicate` MEANS in the in-memory driver — equality, ordering and
// LIKE.
//
// Every rule here exists so the answer matches the one Postgres gives for the same predicate on the
// same column, which is why each is decided by the column's DECLARED KIND and never by the JS type
// of whichever value is in hand: the database decides by the column's type, so a driver deciding by
// `typeof` is answering a different question.

import { keyOf } from './batch-read';
import { columnFor } from './column';
import {
  arrayContains,
  arrayOverlaps,
  jsonContains,
  jsonHasKey,
  type SameElement,
} from './containment';
import { kindOf, valueAt } from './cursor';
import type { EntityCore } from './entity';
import { searchInMemory } from './feature-errors';
import { instantMicros } from './instant';
import { isNullish as isNull } from './is-null';
import { holdsJsonNull } from './json-null';
import { sameJson } from './json-operand';
import { likeMatches } from './like';
import { type InList, inListOf, type PassLists } from './memory-in-list';
import { DECIMAL_TEXT, numericOrder } from './numeric-compare';
import { operatorUnknown } from './operator';
import { isHop, orMembers, predicateNodeInvalid } from './predicate-node';
import { operandFor } from './predicate-operand';
import type { Predicate } from './tenancy';
import { isTextContains, textContainsMatches } from './text-contains';
import type { ColumnKind } from './types';
import { asInteger } from './value-key';

const sign = <T extends number | bigint | string>(left: T, right: T): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * Text in CODE-POINT order, which is byte order over UTF-8 and so Postgres' `C` collation — the
 * order `auth`'s memory adapter already keeps. JS `<` compares UTF-16 code units, which puts an
 * astral character (lead surrogate 0xD800–0xDBFF) ahead of U+E000–U+FFFF: `'😀' < '！'` is true
 * here and false there, so a page cut on a text key differed between dev and prod. The first
 * differing unit decides; `codePointAt` there reads the whole character when it is a lead surrogate.
 */
export const byCodePoint = (left: string, right: string): number => {
  const shorter = Math.min(left.length, right.length);
  for (let at = 0; at < shorter; at += 1) {
    if (left.charCodeAt(at) !== right.charCodeAt(at)) {
      return sign(left.codePointAt(at) ?? 0, right.codePointAt(at) ?? 0);
    }
  }
  return sign(left.length, right.length);
};

/**
 * Two `bytea` values as Postgres orders them, byte by byte and then the shorter first; `undefined`
 * where either side is no bytes. JavaScript compares two arrays by identity, and as text by the
 * decimal digits of their members.
 */
const byBytes = (left: unknown, right: unknown): number | undefined => {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) return undefined;
  const shorter = Math.min(left.length, right.length);
  for (let at = 0; at < shorter; at += 1) {
    if (left[at] !== right[at]) return sign(left[at] ?? 0, right[at] ?? 0);
  }
  return sign(left.length, right.length);
};

/**
 * Two values of one column, ordered as Postgres orders that column. `-1`, `0` or `1` — never a
 * difference, so a `bigint` pair needs no subtraction it cannot express in a `number`.
 */
export const compareByKind = (
  kind: ColumnKind | undefined,
  given: unknown,
  operand: unknown,
): number => {
  const [left, right] = [asInteger(kind, given), asInteger(kind, operand)];
  // NULL is the LARGEST value, which is what `order by` means in Postgres and what `nulls last`
  // ascending / `nulls first` descending spell out (`pg-sql.ts`'s `orderSql`, `@ultimat3/query`'s
  // `compareValues`). Two absences are equal, so the next sort key decides — without this rule a
  // NULL fell through to `String(left) < String(right)` and sorted as the four characters `null`,
  // somewhere in the middle of the alphabet, which is a different listing from the one the
  // database returns and a page boundary cut where the server cuts none.
  if (isNull(left) || isNull(right)) {
    return isNull(left) && isNull(right) ? 0 : isNull(left) ? 1 : -1;
  }
  // A `timestamptz` is compared in MICROSECONDS, which is what the column holds and what a cursor
  // now carries (`cursor.ts`). The two sides are not the same shape and that is the point: a
  // stored row here is a `Date` and a keyset position is a microsecond count, so a `Date`/`Date`
  // test alone would fall through to `String(left) < String(right)` and order a page by the text
  // of an ISO string against a decimal.
  if (kind === 'timestamptz') {
    const before = instantMicros(left);
    const after = instantMicros(right);
    if (before !== undefined && after !== undefined) return sign(before, after);
  }
  if (left instanceof Date && right instanceof Date) return sign(left.getTime(), right.getTime());
  // A `uuid` is ordered as a VALUE — its sixteen bytes, which is the order of its lower-cased
  // text. Compared as written, `…A` sorted before `…a` and the two are one value to Postgres.
  if (kind === 'uuid' && typeof left === 'string' && typeof right === 'string') {
    return sign(keyOf('uuid', left), keyOf('uuid', right));
  }
  // ONE numeric comparison, `numericOrder` — the same call an invariant's `gte`/`eq` makes
  // (`expr.ts`), so a row cannot pass a rule and sort as though it had failed it. Decimal kinds are
  // compared by their digits; anything else only when both sides ARE numbers, and a `number`
  // against a `bigint` is one of those: `String(2) < String(10n)` is false and Postgres says true.
  // `undefined` means the pair is not a numeric comparison, and it falls through as text.
  const numeric = numericOrder(kind !== undefined && DECIMAL_TEXT.has(kind), left, right);
  if (numeric !== undefined) return numeric;
  return byBytes(left, right) ?? byCodePoint(String(left), String(right));
};

/**
 * Equality, in the two places `===` is not what the database means. A `Date` compares by identity,
 * so `where({ publishedAt })` would match nothing here and every row there. And Postgres compares a
 * `uuid` as a VALUE — it parses the text and prints it lower-cased — so an id handed in upper case
 * matches the row there and used to miss it here, which is `findById(UPPER)` answering `null` in
 * memory and the row in production. `keyOf` is where that rule already lived, for the batched read.
 */
export const sameValueOfKind = (
  kind: ColumnKind | undefined,
  given: unknown,
  operand: unknown,
): boolean => {
  // `=` on `jsonb` compares values, never references: `{ a: 1 }` was equal to no row at all.
  if (kind === 'jsonb') return sameJson(given, operand);
  const [left, right] = [asInteger(kind, given), asInteger(kind, operand)];
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  // An instant handed over as ISO text is the instant it names, as Postgres parses the bound
  // parameter: `eq` against a stored `Date` compared an object to a string and matched no row.
  if (kind === 'timestamptz') {
    const stored = instantMicros(left);
    const given = instantMicros(right);
    if (stored !== undefined && given !== undefined) return stored === given;
  }
  if (kind === 'uuid' && typeof left === 'string' && typeof right === 'string') {
    return keyOf('uuid', left) === keyOf('uuid', right);
  }
  // A `bigint()` or `decimal()` row is decimal TEXT and `=` is numeric there: `'2.50' = 2.5` and
  // `'10' = 10` are both true in Postgres, and `===` answered false for each.
  // One driver's `int8` is a JS `bigint` and the literal beside it a `number`: `5n = 5` is true.
  // The same `numericOrder` `compareByKind` asks, so `=` and `order by` cannot disagree on a tie.
  const numeric = numericOrder(kind !== undefined && DECIMAL_TEXT.has(kind), left, right);
  if (numeric !== undefined) return numeric === 0;
  // A `bytes()` value is its bytes: two arrays that hold the same are one key to `bytea`.
  return left === right || byBytes(left, right) === 0;
};

/**
 * `col = array[…]` on an `arrayOf()` column: the same length and every element equal IN ORDER, each
 * pair by the element's own kind — Postgres' `array_eq`. `===` compared two array references and
 * matched no row where the database matched one. Unlike `@>`'s element test, a NULL element equals
 * a NULL element here: `array_eq` treats them as equal, `=` inside containment does not.
 */
const sameArrayOfKind = (
  elementKind: ColumnKind | undefined,
  given: unknown,
  operand: unknown,
): boolean =>
  Array.isArray(given) &&
  Array.isArray(operand) &&
  given.length === operand.length &&
  given.every((each: unknown, at) =>
    isNull(each) || isNull(operand[at])
      ? isNull(each) && isNull(operand[at])
      : sameValueOfKind(elementKind, each, operand[at]),
  );

/**
 * Two `arrayOf()` values as `array_cmp` orders them: element by element under the element's own
 * kind, a NULL element above every other, then the shorter first. Memory ordered their joined text.
 */
const compareArrays = (
  elementKind: ColumnKind | undefined,
  given: readonly unknown[],
  operand: readonly unknown[],
): number => {
  const shorter = Math.min(given.length, operand.length);
  for (let at = 0; at < shorter; at += 1) {
    const order = compareByKind(elementKind, given[at], operand[at]);
    if (order !== 0) return order;
  }
  return sign(given.length, operand.length);
};

/** One predicate against one stored row, in the meaning the Postgres driver compiles it to. */
export const matchesPredicate = <Row>(
  entity: EntityCore<Row>,
  row: unknown,
  asked: Predicate,
): boolean => judged(entity, row, asked, undefined);

/**
 * Every predicate of `where`, asked of the rows of one synchronous pass: what a read filters with.
 * Each operand is judged here, before a row is: Postgres refuses one it cannot read whatever the
 * table holds, and in a group whose other members decide. Build it where the pass begins, never keep
 * it past one.
 */
export const rowMatcher = <Row>(
  entity: EntityCore<Row>,
  where: readonly Predicate[],
): ((row: unknown) => boolean) => {
  const pass: Pass = { lists: new Map(), operands: new Map() };
  for (const predicate of where) readOperands(entity, predicate, pass);
  return (row) => where.every((predicate) => judged(entity, row, predicate, pass));
};

/** What a pass read of its predicates as it began: an operand's `toJSON` is asked once. */
interface Pass {
  readonly lists: PassLists;
  readonly operands: Map<Predicate, Predicate>;
}

/** The operand in the one form `pg-sql.ts` binds too, or the refusal it raises. */
const operandOf = <Row>(
  entity: EntityCore<Row>,
  asked: Predicate,
  pass: Pass | undefined,
): Predicate => {
  const read = pass?.operands.get(asked) ?? operandFor(entity, asked);
  pass?.operands.set(asked, read);
  return read;
};

/** A `none` hop the memory driver has answered: the `in` a row must NOT hold (`memory-via.ts`). */
class AnsweredNone {
  constructor(readonly found: Predicate) {}
}

export const answeredNone = (found: Predicate): Predicate => ({
  column: found.column,
  op: 'none',
  value: new AnsweredNone(found),
});

const noneOf = (asked: Predicate): Predicate | undefined =>
  asked.value instanceof AnsweredNone ? asked.value.found : undefined;

const readOperands = <Row>(entity: EntityCore<Row>, asked: Predicate, pass: Pass): void => {
  // Neither has an operand to read: a search is refused by the first row, a hop is answered before.
  if (asked.op === 'matches' || asked.op === 'via') return;
  if (asked.op === 'none') {
    const found = noneOf(asked);
    if (found !== undefined) readOperands(entity, found, pass);
    return;
  }
  if (asked.op === 'or' || asked.op === 'and') {
    for (const member of orMembers(asked)) readOperands(entity, member, pass);
    return;
  }
  if (asked.op === 'in' && Array.isArray(asked.value)) {
    passList(entity, asked, asked.value, pass);
  } else operandOf(entity, asked, pass);
};

/** The list of an `in`, read once for the pass (`memory-in-list.ts`), its refusals included. */
const passList = <Row>(
  entity: EntityCore<Row>,
  asked: Predicate,
  given: readonly unknown[],
  pass: Pass | undefined,
): InList => {
  const kind = kindOf(entity, asked.column);
  const elementKind = columnFor(entity.$columns, asked.column)?.$meta.element?.$meta.kind;
  const operands = () => listOf(operandFor(entity, asked).value);
  return inListOf(entity, asked, given, { kind, elementKind }, operands, pass?.lists);
};

const judged = <Row>(
  entity: EntityCore<Row>,
  row: unknown,
  asked: Predicate,
  pass: Pass | undefined,
): boolean => {
  // BEFORE anything is read off the row. A full-text match has no in-memory meaning — see
  // `searchInMemory` — and `valueAt(row, '$search')` would answer `undefined`, which every
  // comparison below reads as NULL and silently turns into "no rows".
  if (asked.op === 'matches') throw searchInMemory(entity.$name);
  // A group holds when any member does; no member is no row, as Postgres' `1 = 0` answers.
  if (asked.op === 'or') {
    return orMembers(asked).some((member) => judged(entity, row, member, pass));
  }
  if (asked.op === 'and') {
    return orMembers(asked).every((member) => judged(entity, row, member, pass));
  }
  // A hop needs the target's rows, which one row does not carry: the memory driver resolves it to
  // an `in` list first (`memory-via.ts`), and a store held in process cannot answer one at all.
  // Answered first, a `none` is the `in` its row must not hold — and a NULL is in no list.
  const found = noneOf(asked);
  if (found !== undefined) return !judged(entity, row, found, pass);
  if (isHop(asked)) {
    throw predicateNodeInvalid(
      entity.$name,
      `a ${asked.op} hop cannot be judged row by row in process`,
    );
  }
  // The column's declared kind, resolved once — `price.minor` included, which is the path a money
  // predicate and a money sort key both name.
  const kind = kindOf(entity, asked.column);
  const actual = valueAt(row, asked.column);
  // The row side of every NULL test. A NOT NULL `jsonb` column holding `null` holds the JSON
  // literal (`json-null.ts`), which Postgres' `is null` never matches and its `@>` compares.
  const held = columnFor(entity.$columns, asked.column);
  const rowIsNull = isNull(actual) && !(held !== undefined && holdsJsonNull(held.$meta));
  /**
   * `col = <value>`, with SQL's three-valued logic on both sides: a NULL is never EQUAL to
   * anything, the other NULL included, so `equals` answers false the moment either side is one
   * and the operators below decide what that means for them.
   *
   * The row side reads through `isNull`, so a row that never NAMED a nullable column is the same
   * row as one that stored `null` — which is what the table holds for both, and what `is-null`
   * has always answered here. `===` made them two: `eq null` skipped the absent row, `in [null]`
   * missed it and `neq null` answered it, each the opposite of the same predicate in production.
   * A `money()` column holding NULL reaches this every time, with no hand-built row at all —
   * `valueAt(row, 'price.minor')` has nothing to read.
   */
  const elementKind = held?.$meta.element?.$meta.kind;
  const equals = (candidate: unknown): boolean =>
    !rowIsNull &&
    !isNull(candidate) &&
    (kind === 'array'
      ? sameArrayOfKind(elementKind, actual, candidate)
      : sameValueOfKind(kind, actual, candidate));
  // `in` reads a LIST or nothing: an operand that is not an array matches no row, which is what
  // `predicateSql` compiles it to and what `@ultimat3/query` answers for the same operand. A NULL
  // inside the list is asked as `is null` beside the list there, for the same reason.
  if (asked.op === 'in' && Array.isArray(asked.value)) {
    const list = passList(entity, asked, asked.value, pass);
    return list.holds({ value: actual, isNull: rowIsNull }, equals);
  }
  // Judged by `predicate-operand.ts`: a zoneless instant, a fraction against an integer column.
  const predicate = operandOf(entity, asked, pass);
  // `col > NULL` is UNKNOWN in SQL and UNKNOWN is not a match, so a NULL on EITHER side matches no
  // row here either — `predicateSql` emits a bare `"col" > $1` and Postgres returns nothing. Without
  // this the fall-through compared `String(null)` as the text `"null"`, which sorts after `"5"` and
  // before `"z"`: `gt(seats, 5)` answered the null row in memory and never in production, and
  // `lt(seats, null)` answered every row. The guard is HERE and not in `compareByKind`, which also
  // orders a page — a sort puts NULLs last (`asc nulls last`) rather than dropping them.
  const unknown = (): boolean => rowIsNull || isNull(predicate.value);
  const order = (): number =>
    Array.isArray(actual) && Array.isArray(predicate.value)
      ? compareArrays(elementKind, actual, predicate.value)
      : compareByKind(kind, actual, predicate.value);
  /** `array[1] @> '{1}'`: an element is compared by its kind there, never as the text it is spelled. */
  const sameItem = (left: unknown, right: unknown): boolean =>
    sameValueOfKind(elementKind, left, right);
  switch (predicate.op) {
    // `predicateSql` compiles a null operand to `"col" is null` rather than binding it, so this
    // is the same predicate, not a widening of it.
    case 'eq':
      return predicate.value === null ? rowIsNull : equals(predicate.value);
    // `is distinct from` reads a NULL as a value on BOTH sides: TRUE where one side is null and
    // the other is not, FALSE where both are. A bound `undefined` is a NULL parameter there, so
    // the operand side reads through `isNull` and the two spellings mean one thing.
    case 'neq':
      return isNull(predicate.value) ? !rowIsNull : !equals(predicate.value);
    // What is left of `in` here is no list, or the empty one `operandFor` reads as "no row".
    case 'in':
      return false;
    case 'gt':
      return !unknown() && order() > 0;
    case 'gte':
      return !unknown() && order() >= 0;
    case 'lt':
      return !unknown() && order() < 0;
    case 'lte':
      return !unknown() && order() <= 0;
    // Real LIKE semantics, so `'draft%'` means "starts with" here exactly as it does in Postgres.
    // Treating the pattern as a substring would make the two drivers disagree.
    case 'like':
      return !unknown() && likeMatches(entity.$name, String(predicate.value), String(actual));
    case 'is-null':
      return rowIsNull;
    case 'is-not-null':
      return !rowIsNull;
    // The containment half, decided by the column's DECLARED kind exactly as everything above it
    // is: `@>` on a `jsonb` is recursive structural containment and `@>` on an array is plain
    // element containment, and those are two different operators that happen to share a symbol.
    // A NULL column value matches nothing, which is what the SQL answers too.
    case 'contains':
      if (isTextContains(kind)) return textContainsMatches(actual, predicate.value);
      return !rowIsNull && containsBy(kind, actual, predicate.value, sameItem);
    case 'contained-by':
      return !rowIsNull && containsBy(kind, predicate.value, actual, sameItem);
    // `&&` is arrays only: `operandFor` refused every other kind, as Postgres has no operator there.
    case 'overlaps':
      return !rowIsNull && arrayOverlaps(listOf(actual), listOf(predicate.value), sameItem);
    case 'has-key':
      return jsonHasKey(actual, predicate.value);
    // Unreachable for a typed call — and that is the case it exists for: an operator built from a
    // string or cast past the type fell out of this switch as `undefined`, every row failed the
    // filter and the read answered an empty list with no error. `pg-sql.ts` refuses identically.
    default:
      throw operatorUnknown(entity.$name, predicate.column, predicate.op);
  }
};

const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [value]);

/** `left @> right`, under the rule the LEFT column's kind decides. */
const containsBy = (
  kind: ColumnKind | undefined,
  left: unknown,
  right: unknown,
  same: SameElement,
): boolean =>
  kind === 'jsonb' ? jsonContains(left, right) : arrayContains(listOf(left), listOf(right), same);
