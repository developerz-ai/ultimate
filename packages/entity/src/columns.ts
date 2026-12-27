// The blessed column builders. There is exactly one way to store an id, an instant, money, a
// locale and a time zone — the alternatives (float money, naive timestamps, a single implied
// currency) are the bugs this file exists to make unreachable.

import { uuidV7 } from '@ultimat3/core';
import {
  CURRENCY_CODE_PATTERN,
  isCurrencyCode,
  isIsoDateTime,
  isMoneyScale,
  MAX_MONEY_SCALE,
} from '@ultimat3/schema';
import { isValidTimeZone } from '@ultimat3/time';
import {
  assertColumnName,
  BARE,
  column,
  GENERATED_UUID,
  makeColumn,
  makeTimestamp,
} from './column';
import { got, oneOf, textValue } from './column-values';
import { assertInstantsCross } from './instant-range';
import { refuseColumn } from './refuse';
import type {
  Column,
  ColumnMap,
  ColumnMeta,
  MoneyColumnNames,
  MoneyInput,
  MoneyValue,
  RowWrite,
  TimestampColumn,
  UuidColumn,
} from './types';

/** uuid v7: time-ordered, so a primary key index stays append-friendly. */
export const newId = (): string => uuidV7();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Lower-cased, because Postgres parses a `uuid` on the way in and prints it lower-cased on the way
 * out: the row the server stores never carries the caller's spelling, so a row this driver stored
 * verbatim was a value production does not hold. `keyOf` (`batch-read.ts`) and `sameValueOfKind`
 * (`memory-match.ts`) already narrow the same way for EQUALITY; this is the value itself, which is
 * what a caller reads back and what `countBy` keys its `Map` by — an upper-cased insert produced a
 * breakdown keyed one way in memory and the other in production. `text()` is deliberately NOT
 * narrowed: lower-casing it would merge two rows Postgres keeps apart.
 */
const parseUuid = (value: unknown): string =>
  typeof value === 'string' && UUID.test(value)
    ? value.toLowerCase()
    : refuseColumn(
        'format',
        `expected a uuid, ${got(value)}`,
        'newId() mints a uuid v7, and a reference carries the exact id the target row was inserted with — a natural key that is not a uuid is text(), a legacy int8 key is bigint()',
      );

/**
 * The one place a brand is applied. A brand is a compile-time tag with no runtime witness, so
 * there is nothing here to check that `parseUuid` has not already checked — same shape as core's
 * `parseId`, and the reason `uuid<PostId>()` needs no cast at any call site afterwards.
 */
const parseBrandedUuid = <T extends string>(value: unknown): T => parseUuid(value) as T;

/**
 * `uuid()` for a plain id, `uuid<PostId>()` to declare the brand ONCE. The brand then rides the
 * derivation — row, insert, `findById`, `update`, `delete` — so mixing two entities' ids is a
 * compile error instead of a query that silently matches nothing.
 */
export const uuid = <T extends string = string>(): UuidColumn<T> =>
  uuidWith({ ...BARE, kind: 'uuid' });

const uuidWith = <T extends string>(meta: ColumnMeta): UuidColumn<T> => ({
  ...makeColumn<T, false>(meta, parseBrandedUuid, false),
  // Narrower than the generic chain: a uuid key is generated when omitted, so it is the one
  // primary key an insert may leave out.
  primaryKey: () =>
    makeColumn<T, true>(
      { ...meta, primaryKey: true, default: GENERATED_UUID },
      parseBrandedUuid,
      true,
    ),
  // Overridden for the same reason `timestamp()`'s is: `uuid().column('user_id').primaryKey()`
  // must still be the KEY form, which is optional on insert, rather than the general one.
  column: (name) => uuidWith<T>({ ...meta, name: assertColumnName(name) }),
});

export type { TextOptions } from './columns-scalar';
export { boolean, integer, text } from './columns-scalar';

