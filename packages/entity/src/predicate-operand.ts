// Single responsibility: a comparison operand, normalised or refused by the column's DECLARED KIND,
// ONCE for both drivers. `memory-match.ts` and `pg-sql.ts` each call `operandFor` before they read
// the operand, so an operand whose meaning would depend on the driver never reaches either of them:
// it is spelled one way, or it is refused with the same code in both.

import { renderFixLiteral } from '@ultimat3/core';
import { plainDateUtc } from '@ultimat3/time';
import { got } from './column-values';
import { kindOf } from './cursor';
import type { EntityCore } from './entity';
import { EntityError } from './errors';
import { instantCrosses, instantMicros } from './instant';
import { isNullish as isNull } from './is-null';
import {
  JudgedJson,
  jsonOperand,
  judgedJson,
  plannedJson,
  type Read,
  sayJsonText,
  sayUnsetKey,
} from './json-operand';
import { danglingEscape, endsInEscape } from './like';
import { beyondRange, equalsNoValue, INTEGER_TEXT, spelledOperand } from './operand-value';
import { asStored, hasNul, sayHalfCharacter } from './storable-text';
import type { Predicate } from './tenancy';
import type { ColumnKind } from './types';

/** The operators whose operand is compared to the column's value as a value of its kind. */
const COMPARING: ReadonlySet<string> = new Set(['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte']);

const RANGE: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte']);

/**
 * Postgres has no `like` for these: `integer ~~ unknown`, `uuid ~~ unknown`, `boolean ~~ unknown`
 * are each "operator does not exist" (`42883`), where memory matched the value's text. `bytea` is
 * NOT here: the server has a `bytea ~~ bytea`, so that call answers today and stays answered.
 */
const NO_LIKE_KINDS: ReadonlySet<ColumnKind | undefined> = new Set<ColumnKind | undefined>([
  'integer',
  'bigint',
  'numeric',
  'uuid',
  'boolean',
  'timestamptz',
  'date',
  'jsonb',
  'array',
]);

/**
 * The kinds each containment operator exists for; on any other it is "operator does not exist"
 * (`42883`) in Postgres, a 500 on every call, where memory compared the value as a one-element list.
 * `contains` on text is the substring search (`text-contains.ts`).
 */
const CONTAINMENT_KINDS: ReadonlyMap<string, ReadonlySet<ColumnKind>> = new Map([
  ['contains', new Set<ColumnKind>(['text', 'char', 'jsonb', 'array'])],
  ['contained-by', new Set<ColumnKind>(['jsonb', 'array'])],
  ['overlaps', new Set<ColumnKind>(['array'])],
  ['has-key', new Set<ColumnKind>(['jsonb'])],
]);

const TEXT_KINDS: ReadonlySet<ColumnKind | undefined> = new Set<ColumnKind | undefined>([
  'text',
  'char',
]);

const NUMERIC_KINDS: ReadonlySet<ColumnKind | undefined> = new Set<ColumnKind | undefined>([
  'integer',
  'bigint',
  'numeric',
]);

/** Postgres binds at most this many parameters in one statement (`bulk-write.ts` holds the same). */
const MAX_BINDS = 65_535;

/**
 * An `in` list longer than this crosses as ONE array parameter (`pg-sql-in.ts`). Half the bind
 * budget: every list a statement could carry before still compiles to the `in (…)` it always did,
 * and one past the budget — `08P01`, or a dropped connection — now answers.
 */
export const IN_LIST_AS_ARRAY_FROM = 32_768;

/**
 * The kinds whose `in` list has an array form: each element's text is what the same value bound
 * alone parses to (proved per kind, `predicate-operand.test.ts`). A `jsonb` list is one JSON list
 * (`pg-sql-in.ts`). `bytea` and an array column have no element literal (`arrayElement`, `pg-row.ts`).
 */
const ARRAY_BOUND_KINDS: ReadonlySet<ColumnKind | undefined> = new Set<ColumnKind | undefined>([
  'uuid',
  'text',
  'char',
  'boolean',
  'integer',
  'bigint',
  'numeric',
  'timestamptz',
  'date',
  'jsonb',
]);

/**
 * A `jsonb` list always does, past its one value: two lists of 32,767 with a limit beside them are
 * more than one statement binds. The planner joins the list, by the column's index where it has one.
 */
