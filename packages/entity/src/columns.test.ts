import { afterAll, describe, expect, test } from 'bun:test';
import { CURRENCY_CODE_PATTERN, isCurrencyCode, t } from '@ultimat3/schema';
import {
  boolean,
  currencyCheck,
  enumerated,
  integer,
  locale,
  money,
  narrowMoney,
  narrowRow,
  text,
  timestamp,
  tz,
  url,
  uuid,
} from './columns';
import { entity } from './entity';
import { clearRegistry } from './registry';
import type { MoneyInput, MoneyValue, RowWrite } from './types';

const PAST_SAFE = `past ±${Number.MAX_SAFE_INTEGER} (Number.MAX_SAFE_INTEGER)`;

afterAll(() => {
  // The registry is process-global; a leaked entity breaks an unrelated package's tests.
  clearRegistry();
});

/** The corpus every projection of the currency bound is compared against — the same list
 * `@ultimat3/schema`'s `money-value.test.ts` runs the predicate over, and the one
 * `currency-check.live.test.ts` sends to a real Postgres. */
const CURRENCY_CASES: readonly (readonly [string, boolean])[] = [
  ['USD', true],
  ['EUR', true],
  ['XBT', true],
  ['AAA', true],
  ['ZZZ', true],
  ['usd', false],
  ['UsD', false],
  ['US', false],
  ['USDD', false],
  ['US1', false],
  ['US_', false],
  ['US ', false],
  [' US', false],
  ['', false],
  ['USD\n', false],
];