const parseInstant = (value: unknown): Date => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  // A string must be ISO-8601 naming its own instant (`@ultimat3/schema`'s `isIsoDateTime`):
  // `new Date('2026-03-14T09:00')` and `new Date('March 14, 2026')` resolved through the HOST's
  // zone on insert and seed, so one row was a different instant per container `TZ`.
  if ((typeof value === 'string' && isIsoDateTime(value)) || typeof value === 'number') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return refuseColumn(
    'format',
    `expected a UTC instant — a Date, epoch milliseconds, or an ISO-8601 string with Z or an offset — ${got(value)}`,
    "new Date('2026-03-14T09:00:00Z')   // or that ISO string — timestamp() stores an instant, so a string must name its zone; a calendar date is date(), an elapsed span integer()",
  );
};

/** Always `timestamptz`. UTC storage is not a per-table decision. */
export const timestamp = (): TimestampColumn =>
  makeTimestamp<false>({ ...BARE, kind: 'timestamptz' }, parseInstant, false);

/** The column's CHECK (`~ '^https?://'`), before the scheme is lower-cased. */
const STORED_HTTP = /^https?:\/\//i;

/**
 * An absolute http(s) URL, validated on write rather than on render: a bad URL stored once is
 * served to every reader, and `<img src>` fails silently in the browser.
 */
export const url = (): Column<string> =>
  column<string>(
    'text',
    (value) => {
      if (typeof value === 'string') {
        // Before the parse, outside its `catch`: WHATWG percent-encodes a NUL in a path, so
        // `new URL` accepts it, and the value stored is the caller's — NUL included.
        const stored = textValue(value);
        try {
          const parsed = new URL(value);
          // The scheme is stored in its canonical LOWER case: the CHECK is `~ '^https?://'`, so
          // `HTTPS://a.b` was stored by memory and refused by Postgres. Only the scheme is
          // rewritten — the rest of the URL is the caller's, byte for byte.
          // And the STORED text must itself open with it: WHATWG strips leading whitespace and
          // embedded tabs and mends `https:/a.b` before `protocol` is read, while the column keeps
          // the caller's bytes — which the CHECK then refused as a raw 23514.
          const http = parsed.protocol === 'http:' || parsed.protocol === 'https:';
          if (http && STORED_HTTP.test(stored)) {
            return stored.replace(/^https?(?=:)/i, (scheme) => scheme.toLowerCase());
          }
        } catch {
          // fall through to the shared rejection so the error names the rule
        }
      }
      return refuseColumn(
        'format',
        `expected an absolute http(s) URL, ${got(value)}`,
        "new URL('https://' + value).href   // prefix the value with https:// — url() stores an absolute http(s) URL; a path, a template or a mailto: address is text()",
      );
    },
    { check: (name) => `${name} ~ '^https?://'`, sampledAs: { kind: 'string', format: 'uri' } },
  );

/**
 * IANA identifiers, checked when the column is declared — a typo, an abbreviation or a UTC offset
 * is a startup error rather than a row nobody can format.
 *
 * The check is `@ultimat3/time`'s own `isValidTimeZone`, imported and never restated: `time` is
 * tier 1 and this package is tier 2, so the one rule is a downward import away. A local
 * `new Intl.DateTimeFormat(…)` probe was the second answer to that question, and the two stopped
 * agreeing — `Intl` answers "can I format this", never "is this IANA", and ICU 78 (Bun 1.4)
 * resolves `CET`, `EST`, `GMT`, `Zulu` and `Japan`, so `tz(['CET'])` declared a column every
 * `format` call above it then refused with `X_TIMEZONE_INVALID`. A leading-sign offset (`+01:00`)
 * resolved under every runtime this framework has shipped on, and carries no DST rule at all, so
 * it is wrong twice a year on top of being unformattable.
 */