export const bindsAsArray = (kind: ColumnKind | undefined, length: number): boolean =>
  kind === 'jsonb' ? length > 1 : length >= IN_LIST_AS_ARRAY_FROM && ARRAY_BOUND_KINDS.has(kind);

/** A digit string is a cursor's MICROSECOND count to `instantMicros`, and no instant to Postgres. */
const DIGITS = /^\s*-?\d+\s*$/;

const refused = <Row>(
  entity: EntityCore<Row>,
  predicate: Predicate,
  detail: string,
  fix: string,
): EntityError =>
  new EntityError({
    code: 'X_INVARIANT_VIOLATED',
    cause: `${entity.$name}.${predicate.column} ${predicate.op}: ${detail}`,
    fix,
  });

/** ISO text with no zone: a calendar date, or a date and a wall time. */
const ZONELESS = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/;

/**
 * An instant operand is a `Date` or ISO text, read in ONE zone by both drivers. Zoneless text
 * (`'2026-01-01'`, `'2026-01-01T10:00'`) is read as UTC and handed on with its `Z`, so Postgres
 * never reads it in a session `TimeZone` this process cannot know, and memory compares instants,
 * never a `Date`'s text against the operand's (which matched every row). A number is refused: epoch
 * milliseconds bind as digits, which Postgres parses as no instant.
 */
const instantOperand = <Row>(
  entity: EntityCore<Row>,
  predicate: Predicate,
  value: unknown,
): unknown => {
  if (value instanceof Date && instantCrosses(value)) return value;
  // Year 0000 is no year to Postgres (`22008`), whatever the offset beside it.
  if (typeof value === 'string' && !DIGITS.test(value) && !value.trim().startsWith('0000-')) {
    const text = value.trim();
    // A calendar date is its midnight; a wall time without seconds gains `:00`: the instant
    // reader asks for both.
    const zoned = ZONELESS.test(text)
      ? `${text.replace(' ', 'T')}${text.length === 10 ? 'T00:00:00' : text.length === 16 ? ':00' : ''}Z`
      : value;
    if (instantMicros(zoned) !== undefined) return zoned;
  }
  throw refused(
    entity,
    predicate,
    `expected an instant — a Date or ISO-8601 text, in years 0001–9999 — ${got(value)}`,
    `.andWhere(${renderFixLiteral(predicate.column, "'<column>'")}, '${predicate.op}', new Date('2026-01-01T00:00:00Z'))   // ISO text without a zone is read as UTC; a calendar date is a date() column`,
  );
};

/**
 * A `Date` against a `date()` column is the calendar date it holds in UTC — `plainDateUtc`, the
 * conversion the column's own `$parse` makes on write. Memory compared the `Date` to the stored
 * `YYYY-MM-DD` as text; Postgres casts it. One spelling, so both compare the same two dates.
 */
const dateOperand = <Row>(
  entity: EntityCore<Row>,
  predicate: Predicate,
  value: unknown,
): unknown => {
  if (!(value instanceof Date)) return value;
  if (!Number.isNaN(value.getTime())) return plainDateUtc(value);
  throw refused(
    entity,
    predicate,
    `expected a calendar date, ${got(value)}`,
    `.andWhere(${renderFixLiteral(predicate.column, "'<column>'")}, '${predicate.op}', '2026-08-22')   // a YYYY-MM-DD string or a valid Date`,
  );
};

/**
 * An `integer()`/`bigint()` operand is not a fraction. Postgres binds it as the column's type and
 * fails `1.5` (`X_DB_STATEMENT_FAILED`, a 500) where memory answered rows; refusing here is the one
 * answer both can give, and the caller is the one who knows whether `1.5` meant `1` or `2`.
 */
const integerOperand = <Row>(
  entity: EntityCore<Row>,
  predicate: Predicate,
  value: unknown,
): unknown => {
  // A NUMBER the text spells (`'1.5'`, `'1e1'`) is the same fraction; text that is no number at
  // all equals no row, as text that is no uuid does (`operand-value.ts`).
  const fraction =
    typeof value === 'number'
      ? !Number.isInteger(value)
      : typeof value === 'string' &&
        !INTEGER_TEXT.test(value) &&
        value.trim() !== '' &&
        Number.isFinite(Number(value));
  if (!fraction) return value;
  throw refused(
    entity,
    predicate,
    `expected a whole number for an integer column, ${got(value)}`,
    `.andWhere(${renderFixLiteral(predicate.column, "'<column>'")}, '${predicate.op}', Math.ceil(value))   // or Math.floor — pick the bound the fraction meant; the column holds whole numbers`,
  );
};

