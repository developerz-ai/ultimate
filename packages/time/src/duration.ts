/**
 * Durations as milliseconds, parsed from a human string.
 * `step.sleep('3d')` in @ultimat3/jobs and every `retry.backoff` value comes through here.
 */

import { assertLocale, cachedFormatter, finiteOption } from '@ultimat3/core/page';
import { durationInvalid, scheduleInvalid } from './errors';

export const MS = 1;
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;

/** Accepted suffixes. `m` is minutes and `ms` is milliseconds — never months. */
const UNITS: Readonly<Record<string, number>> = {
  ms: MS,
  s: SECOND,
  sec: SECOND,
  m: MINUTE,
  min: MINUTE,
  h: HOUR,
  hr: HOUR,
  d: DAY,
  w: WEEK,
};

/**
 * Longest input `parseDuration` reads, after trimming. Belt and braces over the linear scan:
 * no real duration is this long, and a 50,000-char string from a job option stops here.
 */
export const MAX_DURATION_LENGTH = 64;

/** Tried in this order at each unit position — the order the old regex alternation used. */
const UNIT_NAMES = ['ms', 'sec', 'min', 'hr', 's', 'm', 'h', 'd', 'w'] as const;
const ISO_8601 = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i;

/**
 * `'90s'` → 90000 · `'2h30m'` → 9000000 · `'3d'` → 259200000 · `'PT2H30M'` → 9000000.
 * A bare number is rejected: `sleep(3)` is ambiguous, `sleep('3s')` is not.
 */
export function parseDuration(input: string): number {
  const value = input.trim();
  if (value === '' || value.length > MAX_DURATION_LENGTH) throw durationInvalid(input);

  const negative = value.startsWith('-');
  const body = negative ? value.slice(1) : value;

  if (body === '') throw durationInvalid(input);
  if (/^p/i.test(body)) return safeTotal(parseIso8601Duration(body, input), negative, input);

  let total = 0;
  let at = 0;
  // A hand scan, not a sticky regex: CodeQL (js/polynomial-redos) read the old
  // `(\d+(?:\.\d+)?)\s*(unit)\s*` as quadratic on runs of '0'. Every character is visited once.
  while (at < body.length) {
    const start = at;
    at = digits(body, at);
    if (at === start) throw durationInvalid(input);
    if (body[at] === '.') {
      const fraction = digits(body, at + 1);
      if (fraction === at + 1) throw durationInvalid(input);
      at = fraction;
    }
    const amount = Number.parseFloat(body.slice(start, at));
    at = spaces(body, at);
    const unit = UNIT_NAMES.find((name) => body.slice(at, at + name.length).toLowerCase() === name);
    // A bare number names no unit: `'3'` must not mean 3 of anything.
    if (unit === undefined || !Number.isFinite(amount)) throw durationInvalid(input);
    total += amount * (Object.hasOwn(UNITS, unit) ? (UNITS[unit] ?? 0) : 0);
    at = spaces(body, at + unit.length);
  }
  return safeTotal(Math.round(total), negative, input);
}

/**
 * Each component is finite and their SUM still need not be: `'9'.repeat(305) + 'd'` is
 * `Infinity`, and twenty nines of days is 8.64e27 — past 2^53, where no timer, `Date` or
 * `wakeAt > now` reads what was written. Refused like any other unreadable duration, on the
 * rounded total of both arms.
 */
function safeTotal(ms: number, negative: boolean, input: string): number {
  if (!Number.isSafeInteger(ms)) throw durationInvalid(input);
  return negative ? -ms : ms;
}