export const tz = <const Z extends readonly string[]>(zones: Z): Column<Z[number]> => {
  // An empty set renders `x in ()`, which `x db migrate` dies on with 42601 — refused here instead.
  if (zones.length === 0) {
    refuseColumn(
      'iana-tz',
      'the set of allowed values is empty — no row could ever hold this column',
      "tz(['Europe/Bucharest']) — declare at least one IANA zone; Intl.supportedValuesOf('timeZone') lists them",
    );
  }
  for (const zone of zones) {
    if (!isValidTimeZone(zone)) {
      refuseColumn(
        'iana-tz',
        `${zone} is not an IANA time zone`,
        "tz(['Europe/Bucharest']) — an IANA region/city name. An abbreviation (CET, EST) or an offset (+02:00) carries no DST rule; Intl.supportedValuesOf('timeZone') lists every name this accepts",
      );
    }
  }
  const allowed = new Set<string>(zones);
  return column<Z[number]>(
    'text',
    (value) =>
      typeof value === 'string' && allowed.has(value)
        ? value
        : refuseColumn(
            'iana-tz',
            `expected one of ${zones.join(' | ')}, ${got(value)}`,
            `tz([${zones.map((zone) => JSON.stringify(zone)).join(', ')}, …])   // add the zone to this list, then: x db gen "extend the time zone check" — or store one of these; they are a CHECK constraint`,
          ),
    { values: zones, check: oneOf(zones) },
  );
};

const BCP47 = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export const locale = <const L extends readonly string[]>(locales: L): Column<L[number]> => {
  if (locales.length === 0) {
    refuseColumn(
      'bcp-47',
      'the set of allowed values is empty — no row could ever hold this column',
      "locale(['en']) — declare at least one BCP-47 tag",
    );
  }
  for (const tag of locales) {
    if (!BCP47.test(tag)) {
      refuseColumn(
        'bcp-47',
        `${tag} is not a BCP-47 language tag`,
        "locale(['en', 'en-GB', 'pt-BR']) — a 2-3 letter language, then optional subtags after a hyphen",
      );
    }
  }
  const allowed = new Set<string>(locales);
  return column<L[number]>(
    'text',
    (value) =>
      typeof value === 'string' && allowed.has(value)
        ? value
        : refuseColumn(
            'bcp-47',
            `expected one of ${locales.join(' | ')}, ${got(value)}`,
            `locale([${locales.map((tag) => JSON.stringify(tag)).join(', ')}, …])   // add the tag to this list, then: x db gen "extend the locale check" — or store one of these; they are a CHECK constraint`,
          ),
    { values: locales, check: oneOf(locales) },
  );
};

/**
 * The column is `bigint` and the value type is a `number`, which is the one narrowing in this
 * package that can lose information — so it is the one narrowing that refuses rather than rounds.
 *
 * `number` is not a compromise here: money is projected onto every wire this framework generates,
 * and `JSON.stringify` throws on a bigint. What the wide column buys is the ability to *hold* a
 * value written by something that is not this framework — a psql session, a backfill, another
 * service — and the honest answer to reading one back is a coded refusal naming the row, not a
 * `minor` that silently rounds and not a `bigint` that crashes the response three layers later.
 * `@ultimat3/realtime` refuses the identical value for the identical reason (`pg-entity-row.ts`),
 * so the two readers of one column agree.
 */
