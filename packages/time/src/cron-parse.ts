/**
 * Cron expression parsing: field grammar (lists, ranges, steps, names, macros) into the
 * normalized `CronExpression` shape the occurrence and description modules consume.
 */

import { cronInvalid } from './errors';

export interface CronExpression {
  /** The normalized source text. */
  source: string;
  seconds: readonly number[];
  minutes: readonly number[];
  hours: readonly number[];
  daysOfMonth: readonly number[];
  months: readonly number[];
  /** ISO weekdays, 1 = Monday … 7 = Sunday (cron's 0 and 7 both mean Sunday). */
  daysOfWeek: readonly number[];
  /**
   * The field does not begin with `*` or `?` — Vixie's star flag, inverted. It decides how the two
   * day fields combine (`matchesDay`), and never whether one narrows: a stepped star is not
   * restricted, and `daysOfMonth` still holds only the days it names.
   */
  dayOfMonthRestricted: boolean;
  dayOfWeekRestricted: boolean;
  // The minute or the hour field is `*` or a stepped `*` — an INTERVAL, not a time of day. Vixie's
  // test, and it decides one thing: whether the repeated hour of a fall-back night is run through
  // (every five minutes) or fired once (02:30 daily). A fact about how the field was spelled,
  // which the value lists cannot carry — `0-59` and `*` hold the same sixty numbers.
  wildcardTime: boolean;
}

// A `Map`, not an object literal: the key is a caller's string, and `MACROS['constructor']` on a
// plain object answers `Object` — a function that reached `.split()` as a bare `TypeError` out of
// the one function whose entire contract is a coded refusal.
const MACROS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    '@yearly': '0 0 1 1 *',
    '@annually': '0 0 1 1 *',
    '@monthly': '0 0 1 * *',
    '@weekly': '0 0 * * 0',
    '@daily': '0 0 * * *',
    '@midnight': '0 0 * * *',
    '@hourly': '0 * * * *',
  }),
);

const MONTH_NAMES = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_LABELS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Parse 5 fields (`m h dom mon dow`) or 6 with a leading seconds field. */
export function parseCron(expression: string): CronExpression {
  const trimmed = expression.trim().toLowerCase();
  const expanded = MACROS.get(trimmed) ?? trimmed;
  const fields = expanded.split(/\s+/).filter((field) => field !== '');

  if (fields.length !== 5 && fields.length !== 6) {
    throw cronInvalid(expression, `expected 5 or 6 fields, got ${fields.length}`);
  }
  const withSeconds = fields.length === 6;
  const [secondField, minuteField, hourField, domField, monthField, dowField] = withSeconds
    ? fields
    : ['0', ...fields];

  const seconds = parseField(expression, secondField ?? '0', 0, 59);
  const minutes = parseField(expression, minuteField ?? '*', 0, 59);
  const hours = parseField(expression, hourField ?? '*', 0, 23);
  const daysOfMonth = parseField(expression, domField ?? '*', 1, 31);
  const months = parseField(expression, monthField ?? '*', 1, 12, [MONTH_NAMES, MONTH_LABELS], 1);
  // Span 7, not `max - min + 1` = 8: the dow field accepts 0-7 because Sunday has two spellings,
  // so the modulus a wrap strides over is a week with a phantom day in it unless it is stated.
  const rawDow = parseField(expression, dowField ?? '*', 0, 7, [DAY_NAMES, DAY_LABELS], 0, 7);

  // 0 and 7 are both Sunday in cron; ISO calls Sunday 7.
  const daysOfWeek = [...new Set(rawDow.map((day) => (day === 0 ? 7 : day)))].sort((a, b) => a - b);

  const parsed: CronExpression = {
    source: expanded,
    seconds,
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    dayOfMonthRestricted: isRestricted(domField ?? '*'),
    dayOfWeekRestricted: isRestricted(dowField ?? '*'),
    wildcardTime: isWildcard(minuteField ?? '*') || isWildcard(hourField ?? '*'),
  };
  assertReachableDate(expression, parsed);
  return parsed;
}

/** Longest each month can be. February is 29 because leap years happen — 29 CAN fire, 30 cannot. */
const LONGEST_MONTH: readonly number[] = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const MONTH_LABELS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

/**
 * A grammatically valid expression whose day and month fields can never both match — `0 0 30 2 *`,
 * a 30th of February. Decidable from the parsed fields in a bounded 12 x 31 scan, and decided
 * HERE, because the alternative was `nextCronOccurrence` exhausting its 200,000-step walk: ~150 ms
 * of blocking CPU, paid by `firedSince` on every tick of the scheduler's leader loop, to reach a
 * refusal that `isValidCron` had already answered `true` for.
 *
 * Only when day-of-month is restricted and day-of-week is NOT. Vixie's OR rule is why: with both
 * restricted, `0 0 30 2 5` means "the 30th of February OR any Friday in February", which fires
 * every Friday in February — refusing it would break a working schedule. A day-of-month that begins
 * with a star always names the 1st, so it needs no check.
 */
