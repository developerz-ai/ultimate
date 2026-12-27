// Single responsibility: the two-way map between a physical Postgres row and an entity row.
//
// Three things are not one-to-one and all three live here: the property key is camelCase while the
// column is snake_case, money is one property over two columns, and a value that came back from the
// driver is re-parsed by the column that declared it rather than trusted — int8 arrives as a
// string, timestamptz may arrive as one, and a silent `NaN` is worse than a loud throw.

import { columnFor, columnName, moneyColumns } from './column';
import { narrowMoney } from './columns';
import { kindOf } from './cursor';
import type { EntityCore } from './entity';
import { invariantViolated } from './errors';
import { pgInstantMicros, seekAlias } from './instant';
import { holdsJsonNull } from './json-null';
import type { RowUpdate } from './patch-increment';
import { arrayFromDriver, NOT_AN_ARRAY } from './pg-array-decode';
import type { SortKey } from './tenancy';
import type { AnyColumn, MoneyValue } from './types';

export type PhysicalRow = Readonly<Record<string, unknown>>;

const MONEY_PARTS = new Set(['minor', 'currency']);

/**
 * `price` -> `price_minor`, `price_currency`, `price_scale`. Everything else is one snake_case
 * column.
 *
 * The scale column is nullable and is the only one of the three an amount may omit: `null` means
 * "the currency's own minor unit", which is every row written before the column existed. It is NOT
 * addressable as a predicate or a sort key (`MONEY_PARTS` below, and `cursor.ts`'s copy) — a scale
 * says which units `minor` counts, so ordering or filtering by it compares two different questions.
 */
export const columnsOf = (property: string, column: AnyColumn): readonly string[] => {
  if (column.$meta.kind !== 'money') return [columnName(property, column.$meta)];
  const parts = moneyColumns(property, column.$meta);
  // Two columns for an adopted amount that has no scale column: the list IS the projection, so a
  // name here that the table does not have is a `42703` on the first select.
  return parts.scale === null
    ? [parts.minor, parts.currency]
    : [parts.minor, parts.currency, parts.scale];
};

/**
 * A predicate or sort key names a property, never a physical column — so `orgId` becomes
 * `org_id` in exactly one place, and a name the entity never declared cannot reach the SQL.
 */
export const physicalName = <Row>(entity: EntityCore<Row>, path: string): string => {
  const [property = path, part] = path.split('.');
  const column = columnFor(entity.$columns, property);
  if (column === undefined) {
    throw invariantViolated(
      entity.$name,
      'column',
      `no column "${path}" — pick from: ${Object.keys(entity.$columns).join(', ')}`,
    );
  }
  const isMoney = column.$meta.kind === 'money';
  if (part === undefined) {
    if (!isMoney) return columnName(property, column.$meta);
    throw invariantViolated(
      entity.$name,
      property,
      `${property} is money: name ${property}.minor or ${property}.currency`,
    );
  }
  if (!isMoney || !MONEY_PARTS.has(part)) {
    throw invariantViolated(entity.$name, property, `${property} has no part "${part}"`);
  }
  const parts = moneyColumns(property, column.$meta);
  return part === 'minor' ? parts.minor : parts.currency;
};

/** Every physical column of the entity, in declaration order. */
export const allColumns = <Row>(entity: EntityCore<Row>): readonly string[] =>
  Object.entries(entity.$columns).flatMap(([property, column]) => columnsOf(property, column));

/**
 * Row (or patch) -> the columns to write. Absent properties are skipped rather than nulled,
 * which is what makes the same function serve `insert` and a partial `update` — and a property
 * PRESENT with the value `undefined` is absent too, as `namedColumns` already reads it. The common
 * patch is built from optional action input (`{ body: input.body }`), and binding that `undefined`
 * as NULL wiped the column the caller never meant to touch. NULL is written only for `null`.
 */
export const bindValues = <Row>(
  entity: EntityCore<Row>,
  values: RowUpdate<Row>,
): ReadonlyMap<string, unknown> => {
  const bound = new Map<string, unknown>();
  // `MoneyInput` lets a writer hand a `bigint`; the row type is `MoneyValue`. `memoryRepo` calls
  // the same narrowing before it stores, so what the two drivers write is one value.
  const record = narrowMoney(entity.$columns, values) as Readonly<Record<string, unknown>>;
  for (const [property, column] of Object.entries(entity.$columns)) {
    if (!Object.hasOwn(record, property)) continue;
    const value = record[property];
    if (value === undefined) continue;
    if (column.$meta.kind !== 'money') {
      bound.set(columnName(property, column.$meta), bindable(column, value));
      continue;
    }
    const parts = moneyColumns(property, column.$meta);
    const money = value as MoneyValue | null | undefined;
    bound.set(parts.minor, money?.minor ?? null);
    bound.set(parts.currency, money?.currency ?? null);
    // `?? null` and not `!== undefined`: an amount at the currency's own scale carries no key at
    // all, and that absence is what the nullable column stores. A `0` written here for it would
    // claim whole units — a 100x reinterpretation of every ordinary price.
    if (parts.scale !== null) bound.set(parts.scale, money?.scale ?? null);
  }
  return bound;
};