const parseMinor = (value: unknown): number => {
  const minor =
    typeof value === 'bigint' || (typeof value === 'string' && /^-?\d+$/.test(value))
      ? Number(value)
      : value;
  if (typeof minor !== 'number' || !Number.isFinite(minor)) {
    return refuseColumn(
      'money-minor-units',
      `expected integer minor units, ${got(value)}`,
      "{ minor: 1234, currency: 'EUR' }   // integer minor units: 12.34 EUR; a formatted amount is text() and an exact decimal is decimal()",
    );
  }
  if (!Number.isInteger(minor)) {
    return refuseColumn(
      'money-minor-units',
      `got the float ${minor}; money is integer minor units — 12.34 EUR is 1234, not 12.34`,
      "{ minor: Math.round(amount * 100), currency: 'EUR' } at the call site converts the major-unit amount and decides the rounding, or name the precision instead: { minor: 1250000, currency: 'EUR', scale: 6 } is 1.25 EUR at six decimal places",
    );
  }
  if (!Number.isSafeInteger(minor)) {
    return refuseColumn(
      'money-minor-units',
      `${String(value)} is past ±${Number.MAX_SAFE_INTEGER} (Number.MAX_SAFE_INTEGER), beyond which a JS number no longer ` +
        'tells one amount from the next — money is minor units inside that range',
      "bigint()   // a column beside it holding the digits — or split the amount across rows: money()'s minor is a number so JSON.stringify carries it, and past the safe integers that is no exact amount",
    );
  }
  return minor;
};

/**
 * The bound is `@ultimat3/schema`'s, imported rather than restated — the same rule `parseScale`
 * below follows for `isMoneyScale`. This column, `moneySchema`, the OpenAPI `pattern` and the
 * CHECK at the bottom of this file are four projections of one declaration; each was individually
 * correct and would have drifted silently, since only a psql session sees the disagreement.
 */
const parseCurrency = (value: unknown): string =>
  isCurrencyCode(value)
    ? value
    : refuseColumn(
        'iso-4217',
        `expected a 3-letter ISO-4217 code, ${got(value)}`,
        "{ minor: 1234, currency: 'EUR' }   // money() takes a 3-letter uppercase ISO-4217 code; a symbol or a currency name is not one",
      );

/**
 * The decimal exponent `minor` counts in, when it is not the currency's own. `undefined` and `0`
 * are DIFFERENT values — "the currency's natural minor unit" versus "whole units" — so the key is
 * carried only when it was supplied, exactly as `@ultimat3/schema`'s `moneySchema` carries it.
 * The legal range is `isMoneyScale`'s, imported rather than restated: one bound, one declaration.
 */
const parseScale = (value: unknown): number => {
  const scale = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return isMoneyScale(scale)
    ? scale
    : refuseColumn(
        'money-scale',
        `expected a whole number of decimal places between 0 and ${MAX_MONEY_SCALE}, ${got(value)}`,
        `{ minor: 1250000, currency: 'EUR', scale: 6 }   // money() takes a whole number of decimal places from 0 to ${MAX_MONEY_SCALE} — or omit scale for the currency's own minor unit`,
      );
};

const parseMoney = (value: unknown): MoneyValue => {
  if (typeof value !== 'object' || value === null) {
    return refuseColumn(
      'money',
      `expected { minor, currency }, ${got(value)}`,
      "{ minor: 1234, currency: 'EUR' } — money() is always both parts; a bare amount is integer() or decimal(), and a formatted string is text()",
    );
  }
  const input: Partial<MoneyInput> = value;
  return {
    minor: parseMinor(input.minor),
    currency: parseCurrency(input.currency),
    ...(input.scale === undefined || input.scale === null
      ? {}
      : { scale: parseScale(input.scale) }),
  };
};

/**
 * One property, three physical columns: `<name>_minor bigint`, `<name>_currency char(3)` and
 * `<name>_scale integer null`. A single implied currency is a migration nobody wants to write
 * later, and a float is a rounding bug nobody wants to debug.
 *
 * The third column is not decoration: `scale` is what lets an amount name a sub-cent value, and
 * the entity layer used to rebuild the row as `{ minor, currency }` — so
 * `{ minor: 2, currency: 'USD', scale: 6 }` ($0.000002) was stored and read back as $0.02, a
 * silent 10,000x reinterpretation of a value the type system, `t.money` and `@ultimat3/money` all
 * carry. `null` in the column is "no explicit scale" and decodes to an ABSENT key, never to `0`.
 */