function assertReachableDate(expression: string, cron: CronExpression): void {
  if (!cron.dayOfMonthRestricted || cron.dayOfWeekRestricted) return;
  for (const month of cron.months) {
    const longest = LONGEST_MONTH[month - 1] ?? 31;
    for (const day of cron.daysOfMonth) {
      if (day <= longest) return;
    }
  }
  const months = cron.months.map((month) => MONTH_LABELS[month - 1] ?? String(month)).join(', ');
  throw cronInvalid(
    expression,
    `day ${cron.daysOfMonth.join(',')} never occurs in ${months}, so this expression can never fire`,
  );
}

export function isValidCron(expression: string): boolean {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
}

export function parseCronOnce(expression: string | CronExpression): CronExpression {
  return typeof expression === 'string' ? parseCron(expression) : expression;
}

/**
 * Vixie's day rule: with BOTH fields restricted either one matching is a hit (`0 0 1 * mon`, the 1st
 * and every Monday); with a star in either, both must match. A plain `*` matches every day, so it
 * leaves the other field alone, and a stepped one narrows it: every other day, weekdays only.
 */
export function matchesDay(cron: CronExpression, day: number, weekday: number): boolean {
  const domHit = cron.daysOfMonth.includes(day);
  const dowHit = cron.daysOfWeek.includes(weekday);
  return cron.dayOfMonthRestricted && cron.dayOfWeekRestricted
    ? domHit || dowHit
    : domHit && dowHit;
}

function parseField(
  expression: string,
  field: string,
  min: number,
  max: number,
  names: readonly (readonly string[])[] = [],
  nameOffset = 0,
  /**
   * How many distinct values one full turn of this field has — `max - min + 1` for every field
   * whose spelling is one-to-one. Day-of-week is the exception and the reason this is a parameter:
   * it spells Sunday twice (0 and 7), so its 0-7 bounds describe 8 slots over a 7-day week, and a
   * wrapping stride computed from the bounds walked a day that does not exist.
   */
  span = max - min + 1,
): number[] {
  const values = new Set<number>();
  for (const part of field.split(',')) {
    if (part === '') throw cronInvalid(expression, `empty list item in "${field}"`);
    // Destructuring the split read the first two pieces and dropped the rest, so `1/2/3` was
    // `1/2` and `1-5-7` was `1-5`: a typo that validated and scheduled something else.
    const stepParts = part.split('/');
    const [rangePart, stepPart] = stepParts;
    if (rangePart === undefined || stepParts.length > 2) {
      throw cronInvalid(expression, `malformed step in "${part}"`);
    }
    const step = stepPart === undefined ? 1 : parseInteger(stepPart);
    if (step === undefined || step < 1) {
      throw cronInvalid(expression, `step must be a positive integer in "${part}"`);
    }

    let from: number;
    let to: number;
    if (isWildcard(rangePart)) {
      from = min;
      to = max;
    } else if (rangePart.includes('-')) {
      const ends = rangePart.split('-');
      if (ends.length !== 2) {
        throw cronInvalid(expression, `a range has two ends, got ${ends.length} in "${part}"`);
      }
      const [left, right] = ends;
      from = toNumber(expression, left, min, max, names, nameOffset);
      to = toNumber(expression, right, min, max, names, nameOffset);
    } else {
      from = toNumber(expression, rangePart, min, max, names, nameOffset);
      to = stepPart === undefined ? from : max;
    }

    if (from > to) {
      // Wrapping ranges (`fri-mon`, `22-2`) are a real cron idiom, and the stride CONTINUES across
      // the wrap: `23-3/2` is 23, 01, 03 — every second hour starting at 23. Restarting at `min`
      // answered 23, 00, 02, an hour off for every occurrence past midnight.
      const length = to - from + span;
      for (let offset = 0; offset <= length; offset += step) {
        values.add(min + ((from - min + offset) % span));
      }
    } else {
      for (let value = from; value <= to; value += step) values.add(value);
    }
  }
  if (values.size === 0) throw cronInvalid(expression, `field "${field}" matches nothing`);
  return [...values].sort((a, b) => a - b);
}

function toNumber(
  expression: string,
  token: string | undefined,
  min: number,
  max: number,
  names: readonly (readonly string[])[],
  nameOffset: number,
): number {
  if (token === undefined || token === '') throw cronInvalid(expression, 'missing value');
  // A name is its three-letter form or its whole word — `mon` and `monday` — matched EXACTLY.
  // Matching on the first three letters read `marzipan` as March and `monkey` as Monday.
  const named = names.reduce((found, list) => (found === -1 ? list.indexOf(token) : found), -1);
  const value = named === -1 ? parseInteger(token) : named + nameOffset;
  if (value === undefined) {
    throw cronInvalid(expression, `"${token}" is not a number or a name`);
  }
  if (value < min || value > max) {
    throw cronInvalid(expression, `"${token}" is out of range ${min}-${max}`);
  }
  return value;
}

/**
 * Digits only. `Number.parseInt('5x')` is 5, which would let `* * * * 5x` validate — a
 * validator that accepts what the scheduler cannot mean hides the typo until it misfires.
 */
function parseInteger(token: string): number | undefined {
  return /^\d+$/.test(token) ? Number.parseInt(token, 10) : undefined;
}

function isWildcard(field: string): boolean {
  const [head] = field.split('/');
  return head === '*' || head === '?';
}

/** Vixie reads the field's FIRST character: a stepped star, or a list opening with one, is a star. */
function isRestricted(field: string): boolean {
  return !field.startsWith('*') && !field.startsWith('?');
}
