# 🕒 @ultimat3/time

**Golden rule: store UTC, format at the edge, always with an explicit IANA zone.**
An `Instant` is a point on the UTC timeline with no zone attached. Zones exist only where
a human reads the value. No formatter in this package has an ambient default zone, and
none ever will — "the server's timezone" is not an answer to "what time is it for the user".

`bun add @ultimat3/time` · guide: [Timezones And Dates](https://github.com/developerz-ai/ultimate/wiki/Timezones-And-Dates)

```ts
import { formatDateTime, fromIso } from '@ultimat3/time';

formatDateTime(fromIso('2026-03-14T08:00:00Z'), { locale: 'en-GB', zone: 'Europe/Berlin' });
// '14 Mar 2026, 09:00:00' — no zone, no format: there is no ambient default
```

| Concern | Store | Format / compute |
|---|---|---|
| Instants | UTC (`timestamptz`, ISO-8601 `Z`) | `Intl.DateTimeFormat` + explicit `timeZone` |
| Wall clock | never | `toZoned` / `fromZoned` with a DST policy |
| Zone | on the user record | resolved once per request into the ALS context |
| Durations | milliseconds | `parseDuration('2h30m')`, `formatDuration(ms, locale)` |
| Schedules | cron + IANA zone | `nextCronOccurrence`, `nextLocalSlot` |

No `date-fns-tz`, no tzdata table. Zone math is derived from `Intl.DateTimeFormat` +
`formatToParts`, which is exact in Bun and always current with the runtime's tzdata.

**One zone is one key.** `Intl` accepts every casing of an IANA name, so `canonicalTimeZone(z)`
answers the canonical spelling (or `undefined`), and `assertTimeZone` / `resolveTimeZone` both
return it. Anything reading a zone off a request header should canonicalize before caching on it:
4,096 casings of `Europe/Berlin` used to mint 4,096 permanent `Intl.DateTimeFormat`s, 31 MB.

**The request's zone, in order:** `user`, `cookie` (`TIMEZONE_COOKIE`, a picker's `x_timezone`), `query` (`?tz=`),
`header` (`x-timezone`), `detected` (`TIMEZONE_DETECTED_COOKIE`, `x_timezone_detected`), then the
`configureTime` default. `detected` is what `@ultimat3/render`'s `zoneScript` writes on `app/`
documents under `time: { detect: true }`: a guess, below everything chosen, never written over it.

**A zone is `Area/Location`, or `UTC`.** Nothing else. `CET`, `EST5EDT` and `+02:00` name no
jurisdiction and carry no DST rule; the single-label `backward` links (`Japan`, `GB`, `Eire`) are
refused with them, because no rule keeps the first group out and lets the second in. Write the
slashed spelling — `Europe/Paris`, `Asia/Tokyo`, `Europe/London`. `Intl` is not the judge: ICU 78
resolves what ICU 75 threw on, so the check is structural and does not move with the runtime.
**Breaking at 6.0.0**, `Japan` → `Asia/Tokyo`.

One **locale** is one key for the same reason — `Accept-Language` spells one locale `EN-us`,
`en-US` and `en-latn-us`, and `formatDateTime` and `describeCron` collapse the three before they
reach a formatter cache. The cap stays either way: an unknown `-u-` extension value survives
canonicalization as a distinct string, so the key bounds nothing on its own. Both halves —
`canonicalLocale` and `cachedFormatter` — are `@ultimat3/core`'s as of 2.0.0, so `@ultimat3/money`
reads the same bound rather than a copy of it.

`fromIso` refuses a bare local timestamp. `2026-03-14T09:00` names a different instant on every
pod, because `new Date` resolves it through the process's zone — so a clock time reaches an
`Instant` only with `Z` or an offset beside it (`X_INSTANT_INVALID`), and wall-clock input goes
through `fromZoned(wall, zone)`, which names the zone it is stated in.

Every value this package hands back is its own object: `instant(date)` copies rather than branding
the caller's `Date`, and `epoch()` is a function — the `EPOCH` constant it replaces was one shared
mutable `Date` that a single `setUTCFullYear` corrupted for the whole process.

## Use

```ts
import { formatWithOffset, fromIso, nextLocalSlot, now, toZoned } from '@ultimat3/time';
import { type Clock } from '@ultimat3/core';

declare const clock: Clock;

const at = fromIso('2026-03-14T08:00:00Z');
formatWithOffset(at, { locale: 'en-GB', zone: 'Europe/Berlin' });
// "14 Mar 2026, 09:00 (GMT+1)"
formatWithOffset(at, { locale: 'en-GB', zone: 'America/New_York' });
// "14 Mar 2026, 04:00 (GMT-4)"

nextLocalSlot({ zone: 'Asia/Kathmandu', hour: 9 }, now(clock)); // 09:00 local, +05:45 handled
```

