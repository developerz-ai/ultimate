// What `formatRelative` may say, unit by unit. The number is whole units passed on the calendar of
// the zone; a word ("next month") is said only where the calendar makes it true. Held against an
// oracle that walks the calendar, over month ends, leap years and clock changes in three zones.

import { describe, expect, test } from 'bun:test';
import { formatRelative } from './format';
import { fromIso, type Instant } from './instant';
import { addPlainMonths } from './months';
import {
  comparePlainDates,
  type PlainDate,
  plainDate,
  plainDateIn,
  plainDaysBetween,
} from './plain-date';
import { fromZoned } from './zoned';

const at = (day: string, zone = 'UTC', hour = 9): Instant => {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number);
  return fromZoned({ year, month, day: date, hour, minute: 0, second: 0 }, zone);
};
const said = (now: string, day: string, zone = 'UTC', locale = 'en'): string =>
  formatRelative(at(day, zone), { locale, zone, now: at(now, zone) });

describe('formatRelative · months', () => {
  test.each([
    // The defect: 30-day blocks called a day of this month, and one two months on, "next month".
    ['2026-01-01', '2026-01-31', 'in 4 weeks'],
    ['2026-01-01', '2026-03-01', 'in 2 months'],
    ['2026-01-01', '2026-02-01', 'next month'],
    ['2026-01-01', '2026-02-28', 'next month'],
    ['2026-01-20', '2026-02-10', 'in 3 weeks'],
    // A whole month on, and past the next one: true as a number, false as a word.
    ['2026-01-15', '2026-03-10', 'in 1 month'],
    ['2026-01-31', '2026-03-01', 'in 1 month'],
    // The end of a shorter month is a month on.
    ['2026-01-31', '2026-02-28', 'next month'],
    ['2024-01-31', '2024-02-28', 'in 4 weeks'],
    ['2024-01-31', '2024-02-29', 'next month'],
    ['2026-03-31', '2026-02-28', 'last month'],
    ['2026-03-31', '2026-03-01', '4 weeks ago'],
    ['2026-03-01', '2026-01-31', '1 month ago'],
    ['2026-12-15', '2027-01-15', 'next month'],
  ])('from %s, %s is "%s"', (now, day, text) => {
    expect(said(now, day)).toBe(text);
  });
});

describe('formatRelative · years', () => {
  test.each([
    ['2026-01-05', '2024-01-20', '1 year ago'],
    ['2026-01-05', '2024-01-05', '2 years ago'],
    ['2026-01-05', '2025-01-05', 'last year'],
    ['2026-06-10', '2027-12-01', 'next year'],
    ['2026-06-10', '2028-01-01', 'in 1 year'],
    ['2026-07-01', '2027-06-26', 'in 11 months'],
    ['2026-01-01', '2025-12-31', 'yesterday'],
    // A leap day's year is up on the last of February.
    ['2024-02-29', '2025-02-27', 'in 11 months'],
    ['2024-02-29', '2025-02-28', 'next year'],
    ['2023-03-01', '2024-02-29', 'in 11 months'],
    ['2023-03-01', '2024-03-01', 'next year'],
  ])('from %s, %s is "%s"', (now, day, text) => {
    expect(said(now, day)).toBe(text);
  });
});

describe('formatRelative · weeks', () => {
  test.each([
    // 2026-03-01 is a Sunday: the 9th is next week only where the week starts on a Sunday.
    ['2026-03-01', '2026-03-08', 'next week'],
    ['2026-03-01', '2026-03-09', 'in 1 week'],
    ['2026-03-04', '2026-03-12', 'next week'],
    ['2026-03-04', '2026-03-17', 'in 1 week'],
    ['2026-03-12', '2026-03-04', 'last week'],
    ['2026-03-17', '2026-03-04', '1 week ago'],
    ['2026-03-04', '2026-03-18', 'in 2 weeks'],
    ['2026-03-04', '2026-03-10', 'in 6 days'],
  ])('from %s, %s is "%s"', (now, day, text) => {
    expect(said(now, day)).toBe(text);
  });
});

