// The unit and the number a distance in time is said in, and whether the calendar's own word for it
// ("tomorrow", "next month") is true. `format.ts` writes it out; nothing here knows a language.

import { differenceMs, type Instant } from './instant';
import { daysInMonth } from './plain-date';
import { toZoned, type ZonedDateTime } from './zoned';
import { type TimeZone, utcEpoch } from './zones';

const DAY_MS = 86_400_000;

/** Under a day apart: elapsed time, largest unit first. */
const CLOCK_UNITS = [
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
] as const;

/** ISO weekdays a week starts on somewhere: Monday, Saturday, Sunday. */
const WEEK_STARTS = [1, 6, 7] as const;

export interface Distance {
  readonly unit: 'year' | 'month' | 'week' | 'day' | 'hour' | 'minute' | 'second';
  /** Whole units, signed: negative is the past. */
  readonly count: number;
  /**
   * The count is also how far apart the two are on the calendar, so `Intl`'s word for it is true.
   * `false` where whole units and the calendar disagree: the 10th of March is one whole month after
   * the 15th of January, and is not "next month".
   */
  readonly word: boolean;
}

/**
 * How far `at` is from `now`, in the largest unit a whole one of which has passed.
 *
 * Under 24 hours, elapsed time. From there on the calendar in `zone`: days are local midnights
 * crossed, a week is seven of them, and a month or a year has passed when its day of the month is
 * reached, or the end of a shorter month. Never blocks of 30 and 365 days: those called the 31st of
 * January "next month" on the 1st, and the year before last "last year".
 *
 * Counted from the earlier date to the later one, so the two directions always mirror.
 */
export function distance(now: Instant, at: Instant, zone: TimeZone): Distance {
  const delta = differenceMs(now, at);
  const clock = (): Distance => {
    const found = CLOCK_UNITS.find(([, size]) => Math.abs(delta) >= size);
    // Less than a second, and an Invalid Date, is "now".
    if (found === undefined) return { unit: 'second', count: 0, word: true };
    return { unit: found[0], count: Math.trunc(delta / found[1]), word: true };
  };
  if (!(Math.abs(delta) >= DAY_MS)) return clock();

  const from = toZoned(delta < 0 ? at : now, zone);
  const to = toZoned(delta < 0 ? now : at, zone);
  const days = (localDay(to) - localDay(from)) / DAY_MS;
  // 24 real hours inside one 25-hour local day: no midnight was crossed, so it is hours. "Today"
  // would be the calendar's answer to a question about elapsed time.
  if (days === 0) return clock();
  const said = (unit: Distance['unit'], count: number, word: boolean): Distance => ({
    unit,
    count: delta < 0 ? -count : count,
    word,
  });

  const yearsOn = to.year - from.year;
  const monthsOn = yearsOn * 12 + to.month - from.month;
  const reached = to.day >= Math.min(from.day, daysInMonth(to.year, to.month));
  const months = reached ? monthsOn : monthsOn - 1;
  const years = Math.floor(months / 12);
  if (years > 0) return said('year', years, years === yearsOn);
  if (months > 0) return said('month', months, months === monthsOn);

  const weeks = Math.floor(days / 7);
  if (weeks === 0) return said('day', days, true);
  // Whose week it is nobody said, so "next week" is said only where every one of them agrees.
  const sameEverywhere = WEEK_STARTS.every(
    (start) => Math.floor((((from.weekday - start + 7) % 7) + days) / 7) === weeks,
  );
  return said('week', weeks, sameEverywhere);
}

/** The local date as the UTC midnight of that date: two of them differ by whole days, always. */
const localDay = ({ year, month, day }: ZonedDateTime): number => utcEpoch(year, month, day);