`formatRelative(at, { locale, zone, now })` — `in 3 days`, `2 hours ago`, `next month`. `zone` is
required: from 24 hours apart it reads the **calendar in that zone**. It says the largest unit a
whole one of which has passed, and the calendar's own word only where that word is true
(`As of 2026-12-24`):

| Unit | One has passed when | The word (`numeric: 'auto'`) is said when |
|---|---|---|
| second, minute, hour | elapsed time, under 24 hours apart. Also a full day apart inside one 25-hour date, where no midnight was crossed: `in 24 hours` | under a second is `now` |
| day | a local midnight was crossed. 47 hours over two of them is `in 2 days` | `tomorrow` is always the next local date |
| week | seven midnights | the date is in the next week whether weeks start on a Monday, a Saturday or a Sunday. Else `in 1 week` |
| month | the day of the month is reached, or the end of a shorter month: 31 January to 28 February is one, 1 to 31 January is `in 4 weeks` | the date is in the next calendar month. 15 January to 10 March is `in 1 month` |
| year | twelve such months. 29 February to the next 28 February is one | the date is in the next calendar year. 5 January 2026 back to 20 January 2024 is `1 year ago` |

The number is never rounded up, both directions read the same, and `numeric: 'always'` never says a
word.

An app that says one thing by "next week", whoever reads it, writes it:

```ts
import { daysBetween, type Instant, type TimeZone } from '@ultimat3/time';

const inWeeks = (now: Instant, at: Instant, zone: TimeZone, locale: string): string =>
  new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(
    Math.trunc(daysBetween(now, at, zone) / 7), // 7 to 13 days away is 'next week'
    'week',
  );
```

## DST is a policy, not a guess

`fromZoned(wall, zone, { gap, overlap })` is the function everything else is built on.

| Case | What happens | Policy |
|---|---|---|
| Normal | one instant matches the wall clock | — |
| **Gap** (spring forward) | `02:30` never happens | `'next'` (default), `'previous'`, `'throw'` |
| **Overlap** (fall back) | `01:30` happens twice | `'first'` (default), `'second'`, `'throw'` |

It works by search-and-verify: read the wall-clock fields as if they were UTC, subtract
each candidate offset in force around that moment, then convert each candidate *back* and
keep the ones that reproduce the requested wall clock. Two survivors means overlap, none
means gap. `fromZonedDetailed()` returns which case it was — log it when scheduling.

Half-hour and 45-minute zones (`Asia/Kolkata`, `Asia/Kathmandu`, `Australia/Adelaide`,
`Pacific/Chatham`) are ordinary cases here, not special ones.

## Calendar days

**Never cross a day boundary with `86_400_000`.** A local day is 23, 24 or 25 hours long. Every
one of these takes the zone explicitly, and none of them has a default.

| Function | Answers |
|---|---|
| `startOfDay(at, zone)` / `endOfDay(at, zone)` | local midnight; the last millisecond of the day |
| `addDaysInZone(at, days, zone)` | the same wall-clock time, `days` calendar days away. `days` is a whole number — `NaN` and `0.5` are `X_SCHEDULE_INVALID` |
| `daysBetween(from, to, zone)` | local day boundaries crossed — signed, always integral |
| `isoDateInZone(at, zone)` | `2026-03-14` |
| `isoInZone(at, zone)` | `2026-03-08T03:00:00-04:00` — ISO-8601 with the zone's own offset, never `Z` for a non-UTC zone. `toIso` is the UTC form |
| `isSameLocalDay(left, right, zone)` | whether two instants share a local date |

`daysBetween` counts boundaries, not milliseconds: 23 real hours across spring forward is `1`,
and 24 real hours inside a 25-hour fall-back day is `0`.

## A calendar date is not an instant

`PlainDate` is `2026-03-14`: a year, a month and a day, with **no time and therefore no zone**,
`As of 2026-08`. The golden rule at the top of this page is about instants — a `PlainDate` needs no
zone because it names no moment, and that is the honest modelling of the values that have one.
`effective_on` is the date a rate applies; a birthday is a date; an invoice period is two of them.
Stored as a `timestamptz`, every one of those is a different date on either side of midnight for
half the planet.