/** The text as the rows hold it. One with a NUL stays as sent: no row holds it. */
const textOperand = <Row>(entity: EntityCore<Row>, predicate: Predicate, value: string): string => {
  if (hasNul(value)) return value;
  const stored = asStored(value);
  if (stored !== value) sayHalfCharacter(entity.$name, predicate.column, 'filter');
  return stored;
};

const noJson = <Row>(entity: EntityCore<Row>, predicate: Predicate): EntityError =>
  refused(
    entity,
    predicate,
    'expected a JSON value: a bigint, a function, a Map, a Set, NaN, an invalid date, undefined in a list or from a getter, a value whose toJSON() answers undefined, a cycle, raw JSON of a number JS rounds, or text with a NUL or half a character is in no json() column',
    `.andWhere(${renderFixLiteral(predicate.column, "'<column>'")}, '${predicate.op}', ${predicate.op === 'in' ? '[{ a: 1 }]' : '{ a: 1 }'})   // a plain object, list, string, finite number or boolean; a bigint, or a number of more digits than JS keeps, as the string or number the row holds`,
  );

/** The operators whose operand is a JSON value. A range has no rule here, and `has-key` reads a key. */
const READS_JSON: ReadonlySet<string> = new Set(['eq', 'neq', 'in', 'contains', 'contained-by']);

/** Where a key that is left out finds more rows, or spares fewer. The others find fewer by it. */
const WIDENED: ReadonlySet<string> = new Set(['contains', 'neq']);

/**
 * The ONE place a `json()` operand is read, each item of an `in` list too: it is its JSON text from
 * here on, or the plain value of that in a plan, so what a guard judged is what is counted and
 * written, on either driver. A string is left for the operator. One no `jsonb` holds is refused
 * rather than read as "equals no row": as a `neq` it would reach every row of a filtered write. A key
 * that was `undefined` is said, and an object that was nothing else, at any depth, is `lost`'s refusal
 * where a write would reach more rows by it.
 */
const settled = <Row>(
  entity: EntityCore<Row>,
  predicate: Predicate,
  as: (judged: JudgedJson) => unknown,
  lost?: (leaf: Predicate, emptied: string) => EntityError,
): Predicate => {
  const { column, op, value } = predicate;
  if (!READS_JSON.has(op) || operandKind(entity, column) !== 'jsonb') return predicate;
  const read: Read = { unset: false };
  const one = (asked: unknown): unknown => {
    if (isNull(asked) || typeof asked === 'string') return asked;
    const judged = judgedJson(asked, read);
    if (judged === undefined) throw noJson(entity, predicate);
    return as(judged);
  };
  // What is no list is no row (`operandFor`), whatever it would say of itself.
  if (op === 'in' && !Array.isArray(value)) return predicate;
  const sent = Array.isArray(value) && op === 'in' ? value.map(one) : one(value);
  const { emptied } = read;
  if (emptied !== undefined && lost !== undefined && WIDENED.has(op))
    throw lost(predicate, emptied);
  if (read.unset) sayUnsetKey(entity.$name, column, op);
  return sent === value ? predicate : { ...predicate, value: sent };
};

/** The predicate as a plan holds it. */
export const settledOperand = <Row>(
  entity: EntityCore<Row>,
  predicate: Predicate,
  lost?: (leaf: Predicate, emptied: string) => EntityError,
): Predicate => settled(entity, predicate, plannedJson, lost);

/** A settled operand as `=` reads it: a string that is JSON text is the value it spells. */
const equalJson = <Row>(entity: EntityCore<Row>, predicate: Predicate, value: unknown): unknown => {
  if (value instanceof JudgedJson) return value;
  const text = jsonOperand(value);
  if (text === undefined) throw noJson(entity, predicate);
  sayJsonText(entity.$name, predicate.column, predicate.op, value);
  return new JudgedJson(text);
};

/** A settled operand as `@>` and `<@` read it: a string is the JSON string, a `null` JSON's own. */
const containedJson = <Row>(entity: EntityCore<Row>, predicate: Predicate): unknown => {
  const judged = judgedJson(predicate.value ?? null, { unset: false });
  if (judged === undefined) throw noJson(entity, predicate);
  return judged.value;
};

