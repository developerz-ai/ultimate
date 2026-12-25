/**
 * Cron occurrence math: walking the local wall clock forward to the next matching instant,
 * converted once with `fromZoned` so DST gaps and overlaps resolve correctly.
 */

import { finiteCount } from '@ultimat3/core/page';
import { type CronExpression, matchesDay, parseCronOnce } from './cron-parse';
import { cronInvalid } from './errors';
import { fromEpochMs, type Instant } from './instant';
import { fromZoned, toZoned } from './zoned';
import { assertTimeZone, offsetAt, offsetSecondsAt, type TimeZone, utcEpoch } from './zones';

/** True when `at` matches the expression in `zone`, to the second. */
export function matchesCron(
  expression: string | CronExpression,
  at: Instant,
  zone: TimeZone,
): boolean {
  const cron = parseCronOnce(expression);
  const zoned = toZoned(at, zone);
  return (
    cron.seconds.includes(zoned.second) &&
    cron.minutes.includes(zoned.minute) &&
    cron.hours.includes(zoned.hour) &&
    cron.months.includes(zoned.month) &&
    matchesDay(cron, zoned.day, zoned.weekday)
  );
}

/**
 * Iteration guard, counted in field advancements — not in minutes, and not in years. Each step
 * moves whichever field rejected first, so one step is worth a second or a whole month depending
 * on the expression; the budget only has to outlast every schedule that can actually match.
 */
const MAX_STEPS = 200_000;

/**
 * The next instant strictly after `after` that matches, computed on the zone's wall clock
 * and converted with `fromZoned({ gap: 'next', overlap: 'first' })`:
 *  - spring forward: a wall time the clock jumps over runs once, moved forward by the jump (a
 *    02:30 daily job at 03:30), instead of being silently skipped — `acrossGap`;
 *  - fall back, a FIXED time (`30 2 * * *`): the repeated local time runs once, on its first
 *    occurrence — asked from anywhere, including from inside the repeated hour;
 *  - fall back, an INTERVAL (every five minutes, `0 * * * *` — `CronExpression.wildcardTime`):
 *    the repeated hour is real elapsed time and the schedule runs through both passes of it.
 *
 * The last two are Vixie cron's rule, and they are one rule about what the author named: a fixed
 * time names a moment of the day, an interval names a rhythm. The wall clock alone could not say
 * it — walking it forward from 02:55 reaches 03:00 and never sees 02:00 come round again, so
 * every interval schedule went dark for one hour a year.
 */
export function nextCronOccurrence(
  expression: string | CronExpression,
  zone: TimeZone,
  after: Instant,
): Instant {
  const cron = parseCronOnce(expression);
  assertTimeZone(zone);
  const source = typeof expression === 'string' ? expression : cron.source;

  const start = wallAt(after, zone);
  start.second += 1;
  const forward = walk(cron, source, start, (wall) => {
    const at = fromZoned(wall, zone, { gap: 'next', overlap: 'first' });
    if (at.getTime() > after.getTime()) return at;
    // `after` is INSIDE the second pass of a repeated hour, so the first pass of this wall time is
    // behind it. An interval schedule's next run is the second pass; a fixed time already ran.
    if (!cron.wildcardTime) return undefined;
    const later = fromZoned(wall, zone, { gap: 'next', overlap: 'second' });
    return later.getTime() > after.getTime() ? later : undefined;
  });
  const first = acrossGap(cron, zone, source, after, forward);
  if (!cron.wildcardTime) return first;

  // The second pass of an overlap that begins AFTER `after`. Its wall times are behind the cursor
  // the first walk started from, so that walk cannot have met them; they are met here, by walking
  // again from the wall clock the transition lands on. Only a transition inside the overlap's own
  // reach matters — past it, every repeated wall time has a first-pass instant that is itself
  // after `after`, and the first walk already answered with something at or before it.
  const horizon = Math.min(first.getTime(), after.getTime() + CHANGE_REACH_MS);
  const offsetBefore = offsetAt(zone, after);
  if (offsetAt(zone, fromEpochMs(horizon)) >= offsetBefore) return first;
  const landed = wallAt(fromEpochMs(changeAt(zone, after.getTime(), horizon)), zone);
  const repeated = walk(cron, source, landed, (wall) => {
    const at = fromZoned(wall, zone, { gap: 'next', overlap: 'second' });
    return at.getTime() > after.getTime() ? at : undefined;
  });
  return repeated.getTime() < first.getTime() ? repeated : first;
}