/**
 * One array element, as a Postgres array literal spells it. Quoted always: an unquoted element
 * containing a comma, a brace or a backslash is a different array, and an empty string unquoted
 * is nothing at all.
 *
 * The `object` branch is the LAST resort and never a declared column's value: `arrayOf()` refuses
 * `jsonb`, `bytea`, `money` and a nested array at declaration (`columns-data.ts`) precisely because
 * this line has no literal for them and rendered every one as `""` — silently, and only against a
 * real table, since `memoryRepo` stores the value it was handed. A `Date` is the one object shape
 * with a literal, so it is named above.
 */
const arrayElement = (value: unknown): string => {
  if (value === null || value === undefined) return 'NULL';
  const text =
    value instanceof Date ? value.toISOString() : typeof value === 'object' ? '' : String(value);
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
};

/**
 * The value a parameter carries. Every column but one hands its row value straight over — the
 * measured driver behaviour is that an object binds to `jsonb`, a string binds to `numeric`,
 * `int8` and `date`, and a `Uint8Array` binds to `bytea`.
 *
 * An array is the one that cannot: Bun's `sql` serialises a JS array to `x,y`, which Postgres
 * answers with `malformed array literal` (measured). What it accepts is the literal, so this is
 * where a JS array becomes one.
 */
/**
 * A JS array as the literal Postgres accepts. Exported because a containment predicate binds one
 * too (`tags @> $1`) and building a second one there is how the two spellings drift: Bun's `sql`
 * serialises a JS array to `x,y`, which the server answers `malformed array literal`.
 */
export const arrayLiteral = (value: unknown): string =>
  `{${(Array.isArray(value) ? value : [value]).map(arrayElement).join(',')}}`;

const bindable = (column: AnyColumn, value: unknown): unknown => {
  // A NOT NULL `jsonb` column's `null` is the JSON literal, `'null'` cast back by the cell — bound
  // as SQL NULL it was refused `23502` by the very column whose schema had just accepted it.
  if (value === null && holdsJsonNull(column.$meta)) return JSON.stringify(null);
  if (value === null || value === undefined) return null;
  // A plain object is not a bindable parameter (`X_SQL_UNSAFE`), so a `jsonb` value crosses as its
  // TEXT and `pg-sql.ts`'s cell casts it back — see `cellCast` for why the cast is `::text::jsonb`.
  if (column.$meta.kind === 'jsonb') return JSON.stringify(value);
  if (column.$meta.kind !== 'array' || !Array.isArray(value)) return value;
  return arrayLiteral(value);
};

const moneyOf = (
  source: PhysicalRow,
  minor: string,
  currency: string,
  scale: string | undefined,
): unknown => {
  const amount = source[minor];
  if (amount === null || amount === undefined) return null;
  // A column the projection left out is absent, not null — and absent must read as "no scale"
  // exactly as a stored NULL does, so both take the same branch. So does a table that has no
  // scale column at all, which is why the name itself may be `undefined`.
  const declared = scale === undefined ? undefined : source[scale];
  return {
    minor: amount,
    currency: String(source[currency] ?? '').trim(),
    ...(declared === null || declared === undefined ? {} : { scale: declared }),
  };
};

/**
 * What a column's `$parse` is handed. Every kind but one takes the driver's value as it is; an
 * `arrayOf()` cell is first made the JS array its declaration says it is, because a driver hands
 * one back three ways (`pg-array-decode.ts`) and only one of them is an `Array`.
 *
 * A cell that is none of the three is the table no longer matching the entity, and it is said
 * here — `arrayOf`'s own refusal is written for a WRITE ("wrap it — [value]"), which instructs
 * nobody about a value Postgres returned.
 */
const cellOf = (entityName: string, property: string, column: AnyColumn, value: unknown) => {
  if (column.$meta.kind !== 'array') return value;
  const members = arrayFromDriver(column.$meta, value);
  if (members !== NOT_AN_ARRAY) return members;
  throw invariantViolated(
    entityName,
    property,
    `the database returned ${typeof value === 'string' ? `text that is not a Postgres array literal (${value.length} characters)` : `a ${typeof value}`} for an arrayOf() column — the table no longer matches the entity`,
  );
};