const scalarOperand = <Row>(
  entity: EntityCore<Row>,
  predicate: Predicate,
  kind: ColumnKind | undefined,
  value: unknown,
): unknown => {
  if (isNull(value)) return value;
  if (kind === 'timestamptz') return instantOperand(entity, predicate, value);
  if (kind === 'date') return spelledOperand(kind, dateOperand(entity, predicate, value));
  // A range keeps its operand as sent: `jsonb` has an order nobody means, and no rule for it here.
  if (kind === 'jsonb') {
    return RANGE.has(predicate.op) ? value : equalJson(entity, predicate, value);
  }
  if (kind === 'integer' || kind === 'bigint') {
    return spelledOperand(kind, integerOperand(entity, predicate, value));
  }
  if (TEXT_KINDS.has(kind) && typeof value === 'string')
    return textOperand(entity, predicate, value);
  // Every spelling Postgres parses to one value is ONE operand (`operand-value.ts`): memory compared
  // the text, so a braced id, `'1e1'` or `'true'` matched there and nowhere else. A value the kind
  // cannot hold is left as written — `operandFor` decides what it means per operator.
  return spelledOperand(kind, value);
};

/**
 * The kind an operand is read as. A money amount compares as `integer` (`cursor.ts`) and is an
 * `int8` in the table: its operand has that room.
 */
export const operandKind = <Row>(entity: EntityCore<Row>, path: string): ColumnKind | undefined => {
  const kind = kindOf(entity, path);
  return kind === 'integer' && path.includes('.') ? 'bigint' : kind;
};

const inList = <Row>(
  entity: EntityCore<Row>,
  predicate: Predicate,
  kind: ColumnKind | undefined,
  list: readonly unknown[],
): readonly unknown[] => {
  const operands = list
    .map((each: unknown) => scalarOperand(entity, predicate, kind, each))
    .filter((each) => !equalsNoValue(kind, each));
  if (operands.length <= MAX_BINDS || ARRAY_BOUND_KINDS.has(kind)) return operands;
  throw refused(
    entity,
    predicate,
    `${String(operands.length)} values is more than one statement binds (${String(MAX_BINDS)}), and a ${String(kind)} column has no array form to send them as`,
    `for (let at = 0; at < values.length; at += 10_000) await db.${entity.$name}.andWhere(${renderFixLiteral(predicate.column, "'<column>'")}, 'in', values.slice(at, at + 10_000)).all()   // one statement per slice`,
  );
};

/** What each kind orders, and the edit for an operand it cannot. */
const RANGE_EDITS: ReadonlyMap<ColumnKind, { readonly noun: string; readonly check: string }> =
  new Map([
    [
      'uuid',
      {
        noun: 'a uuid',
        check: '!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)',
      },
    ],
    ['integer', { noun: 'a whole number', check: '!Number.isInteger(Number(value))' }],
    ['bigint', { noun: 'a whole number', check: '!/^-?[0-9]+$/.test(value)' }],
    ['numeric', { noun: 'a number', check: '!Number.isFinite(Number(value))' }],
    ['boolean', { noun: 'a boolean', check: "typeof value !== 'boolean'" }],
    ['date', { noun: 'a calendar date', check: 'Number.isNaN(Date.parse(value))' }],
    ['text', { noun: 'storable text', check: "value.includes('\\u0000')" }],
    ['char', { noun: 'storable text', check: "value.includes('\\u0000')" }],
  ]);

/** No row: the empty list both drivers already answer nothing for. */
const noRow = (predicate: Predicate): Predicate => ({ ...predicate, op: 'in', value: [] });

/**
 * A range against a whole number the column has no room for. Every stored value is on one side of
 * it, so it is every non-NULL row or none — memory's arithmetic, where Postgres refused the bind.
 */
const rangeBeyond = (predicate: Predicate, side: -1 | 1): Predicate => {
  const above = predicate.op === 'gt' || predicate.op === 'gte';
  return above === (side === 1)
    ? noRow(predicate)
    : { column: predicate.column, op: 'is-not-null', value: null };
};