/**
 * `forward`, corrected for a spring-forward the wall-clock walk cannot see. The clock jumps from T
 * over `lengthMs` of wall times, and each one jumped over runs moved forward by that much, INSIDE
 * the stretch that follows T — where real wall times run too, so wall order is not instant order:
 *  - `after` already past T: a moved slot still ahead of it has a wall time behind the cursor.
 *    Without it a scheduler asking at 03:10 was told a 02:30 job (03:30 that day) runs tomorrow.
 *  - `forward` IS a moved slot: a real wall time may come sooner. Lord Howe's jump is 30 minutes,
 *    so `15,30 2 * * *` answered 02:45 (the moved 02:15) and never ran the 02:30 that exists.
 */
function acrossGap(
  cron: CronExpression,
  zone: TimeZone,
  source: string,
  after: Instant,
  forward: Instant,
): Instant {
  const behind = springForwardBefore(zone, after);
  if (behind !== undefined) {
    // On the clock as it ran before T, a moved slot reads the wall time its author wrote.
    const cursor = cursorOf(new Date(after.getTime() + behind.offsetMs));
    cursor.second += 1;
    const moved = walk(cron, source, cursor, (wall) =>
      fromEpochMs(
        utcEpoch(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second) -
          behind.offsetMs,
      ),
    );
    const inside = moved.getTime() < behind.at + behind.lengthMs;
    return inside && moved.getTime() < forward.getTime() ? moved : forward;
  }
  const ahead = springForwardBefore(zone, forward);
  if (ahead === undefined) return forward;
  const real = walk(cron, source, wallAt(fromEpochMs(ahead.at), zone), (wall) =>
    fromZoned(wall, zone, { gap: 'next', overlap: 'first' }),
  );
  return real.getTime() < forward.getTime() ? real : forward;
}

interface SpringForward {
  /** The first instant on the new offset, epoch ms. */
  readonly at: number;
  /** How far the clock jumped. */
  readonly lengthMs: number;
  /** The offset in force before it, east of UTC. */
  readonly offsetMs: number;
}

/** The spring-forward whose moved wall times `at` is among — less than its own length behind it. */
function springForwardBefore(zone: TimeZone, at: Instant): SpringForward | undefined {
  const now = at.getTime();
  const from = now - CHANGE_REACH_MS;
  const offsetMs = offsetSecondsAt(zone, fromEpochMs(from)) * 1000;
  const lengthMs = offsetSecondsAt(zone, at) * 1000 - offsetMs;
  if (lengthMs <= 0) return undefined;
  const change = changeAt(zone, from, now);
  return now < change + lengthMs ? { at: change, lengthMs, offsetMs } : undefined;
}

/**
 * How far from an instant a change of offset can be and still repeat, or move, a wall time near it.
 * A day and a bit: no zone's clock has ever been set by more than a day.
 */
const CHANGE_REACH_MS = 26 * 3_600_000;

/** The first epoch ms in `(from, to]` whose offset is not `from`'s — found by bisection. */
function changeAt(zone: TimeZone, from: number, to: number): number {
  const before = offsetSecondsAt(zone, fromEpochMs(from));
  let lo = from;
  let hi = to;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (offsetSecondsAt(zone, fromEpochMs(mid)) === before) lo = mid;
    else hi = mid;
  }
  return hi;
}

/**
 * Walk the wall clock forward from `cursor` (inclusive) to the first matching wall time `resolve`
 * takes: the caller's reading of a wall time as an instant, or `undefined` to walk on.
 */
