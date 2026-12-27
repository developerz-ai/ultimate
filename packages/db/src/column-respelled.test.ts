// Which names in an expression are the column that is renamed, and which only look like it: a type, a
// function, a qualifier, an argument, a part of a date.

import { describe, expect, test } from 'bun:test';
import { respelled } from './column-names';
import type { EntityDescriptionLike } from './entity-shape';
import { generateMigration, snapshotOf } from './generate';
import { pgliteClient } from './pglite';
import { tableOf, textColumn } from './rolling-fixture';
import { raw } from './sql';
import { RESERVED_WORDS } from './sql-scan';

describe('unit · an expression over a renamed column', () => {
  test('an expression follows the column, and not a literal, a type or a function of its name', () => {
    const cases = [
      ['"date" is not null', '"day" is not null'],
      ['Date > now()', 'day > now()'],
      ['kind <> \'date\' and "my date" = date', 'kind <> \'date\' and "my date" = day'],
      ['at::date = date and updated > date(at)', 'at::date = day and updated > date(at)'],
      ["note <> 'it''s a date", "note <> 'it''s a date"],
      ['date = "date"(date) and at < date (now())', 'day = "date"(day) and at < date (now())'],
      [
        'at::"date" = "date" and cast(at as date) = "x"."date"',
        'at::"date" = "day" and cast(at as date) = "x"."day"',
      ],
      ['note collate "date" < "date"."date"', 'note collate "date" < "date"."day"'],
      ['date = date /* of */ (at) -- date', 'day = date /* of */ (at) -- date'],
      ['at:: /* a type */ date = date -- (\n', 'at:: /* a type */ date = day -- (\n'],
      ['at::app.date = app.date', 'at::app.date = app.day'],
      [
        'at:: "app" . "date" < cast(at as app.date) + date',
        'at:: "app" . "date" < cast(at as app.date) + day',
      ],
      [
        'at::main.app.date = at::"a ""b""."."date" and "as".date > date',
        'at::main.app.date = at::"a ""b""."."date" and "as".day > day',
      ],
      [
        'at::app /* its */ . /* type */ date > app . date',
        'at::app /* its */ . /* type */ date > app . day',
      ],
      // A name before a literal is its type, or says how to read it.
      ["at > date '2026-01-01' and date = $$x$$", "at > date '2026-01-01' and day = $$x$$"],
      ['at > "date" /* type */ $$2026-01-01$$', 'at > "date" /* type */ $$2026-01-01$$'],
    ] as const;
    for (const [before, after] of cases) expect(respelled(before, 'date', 'day')).toBe(after);
    expect(respelled("note <> E'a\\n' and e > 1", 'e', 'edge')).toBe(
      "note <> E'a\\n' and edge > 1",
    );
  });

  test('a name in Unicode escapes is the column it spells', () => {
    const cases = [
      ['U&"t\\0069tle" <> \'\'', '"headline" <> \'\''],
      [
        `length(u&"!0074itle" /* so */ uescape '!') > 0 and title > U&"b\\006fdy"`,
        'length("headline") > 0 and headline > U&"b\\006fdy"',
      ],
      // Of another it says what it says without the escapes.
      ['at::U&"t\\0069tle" = U&"t\\0069tle"(at)', 'at::U&"t\\0069tle" = U&"t\\0069tle"(at)'],
    ] as const;
    for (const [before, after] of cases) expect(respelled(before, 'title', 'headline')).toBe(after);
  });

  test('a part of a date is not the column of its name', () => {
    const cases = [
      ['extract(year from at) = year', 'extract(year from at) = month'],
      [
        'EXTRACT /* the */ ( "year" from at) > "year"',
        'EXTRACT /* the */ ( "year" from at) > "month"',
      ],
      [
        "at + interval '1' year > to_date(year, 'YYYY')",
        "at + interval '1' year > to_date(month, 'YYYY')",
      ],
      ["interval '1-2' year to month", "interval '1-2' year to month"],
      ['make_interval(year => year)', 'make_interval(year => month)'],
      ['(year + extract(day from at))', '(month + extract(day from at))'],
    ] as const;
    for (const [before, after] of cases) expect(respelled(before, 'year', 'month')).toBe(after);
  });

  test('a bare word that Postgres keeps for itself is no column, and never becomes one', () => {
    const cases = [
      ['flag is null', 'null', 'true', 'flag is null'],
      [
        '"null" is null or "null" is not NULL',
        'null',
        'true',
        '"true" is null or "true" is not NULL',
      ],
      ['"user" <> user', 'user', 'owner', '"owner" <> user'],
      // Bare it would be the keyword: `true is not null` holds for every row.
      ['flag is not null', 'flag', 'true', '"true" is not null'],
      ['posts.flag > 0', 'flag', 'order', 'posts."order" > 0'],
      ['flag > 0', 'flag', 'value', 'value > 0'],
      // And in lower case it would be another column, or two words.
      ['flag > 0', 'flag', 'isFlag', '"isFlag" > 0'],
      ['flag > 0', 'flag', 'is flag', '"is flag" > 0'],
      // A quote of a name is two in it, whichever way it goes.
      ['flag > 0 and "flag" < 9', 'flag', 'a"b', '"a""b" > 0 and "a""b" < 9'],
      ['"a""b" > 0', 'a"b', 'flag', '"flag" > 0'],
    ] as const;
    for (const [before, from, to, after] of cases) expect(respelled(before, from, to)).toBe(after);
  });

  test('a type of several words is one, and so is `at time zone`', () => {
    const cases = [
      ["double > double precision '1'", 'double', "x > double precision '1'"],
      ['precision < at::double precision', 'precision', 'x < at::double precision'],
      // A comment stands between two words as a space does, one in another too.
      [
        'precision < at::double /* a /* cast */ */ precision',
        'precision',
        'x < at::double /* a /* cast */ */ precision',
      ],
      [
        'zone < cast(at as time -- its type\n (3) /* and */ with time zone)',
        'zone',
        'x < cast(at as time -- its type\n (3) /* and */ with time zone)',
      ],
      ['cast(at as double  precision) = "double"', 'double', 'cast(at as double  precision) = "x"'],
      ["varying = character varying 'a'", 'varying', "x = character varying 'a'"],
      ["bit <> bit varying '1'", 'bit', "x <> bit varying '1'"],
      [
        "time < timestamp(3) with time zone '2026-01-01' and zone = time without time zone '1:00'",
        'time',
        "x < timestamp(3) with time zone '2026-01-01' and zone = time without time zone '1:00'",
      ],
      ["time at time zone 'UTC' > now()", 'time', "x at time zone 'UTC' > now()"],
      ['at at time zone zone > now()', 'at', 'x at time zone zone > now()'],
      ['at at time zone zone > now()', 'zone', 'at at time zone x > now()'],
      // Nor is a field of a value in parentheses the column of its name.
      [
        'title <> (at).title and (make()) . title > 0',
        'title',
        'x <> (at).title and (make()) . title > 0',
      ],
      // Neither is one that only begins like it.
      ['double + precision_at > 0', 'double', 'x + precision_at > 0'],
    ] as const;
    for (const [before, from, after] of cases) expect(respelled(before, from, 'x')).toBe(after);
  });

  test('the words are the ones the server says', async () => {
    const client = pgliteClient();
    try {
      const rows = await client.query<{ word: string }>(
        raw(`select word from pg_get_keywords() where catcode in ('R', 'T') order by word`),
      );
      expect([...RESERVED_WORDS].sort()).toEqual(rows.map((row) => row.word).sort());
    } finally {
      await client.close();
    }
  }, 60_000);
});

test('unit · a CHECK whose keyword changed with the column`s name is replaced, never taken for the same', () => {
  const flagged = (own: string, expression: string): EntityDescriptionLike =>
    tableOf('posts', [textColumn('flag'), textColumn(own)], {
      invariants: [
        { name: 'flagged', kind: 'check', message: 'flagged', sql: expression, where: null },
      ],
    });
  const { up } = generateMigration({
    current: snapshotOf([flagged('null', 'flag is null')]),
    entities: [flagged('true', 'flag is true')],
    name: 'rename null to true',
    rollingUnsafe: true,
  });
  expect(up).toContain('rename column "null" to "true";');
  expect(up).toContain('drop constraint "posts_flagged_check";');
  expect(up).toContain('check (flag is true)');
});