export interface MoneyOptions {
  /**
   * Where the three columns already live, for a table this framework did not create. Named per
   * part and merged over `<name>_minor` / `<name>_currency` / `<name>_scale`, so a legacy
   * `amount_cents` beside a `currency` is two words rather than three.
   *
   * `scale: null` says the table has no scale column at all. What that costs is stated where the
   * option is declared (`MoneyColumnNames`): every amount is then at the currency's own minor
   * unit. What it does NOT cost is correctness — an absent scale already means exactly that.
   */
  readonly columns?: MoneyColumnNames;
}

export const money = (options: MoneyOptions = {}): Column<MoneyValue> =>
  column<MoneyValue>(
    'money',
    parseMoney,
    options.columns === undefined ? {} : { parts: checkedParts(options.columns) },
  );

/** Every part named goes through the same identifier rule a `.column()` does. */
const checkedParts = (columns: MoneyColumnNames): MoneyColumnNames => ({
  ...(columns.minor === undefined ? {} : { minor: assertColumnName(columns.minor) }),
  ...(columns.currency === undefined ? {} : { currency: assertColumnName(columns.currency) }),
  ...(columns.scale === undefined || columns.scale === null
    ? { ...(columns.scale === null ? { scale: null } : {}) }
    : { scale: assertColumnName(columns.scale) }),
});

/**
 * Money is the one column whose write type is wider than its row type — `MoneyInput` takes a
 * `bigint` so a minor unit read straight off a `bigint` column needs no conversion at the call
 * site — so it is the one column where "the caller's value" and "the row's value" can differ.
 * This is where they stop differing, and BOTH drivers call it: `bindValues` before a statement,
 * `memoryRepo`'s `write` before it stores. A rule applied to one of them and not the other is
 * exactly the drift the two-driver split exists to prevent — here it would mean an in-memory row
 * holding a `bigint` that `JSON.stringify` refuses while the Postgres row holds a `number`.
 *
 * Every other kind is returned untouched HERE: writes are asserted, not parsed, and money is the
 * only kind whose declared TYPE widens. `uuid` is narrowed too and is narrowed beside this one
 * (`narrowUuid`), because its width is in the value's spelling rather than in its type. A value
 * already holding safe-integer minor units is left alone — that is the overwhelmingly common case
 * and it costs one `typeof`-grade check and no allocation (axiom 6); everything else goes through
 * `parseMinor`, so a `bigint` narrows and a float is refused with the same message it would get
 * coming back from the database.
 */
export const narrowMoney = <Row>(columns: ColumnMap, row: Row): Row => {
  let narrowed: Record<string, unknown> | undefined;
  const record = row as Readonly<Record<string, unknown>>;
  for (const [property, column] of Object.entries(columns)) {
    if (column.$meta.kind !== 'money') continue;
    const value = record[property] as Partial<MoneyInput> | null | undefined;
    if (value === null || value === undefined || Number.isSafeInteger(value.minor)) continue;
    // Spread rather than rebuild: `currency` is the column's to validate on read and Postgres's
    // to CHECK on write, and narrowing a minor unit is not the place to start refusing one.
    narrowed ??= { ...record };
    narrowed[property] = { ...value, minor: parseMinor(value.minor) };
  }
  return (narrowed ?? row) as Row;
};

/**
 * The second narrowing, and the same shape as the one above: what the caller spelled in is wider
 * than what the row holds. Postgres parses a `uuid` on the way IN and prints it lower-cased on the
 * way OUT, so an upper-cased insert is stored — and read back — lower-cased there whatever the
 * writer typed, while the in-memory driver kept the spelling verbatim.
 *
 * That was one value with two spellings across the two drivers, not a cosmetic difference: `keyOf`
 * (`batch-read.ts`) and `sameValueOfKind` (`memory-match.ts`) already narrow a `uuid` for
 * EQUALITY, so the row was found either way, but `countBy` keys its `Map` by the value it read off
 * the row — so `counts.get(id)` answered the count in production and `undefined` in memory, from
 * one call. `text()` is deliberately never narrowed: lower-casing it would merge two rows Postgres
 * keeps apart.
 *
 * At the write entry rather than in `bindValues`, for `narrowMoney`'s reason: `entity.$assert`
 * runs before a statement exists, so an invariant reading an id must see the value the row will
 * hold. `parseUuid` applies the same rule on the read side (`decodeRow`, `entity.$parse`).
 */