| Function | Answers |
|---|---|
| `plainDate(value)` / `isPlainDate(value)` | the date, or a refusal — `2026-02-30` is not one, and a regex cannot say so |
| `plainDateOf({ year, month, day })` | the same, from fields; an impossible day throws instead of rolling into the next month |
| `plainDateParts(date)` | back to fields |
| `plainDateIn(at, zone)` | the calendar date an **instant** falls on, in a named zone. It takes the zone because there is no other honest way to make this conversion |
| `plainDateUtc(at)` | the date a `Date` holds read as UTC — for the one caller that needs it: a Postgres driver returns a `date` column as midnight UTC |
| `plainDateToUtcInstant(date)` | midnight UTC of the date. The inverse of `plainDateUtc`, and never of `plainDateIn` |
| `addPlainDays(date, days)` / `plainDaysBetween(from, to)` | calendar arithmetic with no zone in it: a DST day is one day, because there is no zone to shorten. A result outside years `0000`-`9999` is `X_SCHEDULE_INVALID` |
| `comparePlainDates(a, b)` | `-1` / `0` / `1` |

It is a branded **string**, and both halves are load-bearing. Not a `Date`: a `Date` is an instant,
so `2026-03-14T00:00:00Z` is the 13th anywhere west of Greenwich, and binding one to a Postgres
`date` parameter fails outright (`time zone "gmt-0500" not recognized`, measured on 17.10). A
string: the ISO form sorts lexicographically exactly as it sorts chronologically, round-trips
through `JSON.stringify` as itself, and is the literal Postgres accepts and returns.

`@ultimat3/entity`'s `date()` column is the one that stores it.

## Months clamp

A month has no fixed length, so month arithmetic clamps the day to the target month's last day —
the same rule for a plain date and for a zoned instant.

| Function | Answers |
|---|---|
| `addPlainMonths(date, months)` | `2026-01-31 + 1` → `2026-02-28`; `2024-01-31 + 1` → `2024-02-29`; `2026-03-31 − 1` → `2026-02-28`. Negative counts go back, the year rolls. A whole number of months, a result in `0000`-`9999`, or `X_SCHEDULE_INVALID` |
| `addMonthsInZone(at, months, timeZone)` | the same LOCAL wall-clock time, `months` calendar months away; the local date clamps as above. `timeZone` is required |
| `plainDateRange(start, end, { exclusive?, stepDays? })` | a frozen array of dates, `[start, end]` by default, `[start, end)` with `exclusive: true`. A reversed range, a step below 1 or a span over `MAX_PLAIN_DATE_RANGE_DAYS` (3660) is `X_SCHEDULE_INVALID` |

`addMonthsInZone` resolves a target wall time that does not exist, or exists twice, by Temporal's
`'compatible'` rule — fixed, not an option:

| Target wall time | Resolves to |
|---|---|
| spring-forward **gap** | moved **forward** by the gap: 02:30 New York → 03:30 EDT; 02:15 Lord Howe (30-minute shift) → 02:45 |
| fall-back **overlap** | the **earlier** instant: 01:30 New York → 01:30 EDT |

**A recurring date is computed from its anchor, never chained.** A clamp does not compose:
`2026-01-31 + 1 + 1` is `2026-03-28`, `2026-01-31 + 2` is `2026-03-31`.

```ts
import { addMonthsInZone, fromIso } from '@ultimat3/time';

const anchor = fromIso('2026-01-31T00:00:00-05:00');
const renewal = (n: number) => addMonthsInZone(anchor, n, 'America/Bogota');
// renewal(1): Feb 28 00:00, renewal(2): Mar 31 00:00 — never stuck on the 28th
```

## Cron