/**
 * Parse-or-passthrough for APIs that accept either form.
 *
 * The STRING arm has always been total — `parseDuration` refuses everything it cannot read. The
 * NUMBER arm was the hole: it passed straight through, so `toMs(Number(process.env.TTL_MS))` on an
 * unset variable answered `NaN`, and every `wakeAt > now` built from it reads false forever — a
 * sleep that never ends, a timeout that never fires, no error anywhere. `??` does not guard it,
 * because `NaN` is not nullish. `@ultimat3/notify` screened its own copy of this body and this one
 * did not, so one duration vocabulary gave two answers to one input.
 *
 * `finiteOption`, not `finiteCount`: a duration here is legitimately NEGATIVE — `parseDuration`
 * accepts a leading `-` and `toSeconds(-3000)` is a tested `-3` — and legitimately fractional.
 * A caller that needs whole non-negative milliseconds narrows on top of this, which is what
 * `@ultimat3/notify`'s `toDurationMs` does; narrowing here would break both.
 *
 * `subject` and `option` name the knob the APP AUTHOR wrote, for the refusal only. They default to
 * this function's own name, which is the right answer for the caller who typed `toMs(…)` and the
 * wrong one for every caller reached THROUGH it: `clock.advance('3s')` in `@ultimat3/testing`
 * passes its argument straight down, and `pass a finite duration to toMs` sends that author
 * looking for a knob their code does not contain. Same two names, same order, as
 * `@ultimat3/jobs`' `finiteDurationMs` — one shape, not two.
 *
 * OPTIONAL rather than required, unlike that one, because this function is published API: a
 * required parameter is `TS2554` at every existing call site in every app, which is a major for a
 * better sentence. The default reproduces today's message byte for byte, so supplying them is the
 * only observable change.
 */
export function toMs(duration: string | number, subject = 'toMs', option = 'duration'): number {
  return typeof duration === 'number'
    ? finiteOption(subject, option, duration)
    : parseDuration(duration);
}

/**
 * `Math.round` breaks ties toward `+Infinity`, which is asymmetric across zero: `'1500ms'` was 2
 * and `'-1500ms'` was -1, so a signed duration and its mirror did not answer mirrored seconds.
 * The sign is carried out and the MAGNITUDE rounded — `packages/money/src/rounding.ts` is the
 * framework's one statement of this, and `signed()` there is why zero never comes back as `-0`.
 *
 * The screen is `toMs`'s, threaded — but the default subject is `toSeconds`, because that is the
 * name a direct caller wrote. Naming the delegate would point them at a function they never typed,
 * which is the whole defect this pair of parameters exists to fix.
 */
export function toSeconds(
  duration: string | number,
  subject = 'toSeconds',
  option = 'duration',
): number {
  const ms = toMs(duration, subject, option);
  const seconds = Math.round(Math.abs(ms) / SECOND);
  if (seconds === 0) return 0;
  return ms < 0 ? -seconds : seconds;
}

export interface FormatDurationOptions {
  /** Largest unit count to show: `2h 30m` with 2, `2h` with 1. */
  maxUnits?: number;
  style?: 'long' | 'short' | 'narrow';
}

const FORMAT_UNITS: readonly [string, number][] = [
  ['day', DAY],
  ['hour', HOUR],
  ['minute', MINUTE],
  ['second', SECOND],
  ['millisecond', MS],
];

/**
 * Each formatter through core's bounded cache, keyed on the screened tag: `format.ts`'s rule. Built
 * per call, one duration cost 220 µs, and a 500-row "took" column held the event loop for 110 ms.
 */
const unitFormatters = new Map<string, Intl.NumberFormat>();
const unitFormatter = (tag: string, unit: string, style: 'long' | 'short' | 'narrow') =>
  cachedFormatter(
    unitFormatters,
    `${tag}|${unit}|${style}`,
    () => new Intl.NumberFormat(tag, { style: 'unit', unit, unitDisplay: style }),
  );

const listFormatters = new Map<string, Intl.ListFormat>();
const listFormatter = (tag: string) =>
  cachedFormatter(
    listFormatters,
    tag,
    () => new Intl.ListFormat(tag, { style: 'narrow', type: 'unit' }),
  );

/**
 * `formatDuration(9_000_000, 'de-DE')` → `2 Std., 30 Min.`
 * Built from `Intl.NumberFormat` unit style + `Intl.ListFormat`, so unit names and the
 * list separator are both localized. `Intl.DurationFormat` is not yet everywhere.
 */
