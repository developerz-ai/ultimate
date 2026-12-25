/**
 * The X_* error codes owned by @ultimat3/time.
 * DST ambiguity is a real state of the world, so it gets a code instead of a guess.
 *
 * `X_LOCALE_INVALID` is NOT here: it moved to `@ultimat3/core` beside `assertLocale`, because
 * `@ultimat3/money` needs the same screen and tier 1 may not import sideways. A code has exactly
 * one declaration — a second `registerErrorCodes` claim is `X_ERROR_CODE_DUPLICATE`.
 */

import { registerErrorCodes, renderCauseValue, UltimateError } from '@ultimat3/core/page';

export const TIME_ERROR_CODES = [
  'X_TIMEZONE_INVALID',
  'X_CRON_INVALID',
  'X_DURATION_INVALID',
  'X_DST_AMBIGUOUS',
  'X_DST_NONEXISTENT',
  'X_INSTANT_INVALID',
  'X_SCHEDULE_INVALID',
  'X_CRON_NOT_DESCRIBABLE',
] as const;

export type TimeErrorCode = (typeof TIME_ERROR_CODES)[number];

export const TIME_ERROR_TITLES: Readonly<Record<TimeErrorCode, string>> = {
  X_TIMEZONE_INVALID: 'not an IANA zone',
  X_CRON_INVALID: 'not a parseable cron expression',
  X_DURATION_INVALID: 'not a parseable duration',
  X_DST_AMBIGUOUS: 'the local time occurs twice',
  X_DST_NONEXISTENT: 'the local time does not exist',
  X_INSTANT_INVALID: 'not a parseable instant',
  X_SCHEDULE_INVALID: 'a wall-clock field is out of range',
  X_CRON_NOT_DESCRIBABLE: 'a valid cron expression describeCron has no vocabulary for',
};

// Titles must be registered for `format()` to render the contract's first line. Every code above is
// owned here and none is borrowed, so the call is unconditional: a second package claiming one has
// to fail as X_ERROR_CODE_DUPLICATE, not quietly keep whichever title was registered first.
registerErrorCodes(
  Object.fromEntries(Object.entries(TIME_ERROR_TITLES).map(([code, title]) => [code, { title }])),
  { owner: 'framework' },
);

export class TimeError extends UltimateError {
  constructor(init: { code: TimeErrorCode; cause: string; fix: string }) {
    super({
      code: init.code,
      cause: init.cause,
      fix: init.fix,
    });
  }
}

/**
 * A wall-clock field outside its range. Separate from `X_DST_*`, which are about times that
 * are legitimately absent or doubled — this one is a spec the caller got wrong.
 *
 * A business calendar with no business day in it (`business.ts`) is the one refusal that is not
 * about a number, and it has two causes with two different repairs, so the caller names which
 * through `field`: `calendar.weekendDays` (the weekend covers the week — shorten it) or
 * `calendar.holidays` (every remaining day is a holiday — remove some). A branch here rather than a
 * second factory, so the code keeps one constructor. Each fix is a call that runs as written; the
 * explanation is the cause's job.
 */
export function scheduleInvalid(field: string, value: unknown, range: string): TimeError {
  // `value` is whatever a caller put in a `LocalSlot` — this factory is exported, so it is a form
  // field or a config value as often as it is the `number` the in-package caller passes.
  const cause = `${field} must be ${range}, got ${renderCauseValue(value)}`;
  if (field === 'calendar.weekendDays') {
    return new TimeError({
      code: 'X_SCHEDULE_INVALID',
      cause,
      fix: "addBusinessDays(new Date(), 1, { zone: 'UTC', weekendDays: [6, 7] })",
    });
  }
  if (field === 'calendar.holidays') {
    return new TimeError({
      code: 'X_SCHEDULE_INVALID',
      cause,
      fix: "addBusinessDays(new Date(), 1, { zone: 'UTC', holidays: [] })",
    });
  }
  return new TimeError({
    code: 'X_SCHEDULE_INVALID',
    cause,
    fix: `pass an integer in ${range} for ${field} — wall-clock fields are not wrapped or clamped, because a silently shifted schedule is worse than a failed one`,
  });
}