test('the word is the locale’s where it is true, and its number where it is not', () => {
  expect(said('2026-01-01', '2026-02-01', 'UTC', 'de')).toBe('nächsten Monat');
  expect(said('2026-01-15', '2026-03-10', 'UTC', 'de')).toBe('in 1 Monat');
  expect(said('2026-01-05', '2024-01-20', 'UTC', 'es')).toBe('hace 1 año');
  const always = { locale: 'en', zone: 'UTC', now: at('2026-01-01'), numeric: 'always' } as const;
  expect(formatRelative(at('2026-02-01'), always)).toBe('in 1 month');
});

test('less than a second either way is now, and so is a date that is none', () => {
  const now = at('2026-01-01');
  const context = { locale: 'en', zone: 'UTC', now };
  const shifted = (ms: number): Instant => new Date(now.getTime() + ms) as Instant;
  for (const ms of [0, 999, -999, Number.NaN]) {
    expect(formatRelative(shifted(ms), context)).toBe('now');
    expect(formatRelative(shifted(ms), { ...context, numeric: 'always' })).toBe('in 0 seconds');
  }
});

/** Whole months from `early` to `late`, by walking them. */
const monthsWalked = (early: PlainDate, late: PlainDate): number => {
  let months = 0;
  while (comparePlainDates(addPlainMonths(early, months + 1), late) <= 0) months += 1;
  return months;
};
const monthOf = (date: PlainDate): number =>
  Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
/** Weeks since a fixed Saturday, Sunday or Monday. */
const weekOf = (date: PlainDate, start: string): number =>
  Math.floor(plainDaysBetween(plainDate(start), date) / 7);

describe('formatRelative · against the calendar, across clock changes', () => {
  // Berlin and New York change on different days; Lord Howe by half an hour, in the other season.
  test.each(['Europe/Berlin', 'America/New_York', 'Australia/Lord_Howe'])('%s', (zone) => {
    // Fixed steps, so a failure names the same pair every run.
    const starts = [
      '2023-12-31',
      '2024-01-31',
      '2024-02-29',
      '2026-03-28',
      '2026-10-03',
      '2026-10-31',
    ];
    for (const start of starts) {
      for (const hour of [0, 23]) {
        const now = at(start, zone, hour);
        for (let step = 1; step <= 260; step += 2) {
          // 0 to about 800 days, denser near now, at a different hour every time.
          const hours = Math.round(step * step * 0.284) + step;
          const later = fromIso(new Date(now.getTime() + hours * 3_600_000).toISOString());
          const text = formatRelative(later, { locale: 'en', zone, now });
          const back = formatRelative(now, { locale: 'en', zone, now: later });
          const from = plainDateIn(now, zone);
          const to = plainDateIn(later, zone);
          const where = `${from} → ${to} (${zone}, ${String(hours)} h): ${text} / ${back}`;

          const days = plainDaysBetween(from, to);
          const months = monthsWalked(from, to);
          const years = Math.floor(months / 12);
          const [count, unit, onCalendar] =
            hours < 24 || days === 0
              ? [hours, 'hour', Number.NaN]
              : days < 7
                ? [days, 'day', days]
                : months === 0
                  ? [Math.floor(days / 7), 'week', Number.NaN]
                  : years === 0
                    ? [months, 'month', monthOf(to) - monthOf(from)]
                    : [years, 'year', Number(to.slice(0, 4)) - Number(from.slice(0, 4))];
          const nextWeek = ['2000-01-01', '2000-01-02', '2000-01-03'].every(
            (first) => weekOf(to, first) - weekOf(from, first) === 1,
          );
          const word = count === 1 && (unit === 'week' ? nextWeek : onCalendar === 1);
          const plural = count === 1 ? unit : `${unit}s`;
          const expected = !word
            ? [`in ${String(count)} ${plural}`, `${String(count)} ${plural} ago`]
            : unit === 'day'
              ? ['tomorrow', 'yesterday']
              : [`next ${unit}`, `last ${unit}`];
          expect([where, text, back]).toEqual([where, ...expected]);
        }
      }
    }
  });
});