/** An operator the column's kind has no meaning for, refused in both drivers as `like` is. */
const refuseContainment = <Row>(
  entity: EntityCore<Row>,
  predicate: Predicate,
  kind: ColumnKind,
): EntityError => {
  if (kind === 'jsonb' && predicate.op === 'overlaps') {
    return new EntityError({
      code: 'X_INVARIANT_VIOLATED',
      cause: `${entity.$name}.${predicate.column} is jsonb, and Postgres has no && (overlaps) operator for jsonb`,
      fix: `db.${entity.$name}.andWhere('${predicate.column}', 'contains', <value>)   # @> matches nested structure; && is for arrayOf() columns`,
    });
  }
  const reads = [...(CONTAINMENT_KINDS.get(predicate.op) ?? [])].join(', ');
  return refused(
    entity,
    predicate,
    `${predicate.op} reads a ${reads} column, and this column is ${kind}`,
    `.andWhere(${renderFixLiteral(predicate.column, "'<column>'")}, 'eq', value)   // a ${kind} is compared as a value — eq, in, or a gte/lt range`,
  );
};

/**
 * The predicate with its operand in the one form both drivers read, or a refusal. Every operator
 * outside the comparing set passes through untouched — containment, NULL tests and search have
 * their own rules (`containment.ts`, `is-null.ts`, `search.ts`).
 */
export const operandFor = <Row>(entity: EntityCore<Row>, asked: Predicate): Predicate => {
  const predicate = settled(entity, asked, (judged) => judged);
  const kind = operandKind(entity, predicate.column);
  if (predicate.op === 'like' && NO_LIKE_KINDS.has(kind)) {
    const column = renderFixLiteral(predicate.column, "'<column>'");
    throw refused(
      entity,
      predicate,
      `like matches text, and this column is ${String(kind)}`,
      NUMERIC_KINDS.has(kind)
        ? `.andWhere(${column}, 'gte', 100).andWhere(${column}, 'lt', 200)   // a number is matched by range, never by pattern`
        : `.andWhere(${column}, 'eq', value)   // like reads a text() or char() column; a ${String(kind)} is compared as a value — eq, in, or a gte/lt range`,
    );
  }
  if (kind !== undefined && CONTAINMENT_KINDS.get(predicate.op)?.has(kind) === false) {
    throw refuseContainment(entity, predicate, kind);
  }
  if (TEXT_KINDS.has(kind) && (predicate.op === 'like' || predicate.op === 'contains')) {
    if (typeof predicate.value !== 'string') return predicate;
    // Before the statement, so the refusal is one code and never waits for a row that reaches it.
    if (predicate.op === 'like' && endsInEscape(predicate.value)) {
      throw danglingEscape(entity.$name);
    }
    if (hasNul(predicate.value)) return noRow(predicate);
    return { ...predicate, value: textOperand(entity, predicate, predicate.value) };
  }
  if (kind === 'jsonb' && (predicate.op === 'contains' || predicate.op === 'contained-by')) {
    return { ...predicate, value: containedJson(entity, predicate) };
  }
  if (!COMPARING.has(predicate.op)) return predicate;
  if (predicate.op === 'in' && Array.isArray(predicate.value)) {
    return { ...predicate, value: inList(entity, predicate, kind, predicate.value) };
  }
  // No list, so no row (`inListSql`): it is judged as no JSON value, which nobody compares it with.
  if (predicate.op === 'in' && kind === 'jsonb') return noRow(predicate);
  const value = scalarOperand(entity, predicate, kind, predicate.value);
  const ranged = RANGE.has(predicate.op);
  const side = ranged ? beyondRange(kind, value) : 0;
  if (side !== 0) return rangeBeyond(predicate, side);
  if ((ranged || predicate.op === 'eq') && equalsNoValue(kind, value)) {
    // `eq` against a value nothing equals: no row. A range has no such answer to agree on — memory
    // ordered the text, Postgres refused the parameter (`22P02`) — so both refuse it.
    const edit = kind === undefined ? undefined : RANGE_EDITS.get(kind);
    if (!ranged || edit === undefined) return noRow(predicate);
    throw refused(
      entity,
      predicate,
      `expected ${edit.noun} for a ${String(kind)} column, ${got(value)}`,
      `if (${edit.check}) return []   // check the operand before .andWhere(${renderFixLiteral(predicate.column, "'<column>'")}, '${predicate.op}', value): a ${String(kind)} column orders ${edit.noun.replace(/^an? /, '')}s only`,
    );
  }
  return value === predicate.value ? predicate : { ...predicate, value };
};