export function formatDuration(
  ms: number,
  locale: string,
  options: FormatDurationOptions = {},
): string {
  const style = options.style ?? 'short';
  const maxUnits = options.maxUnits ?? 2;
  // Refused, not clamped, for the reason `scheduleInvalid`'s own fix line gives: `maxUnits: 0`
  // made `pieces.length >= maxUnits` true before the first unit was measured, so EVERY duration
  // fell through to the zero fallback and 9,000,000 ms rendered as "0 sec". A caller that asked
  // for no units wanted something this function cannot express, and a silently wrong number on a
  // screen is worse than a failed render.
  if (!Number.isInteger(maxUnits) || maxUnits < 1) {
    throw scheduleInvalid('maxUnits', maxUnits, 'at least 1');
  }
  // Screened once, here, rather than at each of the three `Intl` constructions below — and before
  // any of them, so a malformed tag is one refusal and never a partially built string.
  const tag = assertLocale(locale);
  // `NaN` rendered as "NaN days, NaN hr" — every `Math.floor` below propagates it and `Intl`
  // formats it. `finiteOption`, as `toMs`: a duration is legitimately negative and fractional.
  let remaining = Math.abs(Math.round(finiteOption('formatDuration', 'ms', ms)));
  const pieces: string[] = [];

  for (const [unit, scale] of FORMAT_UNITS) {
    if (pieces.length >= maxUnits) break;
    const count = Math.floor(remaining / scale);
    if (count === 0) continue;
    remaining -= count * scale;
    pieces.push(unitFormatter(tag, unit, style).format(count));
  }

  if (pieces.length === 0) return unitFormatter(tag, 'second', style).format(0);

  const joined = listFormatter(tag).format(pieces);
  return ms < 0 ? `-${joined}` : joined;
}

/** `PT2H30M` — for OpenAPI schemas and cron metadata. */
export function formatDurationIso(ms: number): string {
  // Screened for the reason `formatDuration` is: `NaN` fails every `> 0` below and came out as
  // `P0D`, a well-formed zero for a duration nobody computed.
  const total = Math.abs(Math.round(finiteOption('formatDurationIso', 'ms', ms)));
  const days = Math.floor(total / DAY);
  const hours = Math.floor((total % DAY) / HOUR);
  const minutes = Math.floor((total % HOUR) / MINUTE);
  const seconds = (total % MINUTE) / SECOND;
  const date = days > 0 ? `${days}D` : '';
  const time = [
    hours > 0 ? `${hours}H` : '',
    minutes > 0 ? `${minutes}M` : '',
    seconds > 0 ? `${seconds}S` : '',
  ].join('');
  const body = `${date}${time === '' ? '' : `T${time}`}`;
  return `${ms < 0 ? '-' : ''}P${body === '' ? '0D' : body}`;
}

function parseIso8601Duration(body: string, original: string): number {
  const match = ISO_8601.exec(body);
  if (match === null) throw durationInvalid(original);
  const [, weeks, days, hours, minutes, seconds] = match;
  // The guard is on the GROUPS, not on the total. `'P'` and `'PT'` name no duration and must be
  // refused; `'PT0S'` — the canonical zero most emitters write — names one, and testing
  // `total === 0` rejected it along with `'PT0H0M0S'` and `'P0W'` while `'P0D'` was let through
  // by a special case. `ISO_8601` already requires a component group for any body past bare `P`.
  if (
    weeks === undefined &&
    days === undefined &&
    hours === undefined &&
    minutes === undefined &&
    seconds === undefined
  ) {
    throw durationInvalid(original);
  }
  const total =
    number(weeks) * WEEK +
    number(days) * DAY +
    number(hours) * HOUR +
    number(minutes) * MINUTE +
    number(seconds) * SECOND;
  return Math.round(total);
}

function digits(text: string, from: number): number {
  let at = from;
  while (at < text.length && text.charCodeAt(at) >= 48 && text.charCodeAt(at) <= 57) at++;
  return at;
}

function spaces(text: string, from: number): number {
  let at = from;
  while (at < text.length && /\s/.test(text.charAt(at))) at++;
  return at;
}

function number(value: string | undefined): number {
  return value === undefined ? 0 : Number.parseFloat(value);
}