function walk(
  cron: CronExpression,
  source: string,
  cursor: Cursor,
  resolve: (wall: Cursor) => Instant | undefined,
): Instant {
  carry(cursor);

  for (let step = 0; step < MAX_STEPS; step += 1) {
    if (!cron.months.includes(cursor.month)) {
      cursor.month += 1;
      cursor.day = 1;
      resetTime(cursor);
      carry(cursor);
      continue;
    }
    if (cursor.day > daysInMonth(cursor.year, cursor.month)) {
      cursor.month += 1;
      cursor.day = 1;
      resetTime(cursor);
      carry(cursor);
      continue;
    }
    if (!matchesDay(cron, cursor.day, isoWeekday(cursor))) {
      cursor.day += 1;
      resetTime(cursor);
      carry(cursor);
      continue;
    }
    if (!cron.hours.includes(cursor.hour)) {
      cursor.hour += 1;
      cursor.minute = 0;
      cursor.second = 0;
      carry(cursor);
      continue;
    }
    if (!cron.minutes.includes(cursor.minute)) {
      cursor.minute += 1;
      cursor.second = 0;
      carry(cursor);
      continue;
    }
    if (!cron.seconds.includes(cursor.second)) {
      cursor.second += 1;
      carry(cursor);
      continue;
    }

    const at = resolve({ ...cursor });
    if (at !== undefined) return at;
    cursor.second += 1;
    carry(cursor);
  }

  // The backstop, not the primary check. An impossible day/month pair — `0 0 30 2 *`, a 30th of
  // February — is refused by `parseCron` in constant time, because reaching it here cost ~150ms of
  // blocking CPU per call and `firedSince` pays that per tick of the scheduler's leader loop.
  throw cronInvalid(
    source,
    `no occurrence after ${MAX_STEPS} search steps — the date fields can never all match`,
  );
}

/**
 * The next `count` occurrences, each strictly after the previous one.
 *
 * `count` is screened because it bounds the loop: `NaN` answered `[]` — "no occurrences" — `2.5`
 * ran three times, and `Infinity` pushed until the process ran out of memory.
 */
export function nextCronOccurrences(
  expression: string | CronExpression,
  zone: TimeZone,
  after: Instant,
  count: number,
): Instant[] {
  const total = finiteCount('nextCronOccurrences', 'count', count, 0);
  const cron = parseCronOnce(expression);
  const results: Instant[] = [];
  let cursor = after;
  for (let index = 0; index < total; index += 1) {
    cursor = nextCronOccurrence(cron, zone, cursor);
    results.push(cursor);
  }
  return results;
}

/** Exported for the scheduler's leader loop: has this expression fired since `since`? */
export function firedSince(
  expression: string | CronExpression,
  zone: TimeZone,
  since: Instant,
  until: Instant,
): boolean {
  if (until.getTime() <= since.getTime()) return false;
  const next = nextCronOccurrence(expression, zone, since);
  return next.getTime() <= until.getTime();
}

/** Epoch-ms helper used by the jobs package when it only has a number. */
export function nextCronOccurrenceMs(
  expression: string | CronExpression,
  zone: TimeZone,
  afterMs: number,
): number {
  return nextCronOccurrence(expression, zone, fromEpochMs(afterMs)).getTime();
}

interface Cursor {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** A `Date` whose UTC fields ARE the wall clock, as a cursor. */
function cursorOf(wall: Date): Cursor {
  return {
    year: wall.getUTCFullYear(),
    month: wall.getUTCMonth() + 1,
    day: wall.getUTCDate(),
    hour: wall.getUTCHours(),
    minute: wall.getUTCMinutes(),
    second: wall.getUTCSeconds(),
  };
}

/** What the zone's clock reads at `at`. */
function wallAt(at: Instant, zone: TimeZone): Cursor {
  const { year, month, day, hour, minute, second } = toZoned(at, zone);
  return { year, month, day, hour, minute, second };
}

function isoWeekday(cursor: Cursor): number {
  const day = new Date(utcEpoch(cursor.year, cursor.month, cursor.day)).getUTCDay();
  return ((day + 6) % 7) + 1;
}

function daysInMonth(year: number, month: number): number {
  return new Date(utcEpoch(year, month + 1, 0)).getUTCDate();
}

function resetTime(cursor: Cursor): void {
  cursor.hour = 0;
  cursor.minute = 0;
  cursor.second = 0;
}

/** Carry overflow up the fields so the cursor stays a real calendar date. */
function carry(cursor: Cursor): void {
  if (cursor.second > 59) {
    cursor.minute += Math.floor(cursor.second / 60);
    cursor.second %= 60;
  }
  if (cursor.minute > 59) {
    cursor.hour += Math.floor(cursor.minute / 60);
    cursor.minute %= 60;
  }
  if (cursor.hour > 23) {
    cursor.day += Math.floor(cursor.hour / 24);
    cursor.hour %= 24;
  }
  while (cursor.month > 12) {
    cursor.month -= 12;
    cursor.year += 1;
  }
  while (cursor.day > daysInMonth(cursor.year, cursor.month)) {
    cursor.day -= daysInMonth(cursor.year, cursor.month);
    cursor.month += 1;
    if (cursor.month > 12) {
      cursor.month = 1;
      cursor.year += 1;
    }
  }
}
