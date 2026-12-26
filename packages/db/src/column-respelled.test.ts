// Which names in an expression are the column that is renamed, and which only look like it: a type, a
// function, a qualifier, an argument, a part of a date.

import { describe, expect, test } from 'bun:test';
import { respelled } from './column-rename';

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
    ] as const;
    for (const [before, after] of cases) expect(respelled(before, 'date', 'day')).toBe(after);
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
});