/**
 * Two refused classes, and they need different instructions — one `fix:` that only described the
 * abbreviations left an operator holding `"Japan"` reading advice about `CET`. A legacy single-label
 * link has a mechanical replacement; an abbreviation has none, and saying so IS the instruction.
 */
export function timezoneInvalid(zone: unknown): TimeError {
  return new TimeError({
    code: 'X_TIMEZONE_INVALID',
    // `unknown`, because the refusal is reached by exactly the callers the `string` type did not
    // stop — an omitted `zone` is `undefined` here. A string keeps its quoted spelling.
    cause: `${typeof zone === 'string' ? `"${zone}"` : renderCauseValue(zone)} is not an IANA Area/Location zone name`,
    fix: "Intl.supportedValuesOf('timeZone')   // every accepted name — use Area/Location, or UTC. A single-label legacy name swaps mechanically — Japan → Asia/Tokyo, GB → Europe/London, Universal → UTC. An abbreviation or a numeric offset does not: CET and EST5EDT name no jurisdiction and carry no DST rule, so name the city whose clock you mean (Europe/Paris, America/New_York)",
  });
}

export function cronInvalid(expression: string, reason: string): TimeError {
  return new TimeError({
    code: 'X_CRON_INVALID',
    cause: `cron "${expression}": ${reason}`,
    fix: "parseCron('0 3 * * *')   // 5 fields (m h dom mon dow), or 6 with seconds: '0 3 * * *' is 03:00 daily, '*/15 * * * *' every 15 minutes, '0 9 * * MON-FRI' weekday mornings",
  });
}

/**
 * The expression parses and schedules correctly — `describeCron` just cannot put it into words.
 * Separate from `X_CRON_INVALID`, which is a typo: this one is a valid schedule, and telling the
 * caller to fix their cron would be telling them to break a working task.
 */
export function cronNotDescribable(cron: {
  source: string;
  seconds: readonly number[];
}): TimeError {
  return new TimeError({
    code: 'X_CRON_NOT_DESCRIBABLE',
    cause: `cron "${cron.source}" fires on second ${cron.seconds.join(',')}, and CronPhrases has no seconds vocabulary`,
    fix: `nextCronOccurrences('${cron.source}', zone, from, 3)   // render the real runs instead of a summary — or, if second-level precision is not wanted, describe the 5-field schedule describeCron('${cron.source.split(/\s+/).slice(1).join(' ')}', locale, phrases)`,
  });
}

export function durationInvalid(input: string): TimeError {
  return new TimeError({
    code: 'X_DURATION_INVALID',
    cause: `"${input}" is not a duration`,
    fix: "parseDuration('2h30m')   // a unit-suffixed duration: '90s', '3d', '1w', '250ms' — or an ISO-8601 form like 'PT2H30M'",
  });
}

export function dstAmbiguous(wall: string, zone: string): TimeError {
  return new TimeError({
    code: 'X_DST_AMBIGUOUS',
    cause: `${wall} happens twice in ${zone} (the fall-back hour repeats)`,
    fix: `fromZoned(wall, '${zone}', { overlap: 'first' })   // the pre-transition instant — { overlap: 'second' } for the post-transition one`,
  });
}

export function dstNonexistent(wall: string, zone: string): TimeError {
  return new TimeError({
    code: 'X_DST_NONEXISTENT',
    cause: `${wall} never happens in ${zone} (the spring-forward gap skips it)`,
    fix: `fromZoned(wall, '${zone}', { gap: 'next' })   // shift forward past the gap — { gap: 'previous' } to shift back before it`,
  });
}

export function instantInvalid(input: string): TimeError {
  return new TimeError({
    code: 'X_INSTANT_INVALID',
    cause: `"${input}" is not a valid instant`,
    fix: "fromIso('2026-03-14T09:00:00Z')   // an ISO-8601 timestamp with an offset or Z",
  });
}