/** One column as the decoder reads it: the property, its column, and its physical names. */
type DecodeStep = readonly [
  property: string,
  column: AnyColumn,
  head: string | undefined,
  currency: string | undefined,
  scale: string | undefined,
];

/**
 * The physical names, derived once per column map. Column names never change after `entity()`,
 * and deriving them per row was most of a list's CPU: `snake` is a regex replace, and it ran once
 * per column per row (measured 2026-11-06: 35.6% self time of a 100-row list). Weak, so a test's
 * throwaway entity is not held by it.
 */
const DECODE_PLANS = new WeakMap<object, readonly DecodeStep[]>();

const decodePlan = (columns: EntityCore<unknown>['$columns']): readonly DecodeStep[] => {
  const known = DECODE_PLANS.get(columns);
  if (known !== undefined) return known;
  const steps = Object.entries(columns).map(([property, column]): DecodeStep => {
    const [head, currency, scale] = columnsOf(property, column);
    return [property, column, head, currency, scale];
  });
  DECODE_PLANS.set(columns, steps);
  return steps;
};

/**
 * Physical row -> entity row. A column the projection left out is left out here too, so a
 * `select` narrows the object as well as the statement.
 */
export const decodeRow = <Row>(entity: EntityCore<Row>, source: PhysicalRow): Row =>
  decodeBy(decodePlan(entity.$columns), entity, source);

/**
 * `decodeRow` for every row of ONE result, whose rows all have the columns of the first. The entity's
 * columns are looked for once and not in each row: for 11 of 53 columns that was a quarter of the
 * decoding's processor time (measured 2026-12-26, 100 rows: 130 to 95 microseconds).
 */
export const decodeRows = <Row>(
  entity: EntityCore<Row>,
  sources: readonly PhysicalRow[],
): Row[] => {
  const [first] = sources;
  if (first === undefined) return [];
  const steps = decodePlan(entity.$columns).filter(
    ([, , head]) => head !== undefined && head in first,
  );
  return sources.map((source) => decodeBy(steps, entity, source));
};

const decodeBy = <Row>(
  steps: readonly DecodeStep[],
  entity: EntityCore<Row>,
  source: PhysicalRow,
): Row => {
  const row: Record<string, unknown> = {};
  for (const [property, column, head, currency, scale] of steps) {
    if (head === undefined || !(head in source)) continue;
    // Decided by the column's KIND and never by how many names came back: a money column whose
    // table has no scale column projects two names, and reading that as a non-money column handed
    // the caller a raw minor unit where a `Money` belongs.
    const value =
      column.$meta.kind === 'money' && currency !== undefined
        ? moneyOf(source, head, currency, scale)
        : source[head];
    // `holdsJsonNull`: what the driver hands back for a stored `'null'::jsonb` is a JS `null`, and
    // in a NOT NULL `jsonb` column that is the JSON value — its schema judges it, as it judged it in.
    if (value !== undefined && (value !== null || holdsJsonNull(column.$meta))) {
      // A sealed column's stored value is not the author's to parse: it goes up as it is, and the
      // sealing seam opens it — so a row somebody left in the clear is `X_SEAL_INVALID` there
      // rather than whatever the plaintext parser thinks of its length here.
      row[property] =
        column.$meta.sealed === undefined
          ? column.$parse(cellOf(entity.$name, property, column, value))
          : value;
      continue;
    }
    if (column.$meta.notNull) {
      throw invariantViolated(
        entity.$name,
        property,
        'the database returned null for a not-null column — the table no longer matches the entity',
      );
    }
    row[property] = null;
  }
  // Every property present was validated by the column that declared it, so this is the row.
  return row as Row;
};

/**
 * The sort values a cursor has to be minted from when the DECODED row cannot hold them. Exactly
 * one kind is in that position: a `timestamptz` comes back through Bun's client as a JS `Date`,
 * which is milliseconds, while the column and the `order by` are microseconds — so a cursor minted
 * from the decoded row cuts the page at a position no row occupies, and every row inside the
 * boundary millisecond is served on no page at all.
 *
 * Keyed by the sort key PATH, because that is what `cursorFor` looks a value up by. A key the
 * statement did not carry a precision output for is simply absent, and the decoded `Date` is the
 * position — which is the behaviour every other kind has.
 */
export const sortPrecision = <Row>(
  entity: EntityCore<Row>,
  orderBy: readonly SortKey[],
  source: PhysicalRow | undefined,
): ReadonlyMap<string, unknown> => {
  const exact = new Map<string, unknown>();
  if (source === undefined) return exact;
  for (const entry of orderBy) {
    if (kindOf(entity, entry.column) !== 'timestamptz') continue;
    const micros = pgInstantMicros(source[seekAlias(physicalName(entity, entry.column))]);
    if (micros !== undefined) exact.set(entry.column, micros);
  }
  return exact;
};