const narrowUuid = <Row>(columns: ColumnMap, row: Row): Row => {
  let narrowed: Record<string, unknown> | undefined;
  const record = row as Readonly<Record<string, unknown>>;
  for (const [property, column] of Object.entries(columns)) {
    if (column.$meta.kind !== 'uuid') continue;
    const value = record[property];
    // A string Postgres would refuse is refused HERE, in both drivers, with the column parser's
    // message: a repository write is not parsed, so memory stored `…-0000000000p0` that Postgres
    // answered 22P02 for. Anything else non-string is the column parser's (or the server's).
    if (typeof value !== 'string') continue;
    parseUuid(value);
    const lower = value.toLowerCase();
    // No allocation for the overwhelmingly common case, an id already lower-cased (axiom 6).
    if (lower === value) continue;
    narrowed ??= { ...record };
    narrowed[property] = lower;
  }
  return (narrowed ?? row) as Row;
};

/**
 * The same narrowing at a write METHOD'S entry, typed honestly: what a caller may spell in,
 * the row the entity declares out.
 *
 * `narrowMoney` is `<Row>(columns, row: Row): Row` — sound for `bindValues`, whose input and
 * output are both a patch, and a lie for a full row that arrived as `RowWrite<Row>`, which is
 * exactly the position `Repo.insert`/`insertAll`/`upsertAll` are in. Narrowing here rather than at
 * `bindValues` is also what makes an `assert` invariant judge the value the row will HOLD instead
 * of the spelling a caller happened to use: `entity.$assert` runs before the statement exists, so
 * a rule reading `total.minor` saw the caller's `bigint` in both drivers and the stored `number`
 * nowhere. The `as` is the one assertion this file is for — every money property is a `MoneyValue`
 * once `narrowMoney` has returned, and `parseMinor` threw for anything that could not become one.
 */
export const narrowRow = <Row>(columns: ColumnMap, values: RowWrite<Row>): Row => {
  assertInstantsCross(columns, values);
  return narrowUuid(columns, narrowMoney(columns, values)) as Row;
};

/**
 * The CHECK that stops a psql session writing a currency the app would refuse — the app's own
 * bound, projected into SQL rather than restated in it.
 *
 * SQL cannot call `isCurrencyCode`, so what crosses is `CURRENCY_CODE_PATTERN`, the pattern source
 * that predicate is built from — the same move `scaleCheck` below already makes with
 * `MAX_MONEY_SCALE`. It holds because the pattern is deliberately kept to the syntax ECMAScript
 * and POSIX ERE spell identically (see its declaration); the one thing a TypeScript test cannot
 * prove is that a real server reads it the same way, which is what
 * `currency-check.live.test.ts` sends to Postgres. Quoting is not a concern and must not become
 * one: this is a compile-time constant from tier 0, never a value.
 */
export const currencyCheck = (currencyColumn: string): string =>
  `${currencyColumn} ~ '${CURRENCY_CODE_PATTERN}'`;

/**
 * The same for the scale column: `parseScale` refuses anything outside `0…MAX_MONEY_SCALE`, and a
 * row written by a backfill or a psql session must not be able to hold a value the app would
 * refuse to read back. `is null` is legal and is the ordinary case.
 */
export const scaleCheck = (scaleColumn: string): string =>
  `${scaleColumn} is null or (${scaleColumn} >= 0 and ${scaleColumn} <= ${MAX_MONEY_SCALE})`;

// `enumerated()` lives in `enum-column.ts` — it is the one builder with a chain of its own, and
// splitting it is what kept this file under the ceiling. Re-exported so no caller had to move.
export { enumerated } from './enum-column';