`parseCron` handles 5 or 6 fields, `*/n`, ranges, lists, named months and days, `@daily`
macros, and [Vixie's day rule](#two-day-fields). `nextCronOccurrence(expr, zone, after)` iterates the
zone's **wall clock**, so `0 3 * * *` in `Europe/Berlin` stays at 03:00 local across a DST
change, and a job scheduled inside the gap runs moved forward by the jump (02:30 at 03:30) instead
of being skipped. A name is its three letters or its whole word (`mon`, `monday`) — never a prefix
match — and a range has two ends, a step one: `marzipan`, `1-5-7` and `1/2/3` are `X_CRON_INVALID`.

On a fall-back night the repeated hour is decided by what the expression names
(`CronExpression.wildcardTime`, Vixie's rule):

| Expression | In the repeated hour |
|---|---|
| a fixed time — `30 2 * * *` | fires **once**, on the first pass, whichever instant it is asked from |
| an interval — minute or hour field `*` or `*/n`: `*/5 * * * *`, `0 * * * *` | runs through **both** passes; no hour of the night is skipped |

`describeCron(expr, locale, phrases)` renders the dashboard summary — month and
weekday names from `Intl`, every connective word **required** from the caller's `t('time.cron.*')`,
because tier 1 cannot reach `t()` and a built-in default would ship English to every locale. A
long clock-time list is capped and the remainder counted with `andMore`, never silently cut. A
6-field expression whose seconds field says something a 5-field one cannot is **declined** with
`X_CRON_NOT_DESCRIBABLE` rather than summarised: `CronPhrases` has no seconds vocabulary, so a
ten-second step used to render as "every minute".

### Two day fields

Vixie reads each field's **first character**. `As of 2026-12` a stepped star is a star here too:

| Day-of-month and day-of-week | A day matches when |
|---|---|
| neither begins with `*` or `?`: `0 9 1 * mon` | **either** does: the 1st, and every Monday |
| one begins with `*` or `?`: `0 9 */2 * 1-5` | **both** do: every other day of the month, weekdays only |

To ask for either beside a step, spell it as a range: `0 9 1-31/2 * mon`.

## Business days

The weekend is configuration. `WEEKEND_SAT_SUN`, `WEEKEND_FRI_SAT` (much of the Gulf),
`WEEKEND_SUN_ONLY`, plus a holiday list of local `YYYY-MM-DD` dates.

`addBusinessDays(at, days, calendar)` keeps the **original** wall-clock time: every candidate is the
calendar date plus the time the caller started with, so a spring-forward day on the way does not
shift the days after it. A calendar with no business day in it — every weekday in `weekendDays`, or
every remaining day a holiday for ten years — is refused with `X_SCHEDULE_INVALID`, never answered
with a weekend day.

**Closures are dates.** A multi-week closure is a range spread into the one holiday list — there is
no second `closures` field. `isHoliday` builds a `Set` once per list and reuses it, so a long list
costs one lookup per day walked. The list is **frozen** on first use, so the set can never go
stale: an in-place edit afterwards throws `TypeError` — build a new list to change it.

```ts
import { type BusinessCalendar, plainDate, plainDateRange } from '@ultimat3/time';

const calendar: BusinessCalendar = {
  zone: 'Europe/Berlin',
  holidays: [
    '2026-10-03',
    ...plainDateRange(plainDate('2026-12-20'), plainDate('2027-01-10')),
  ],
};
```

`businessDaysBetween(from, to, calendar)` counts `[from, to)` — half-open, on **local calendar
days**, the same interval `daysBetween` measures. `from`'s own day counts, `to`'s does not, and
neither endpoint's wall-clock time is part of the question. A reversed range is the same count
negated; an empty one is `0` in either direction, never `-0`.

## Every export

`src/index.ts`, explicit; the sections above cover the rest. As of 2026-12.

| Module | Exports |
|---|---|
| instants (`instant.ts`) | `Instant` · `instant(date)` (a copy) · `fromIso` · `toIso` · `fromEpochMs` · `toEpochMs` · `now(clock?)` (default `systemClock`) · `addMs` · `differenceMs(from, to)` · `epoch()` |
| zones (`zones.ts`, `zone-canonical.ts`) | `TimeZone` · `UTC` · `isValidTimeZone` · `assertTimeZone` (returns the canonical spelling) · `canonicalTimeZone` · `offsetAt(zone, at)` (minutes east of UTC: `Asia/Kathmandu` → 345) · `zonePartsAt(zone, at)` · `ZoneParts` · `zoneAbbrev(zone, at, locale?, style?)` (`EDT`) · `observesDst(zone, at)` |
| request zone (`context.ts`) | `resolveTimeZone(sources, overrides?)` → `{ zone, source }` · `TimeZoneSources` (`user`, `cookie`, `query`, `header`, `detected`) · `TimeZoneSourceName` · `TimeZoneResolution` · `configureTime(partial)` · `timeConfig()` (`{ defaultZone: 'UTC', order }` until configured) · `TimeConfig` · `currentTimeZone()` (core's `Ctx.tz`, else the default) · `TIMEZONE_HEADER` (`x-timezone`) · `TIMEZONE_COOKIE` (`x_timezone`) · `TIMEZONE_DETECTED_COOKIE` (`x_timezone_detected`) |
| format (`format.ts`) | `formatDateTime` · `formatDate` · `formatTime` · `formatWithOffset` · `formatRange(from, to, options)` (`14–16 Mar 2026`: the locale collapses it) · `formatRelative` · `ordinal(n)` (`3rd`, English only) · `FormatContext` (`{ locale, zone }`, both required) · `FormatDateTimeOptions` · `FormatRelativeOptions` · `DateTimeStyle` |
| wall clock (`zoned.ts`) | `toZoned` · `fromZoned` · `fromZonedDetailed` · `FromZonedOptions` · `FromZonedResult` · `GapPolicy` · `OverlapPolicy` · `WallClock` · `ZonedDateTime` · `ZonedResolution` · the calendar-day functions above |
| durations (`duration.ts`) | `MS` · `SECOND` · `MINUTE` · `HOUR` · `DAY` · `parseDuration('2h30m')` (ms) · `toMs(duration)` / `toSeconds(duration)` (a string or a number of ms) · `formatDuration(ms, locale, { maxUnits?, style? })` (`2 hr 30 min` in `en`) · `formatDurationIso(ms)` (`PT2H30M`) · `FormatDurationOptions` |
| cron (`cron.ts`) | `parseCron` · `isValidCron` · `matchesCron(expr, at, zone)` · `nextCronOccurrence(expr, zone, after)` · `nextCronOccurrences(expr, zone, after, count)` · `nextCronOccurrenceMs(expr, zone, afterMs)` · `describeCron` · `CronExpression` · `CronPhrases` |
| schedule (`schedule.ts`) | `nextLocalSlot(slot, after)` (strictly after) · `LocalSlot` (`{ zone, hour, minute?, second? }`) |
| business days (`business.ts`) | `BusinessCalendar` · `IsoWeekday` · `WEEKEND_SAT_SUN` · `WEEKEND_FRI_SAT` · `WEEKEND_SUN_ONLY` · `isBusinessDay` · `isHoliday` · `nextBusinessDay` (today if it already qualifies) · `addBusinessDays` · `businessDaysBetween` |
| calendar dates (`plain-date.ts`, `plain-date-range.ts`, `months.ts`) | the `PlainDate` functions above · `PlainDate` · `PlainDateParts` · `PLAIN_DATE_PATTERN` (the regex source a CHECK constraint and a JSON Schema both spell) · `plainDateRange` · `PlainDateRangeOptions` · `MAX_PLAIN_DATE_RANGE_DAYS` (3660) · `addPlainMonths` · `addMonthsInZone` |
| errors (`errors.ts`) | `TimeError` · `TimeErrorCode` · `TIME_ERROR_CODES` |

## Errors

| Code | When |
|---|---|
| `X_TIMEZONE_INVALID` | not `Area/Location` or `UTC`: an abbreviation (`CET`), a numeric offset (`+02:00`), or a single-label legacy name (`Japan`) |
| `X_CRON_INVALID` | unparseable expression, or one that can never match |
| `X_DURATION_INVALID` | `'3'` with no unit, trailing junk, unknown unit, or a total past `Number.MAX_SAFE_INTEGER` ms (`'99999999999999999999d'`) |
| `X_DST_AMBIGUOUS` | overlap hit with `overlap: 'throw'` |
| `X_DST_NONEXISTENT` | gap hit with `gap: 'throw'` |
| `X_INSTANT_INVALID` | unparseable timestamp |
| `X_LOCALE_INVALID` | a tag `Intl` cannot parse (`en_US`, `''`) reached any entry point taking a `locale`. Declared by `@ultimat3/core` `As of 2026-08`, thrown here unchanged — `@ultimat3/time` owned it until then. It answers **400**, not 500: the `locale` stage negotiates `Accept-Language` and never throws, so a tag that reaches this code came from a path, query or action input the caller wrote |
| `X_CRON_NOT_DESCRIBABLE` | a valid 6-field cron whose seconds field `CronPhrases` has no words for |
| `X_SCHEDULE_INVALID` | a wall-clock field out of range: `slot.hour`, `slot.minute`, `slot.second`, `slot.weekday`; a fractional or non-finite `days`; a business calendar with no business day in it |

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `TimeError` | any `TimeErrorCode` — `TIME_ERROR_CODES` | `src/errors.ts` |

## Why it exists

Naive time math breaks quietly: the digest goes out an hour early for half the year, the
reminder never fires on the spring-forward day, and nobody notices until a customer does.