describe('money', () => {
  const price = money();

  test('rejects a float — 12.34 is not 1234 minor units', () => {
    expect(() => price.$parse({ minor: 12.34, currency: 'EUR' })).toThrow(
      /money-minor-units|float/,
    );
    expect(() => price.$parse({ minor: 0.1, currency: 'EUR' })).toThrow(/float/);
    expect(() => price.$parse({ minor: Number.NaN, currency: 'EUR' })).toThrow();
  });

  test('the message tells an agent exactly what to send instead', () => {
    expect(() => price.$parse({ minor: 12.34, currency: 'EUR' })).toThrow(/1234, not 12\.34/);
  });

  test('accepts bigint, integer number and integer string — all land on one `number`', () => {
    // The column is `bigint` and a writer may hand one, but the VALUE is `@ultimat3/schema`'s
    // `MoneyValue`, whose `minor` is a number: the same amount read three ways is one row value.
    expect(price.$parse({ minor: 1234n, currency: 'EUR' }).minor).toBe(1234);
    expect(price.$parse({ minor: 1234, currency: 'EUR' }).minor).toBe(1234);
    expect(price.$parse({ minor: '-1234', currency: 'EUR' }).minor).toBe(-1234);
    for (const minor of [1234n, 1234, '1234']) {
      expect(typeof price.$parse({ minor, currency: 'EUR' }).minor).toBe('number');
    }
  });

  test('a minor unit past the safe integers is refused, never rounded into the row', () => {
    // The `bigint` column holds more than a JS number does, so this is the one narrowing in the
    // package that can lose information — and the only honest answer is a coded refusal. Rounding
    // it would write a wrong amount; carrying it as a bigint is what broke `JSON.stringify`.
    const beyond = 9_007_199_254_740_993n;
    expect(() => price.$parse({ minor: beyond, currency: 'EUR' })).toThrow(PAST_SAFE);
    expect(() => price.$parse({ minor: String(beyond), currency: 'EUR' })).toThrow(PAST_SAFE);
    expect(() => price.$parse({ minor: -beyond, currency: 'EUR' })).toThrow(PAST_SAFE);
    // 2^53 itself is the first one refused, so the bound that is named is the one before it.
    for (const first of [2n ** 53n, 2 ** 53, -(2 ** 53)]) {
      expect(() => price.$parse({ minor: first, currency: 'EUR' })).toThrow(PAST_SAFE);
    }
    // The largest amount that IS exact still reads back exactly.
    expect(price.$parse({ minor: 9_007_199_254_740_991n, currency: 'EUR' }).minor).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  test('a row value is a `Money`: it survives JSON and its own schema node', () => {
    // The defect this representation closed. A bigint `minor` made `JSON.stringify` throw, so an
    // action returning a row with a money column crashed the response, and `t.money` — the node
    // that becomes the OpenAPI contract — rejected the row this framework's own driver produced.
    const value = price.$parse({ minor: '129900', currency: 'EUR' });
    expect(JSON.parse(JSON.stringify({ price: value }))).toEqual({
      price: { minor: 129_900, currency: 'EUR' },
    });
    expect(t.money.safeParse(value)).toEqual({ value: { minor: 129_900, currency: 'EUR' } });
    const asMoney: MoneyValue = value;
    expect(asMoney.currency).toBe('EUR');
  });

  test('narrowMoney is the write-side half, and it leaves an already-narrow row alone', () => {
    // Both drivers call it — `bindValues` before a statement, `memoryRepo` before it stores — so
    // a row's money never depends on which one produced it. Identity on the common path is the
    // point: a write with nothing to narrow must not allocate a second row to say so.
    const columns = { id: text(), price: money(), other: integer() };
    const narrow = { id: 'a', price: { minor: 1234, currency: 'EUR' }, other: 7 };
    expect(narrowMoney(columns, narrow)).toBe(narrow);

    // Annotated with the WRITE shape rather than left to infer `{ minor: bigint }`. `narrowMoney`
    // is declared `<Row>(columns, row: Row): Row`, so the return type is whatever the caller's
    // input type was — sound for every production call site, which hands it a value already
    // declared as `MoneyInput`, and a lie for one inferred as exactly `bigint`. `MoneyInput` is
    // what a writer is documented to hand a money column, so that is what this says.
    const wide: { id: string; price: MoneyInput; other: number } = {
      id: 'a',
      price: { minor: 1234n, currency: 'EUR' },
      other: 7,
    };
    expect(narrowMoney(columns, wide)).toEqual(narrow);
    // The caller's object is theirs; narrowing copies rather than mutating it.
    expect(wide.price.minor).toBe(1234n);

    // A patch that names no money column, and a nullable money column left null, both pass through.
    const patch = { other: 9 };
    expect(narrowMoney(columns, patch)).toBe(patch);
    const absent = { id: 'a', price: null };
    expect(narrowMoney(columns, absent)).toBe(absent);

    // And the refusals are the read path's, not a second set: one message per mistake.
    expect(() => narrowMoney(columns, { price: { minor: 12.34, currency: 'EUR' } })).toThrow(
      /1234, not 12\.34/,
    );
    expect(() =>
      narrowMoney(columns, { price: { minor: 9_007_199_254_740_993n, currency: 'EUR' } }),
    ).toThrow(PAST_SAFE);
  });

  test('narrowRow is the same rule typed for a write METHOD: what a caller may spell in, the row out', () => {
    // `narrowMoney` is `<Row>(columns, row: Row): Row` — its input and output are one type, which
    // is what `bindValues` needs and a lie for `Repo.insert(values: RowWrite<Row>)`, whose input
    // is the wide shape and whose output is the entity's row. This is that call, typed honestly:
    // no cast at any of the four write-method entries, and none at an app's call site either.
    interface Row {
      readonly id: string;
      readonly price: MoneyValue;
    }
    const columns = { id: text(), price: money() };
    const wide: RowWrite<Row> = { id: 'a', price: { minor: 1234n, currency: 'EUR' } };
    const row: Row = narrowRow<Row>(columns, wide);
    expect(row).toEqual({ id: 'a', price: { minor: 1234, currency: 'EUR' } });
    expect(typeof row.price.minor).toBe('number');
    // The one property a stored row must have and a `bigint` one cannot: it serialises.
    expect(JSON.parse(JSON.stringify(row))).toEqual({
      id: 'a',
      price: { minor: 1234, currency: 'EUR' },
    });

    // Identity on the common path, exactly as `narrowMoney` is: an already-narrow row must not
    // allocate a second one to say nothing changed.
    // `Object.is` and not `toBe`: `toBe`'s expected argument is typed by the RECEIVED value, and
    // the received value here is a `Row` while `already` is the wider `RowWrite<Row>` — which is
    // the asymmetry this function exists for and so is not one to cast away.
    const already: RowWrite<Row> = { id: 'a', price: { minor: 1234, currency: 'EUR' } };
    expect(Object.is(narrowRow<Row>(columns, already), already)).toBe(true);

    // And the refusals are still the read path's, at the write method rather than at the statement.
    expect(() =>
      narrowRow<Row>(columns, {
        id: 'a',
        price: { minor: 9_007_199_254_740_993n, currency: 'EUR' },
      }),
    ).toThrow(PAST_SAFE);
  });

  test('narrowRow lower-cases a uuid Postgres would accept, and refuses a malformed one', () => {
    // The narrowing exists to make the in-memory row the one Postgres holds, and Postgres holds
    // NOTHING for a malformed uuid — it refuses the insert. So both drivers refuse it here, before
    // the store: memory used to keep the caller's spelling of a row production never had.
    interface Row {
      readonly id: string;
      readonly ref: string;
    }
    const columns = { id: uuid(), ref: text() };
    const narrowed = narrowRow<Row>(columns, {
      id: '018F1B3C-1C2A-7C3D-8E4F-5A6B7C8D9E0F',
      ref: 'KEEP-ME',
    });
    // `text()` is never narrowed: lower-casing it would merge two rows Postgres keeps apart.
    expect(narrowed).toEqual({ id: '018f1b3c-1c2a-7c3d-8e4f-5a6b7c8d9e0f', ref: 'KEEP-ME' });

    const malformed: RowWrite<Row> = { id: 'NOT-A-UUID', ref: 'x' };
    expect(() => narrowRow<Row>(columns, malformed)).toThrow(/expected a uuid/);
  });

  test('is minor units plus an ISO-4217 code — never one column, never a float', () => {
    expect(() => price.$parse({ minor: 1n, currency: 'eur' })).toThrow(/iso-4217/);
    expect(() => price.$parse({ minor: 1n, currency: 'EURO' })).toThrow(/iso-4217/);

    const plans = entity('columns_test_plans', {
      columns: { code: text().primaryKey(), monthly: money() },
    });
    const columns = plans.$describe().columns;
    expect(columns.map((column) => column.column)).toEqual([
      'code',
      'monthly_minor',
      'monthly_currency',
      'monthly_scale',
    ]);
    expect(columns[1]?.kind).toBe('bigint');
    expect(columns[2]?.kind).toBe('char');
    // The scale column, and nullable: absent means the currency's own minor unit, which is what
    // every amount written before the column existed carries.
    expect(columns[3]?.kind).toBe('integer');
    expect(columns[3]?.notNull).toBe(false);
  });

  test('emits a database CHECK so psql cannot write a bad currency either', () => {
    const plans = entity('columns_test_catalog', {
      columns: { id: uuid().primaryKey(), price: money() },
    });
    const currency = plans.$describe().columns.find((column) => column.column === 'price_currency');
    expect(currency?.check).toBe("price_currency ~ '^[A-Z]{3}$'");
  });

  test('the CHECK and the column parse answer the SAME currency bound', () => {
    // The bound has three projections and only one declaration: `isCurrencyCode` (tier 0), this
    // column's parse, and the CHECK a psql session hits. The CHECK is SQL and cannot call the
    // predicate, so what is shared is `CURRENCY_CODE_PATTERN` — and this test is what says the
    // emitted SQL still carries that pattern and still means what the predicate means. A copy
    // pasted back into either place is a failing test, not a review comment.
    const emitted = currencyCheck('price_currency');
    const pattern = /^price_currency ~ '(?<source>.*)'$/.exec(emitted)?.groups?.['source'];
    expect(pattern).toBe(CURRENCY_CODE_PATTERN);
    const check = new RegExp(pattern ?? '(?!)');

    for (const [value, accepted] of CURRENCY_CASES) {
      expect([value, isCurrencyCode(value)]).toEqual([value, accepted]);
      expect([value, check.test(value)]).toEqual([value, accepted]);
      const parse = (): MoneyValue => price.$parse({ minor: 1n, currency: value });
      if (accepted) expect(parse().currency).toBe(value);
      else expect(parse).toThrow(/iso-4217/);
    }
  });
});

describe('time', () => {
  test('a timestamp is always timestamptz — UTC storage is not optional', () => {
    expect(timestamp().$meta.kind).toBe('timestamptz');
    expect(timestamp().defaultNow().$meta.default).toEqual({ kind: 'generated', by: 'now' });
    expect(timestamp().defaultNow().onUpdateNow().$meta.onUpdate).toEqual({
      kind: 'generated',
      by: 'now',
    });
  });

  test('tz() takes IANA zones and refuses an abbreviation at declaration time', () => {
    const zone = tz(['Europe/Berlin', 'UTC']);
    expect(zone.$parse('Europe/Berlin')).toBe('Europe/Berlin');
    expect(() => zone.$parse('America/New_York')).toThrow(/iana-tz/);
    expect(() => tz(['CET+2'])).toThrow(/iana-tz/);
    expect(() => tz(['Mars/Olympus'])).toThrow(/iana-tz/);
  });

  /**
   * The declaration guard is `@ultimat3/time`'s `isValidTimeZone`, imported rather than probed —
   * `time` is tier 1 and `entity` is tier 2, so the real rule is a downward import and there is no
   * reason for a local copy. Under the bare `Intl` probe this replaced, ICU 78 (Bun 1.4) resolved
   * every name below, so `tz(['CET'])` declared a column whose stored value every `format` call
   * above it answers `X_TIMEZONE_INVALID` on.
   */
  test.each(['CET', 'EST', 'GMT', 'Zulu', 'EST5EDT', 'Japan', 'GB', 'Eire', 'Universal'])(
    'tz() refuses the abbreviation or legacy link %s at declaration time',
    (zone) => {
      expect(() => tz([zone])).toThrow(/iana-tz/);
      // Every casing, because `Intl` accepts every casing of every name it accepts at all.
      expect(() => tz([zone.toLowerCase()])).toThrow(/iana-tz/);
    },
  );

  // A fixed offset carries no DST rule, so a column holding one is wrong twice a year — and
  // ES2024 `Intl` resolved these long before ICU 78, so this class predates the runtime bump.
  test.each(['+01:00', '-05:00', '+0100', '-08'])(
    'tz() refuses the bare offset %s at declaration time',
    (zone) => {
      expect(() => tz([zone])).toThrow(/iana-tz/);
    },
  );

  test.each(['Europe/Berlin', 'UTC', 'utc', 'US/Eastern', 'Asia/Calcutta', 'Etc/GMT+2'])(
    'tz() still accepts %s',
    (zone) => {
      expect(tz([zone]).$parse(zone)).toBe(zone);
    },
  );

  /**
   * The other direction, and the reason it is not just a longer hardcoded list: the rule must be
   * exactly as wide as the runtime's own canonical set, and nothing above would notice a rule that
   * narrowed — a `/^[A-Za-z_]+\/[A-Za-z_]+$/` shaped guard refuses
   * `America/Argentina/Buenos_Aires` and `Etc/GMT+2` while passing every case above it.
   */
  test('tz() accepts every zone the runtime itself lists', () => {
    const listed = Intl.supportedValuesOf('timeZone');
    expect(listed.length).toBeGreaterThan(100);
    expect(() => tz(listed)).not.toThrow();
    expect(listed).toContain('America/Argentina/Buenos_Aires');
  });
});

describe('url() stores only what its CHECK accepts', () => {
  // `new URL` strips leading whitespace and embedded tabs before it judges, and the column stores
  // the CALLER's bytes — so these passed here and met `~ '^https?://'` as a raw 23514.
  test.each([
    ['leading spaces', '  https://a.b'],
    ['a tab inside the scheme', 'ht\ttps://a.b'],
    ['a leading newline', '\nhttps://a.b'],
    ['one slash', 'https:/a.b'],
    ['backslashes', 'https:\\\\a.b'],
  ])('%s is refused', (_label, value) => {
    expect(() => url().$parse(value)).toThrow(/absolute http/);
  });

  test('a well-formed URL is still stored byte for byte past its scheme', () => {
    expect(url().$parse('HTTP://A.b/Path?q=1 ')).toBe('http://A.b/Path?q=1 ');
  });
});

describe('the chain', () => {
  test('.nullable() widens the parser as well as the column', () => {
    const cover = url().nullable();
    expect(cover.$meta.notNull).toBe(false);
    expect(cover.$parse(null)).toBeNull();
    expect(cover.$parse('https://x.example/a.png')).toBe('https://x.example/a.png');
    expect(() => url().$parse('not-a-url')).toThrow(/absolute http/);
  });

  test('.primaryKey() on a uuid generates a v7 id, so an insert may omit it', () => {
    const id = uuid().primaryKey();
    expect(id.$meta.primaryKey).toBe(true);
    expect(id.$optional).toBe(true);
    expect(id.$meta.default).toEqual({ kind: 'generated', by: 'uuid-v7' });
    // A key that cannot be generated stays required.
    expect(text().primaryKey().$optional).toBe(false);
  });

  test('a branded uuid is the same column at runtime — the brand is types only', () => {
    // `uuid<PostId>()` must not become a second kind of column: same meta, same validation, same
    // generated key. The brand's own claim is compile-time and lives in `type-pins.ts`.
    const plain = uuid().primaryKey();
    const branded = uuid<`${string}-post`>().primaryKey();
    expect(branded.$meta).toEqual(plain.$meta);
    expect(branded.$optional).toBe(plain.$optional);
    expect(() => branded.$parse('not-a-uuid')).toThrow(/expected a uuid/);
    // Read back as a plain `string`, which is a widening the compiler checks and not a cast: the
    // brand's claim is compile-time and lives in `type-pins.ts` (see above), so comparing the
    // branded result against a bare literal here would only be asserting that
    // `018f1b3c-…` ends in `-post`, which no uuid does.
    const parsed: string = branded.$parse('018f1b3c-1c2a-7c3d-8e4f-5a6b7c8d9e0f');
    expect(parsed).toBe('018f1b3c-1c2a-7c3d-8e4f-5a6b7c8d9e0f');
  });

  test('.default() marks the column optional and keeps its type', () => {
    const status = enumerated(['draft', 'published']).default('draft');
    expect(status.$optional).toBe(true);
    expect(status.$meta.default).toEqual({ kind: 'value', value: 'draft' });
    expect(() => status.$parse('archived')).toThrow(/expected one of/);
    expect(boolean().default(true).$meta.default).toEqual({ kind: 'value', value: true });
  });

  test('.references() and .tenant() index the column, as (tenant, pk), and record the target', () => {
    const orgs = entity('columns_test_orgs', { columns: { id: uuid().primaryKey() } });
    const posts = entity('columns_test_posts', {
      columns: {
        id: uuid().primaryKey(),
        orgId: uuid()
          .references(() => orgs.id, { onDelete: 'cascade' })
          .tenant(),
        views: integer().default(0),
        lang: locale(['en', 'es']).default('en'),
      },
    });
    const described = posts.$describe();
    const org = described.columns.find((column) => column.property === 'orgId');
    // Physical names are derived from the property key; a name is written once, or never.
    expect(org?.column).toBe('org_id');
    expect(org?.references).toBe('columns_test_orgs.id');
    expect(described.orgScoped).toBe(true);
    // The `(org_id, id)` index serves the foreign key through its prefix: one index, not two.
    expect(described.indexes.map((index) => index.name)).toEqual([
      'columns_test_posts_org_id_id_idx',
    ]);
  });

  test('.references({ onDelete }) records the rule on the column and on the reference', () => {
    // `@ultimat3/db` is tier 1 and cannot import this package, so the rule reaches a migration on
    // the description or not at all — and `references` renders as the flat string `"orgs.id"`,
    // which has no room for it. It type-checked and reached no SQL for three majors.
    const orgs = entity('columns_test_rule_orgs', { columns: { id: uuid().primaryKey() } });
    const posts = entity('columns_test_rule_posts', {
      columns: {
        id: uuid().primaryKey(),
        orgId: uuid().references(() => orgs.id, { onDelete: 'cascade' }),
        editorId: uuid()
          .references(() => orgs.id)
          .nullable(),
      },
    });
    const described = posts.$describe();
    expect(described.columns.find((column) => column.property === 'orgId')?.onDelete).toBe(
      'cascade',
    );
    // Declared without one is `null`, never `undefined`: the generator writes what it is handed.
    expect(described.columns.find((column) => column.property === 'editorId')?.onDelete).toBe(null);
    expect(posts.$references().map((reference) => reference.onDelete)).toEqual(['cascade', null]);
  });

  test('text({ max }) reaches the database as a CHECK', () => {
    const notes = entity('columns_test_notes', {
      columns: { id: uuid().primaryKey(), title: text({ max: 80 }).unique() },
    });
    const title = notes.$describe().columns.find((column) => column.property === 'title');
    expect(title?.check).toBe('char_length(title) <= 80');
    expect(notes.$describe().indexes.map((index) => index.name)).toContain(
      'columns_test_notes_title_key',
    );
  });
});
