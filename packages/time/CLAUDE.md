# @ultimat3/time — agent notes

**Tier 1.** May import `@ultimat3/core`, `@ultimat3/schema`. No external deps — **never add
`date-fns-tz`**; zone math is `Intl.DateTimeFormat` + `formatToParts`.

## Boundary

| File | Single responsibility |
|---|---|
| `instant.ts` | the UTC `Instant` brand, ISO/epoch conversion, `now(clock)`, `epoch()` |
| `zones.ts` | IANA validation, `offsetAt` (minutes east), zone labels |
| `zone-canonical.ts` | one zone, one key: `canonicalTimeZone` — the casing/alias collapse every cache keys on |
| `zoned.ts` | `toZoned` / `fromZoned` + gap and overlap policies. Everything depends on this. |
| `format.ts` | `Intl` rendering. Every function takes `locale` **and** `zone`. |
| `relative.ts` | the unit and number `formatRelative` says, and whether `Intl`'s word for it is true |
| `duration.ts` | `'2h30m'` ⇄ ms |
| `cron.ts` | barrel over the three cron modules — the only one `index.ts` re-exports |
| `cron-parse.ts` | field grammar → `CronExpression`. Non-integer, non-name tokens are rejected. |
| `cron-occurrence.ts` | next occurrence, wall-clock driven |
| `cron-describe.ts` | `describeCron` — `Intl` names, phrases injected. `CronPhrases` is required. |
| `schedule.ts` | `nextLocalSlot` — "09:00 local tomorrow" |
| `business.ts` | weekends as config, holidays as local dates |
| `business-span.ts` | business-day arithmetic on epoch days: weekday by `mod 7`, whole weeks multiplied, holidays binary-searched — no zone, no `Intl` |
| `zone-skipped-days.ts` | `localDayAt` and `skippedDays` — the dates a zone never had at a wall time, found by sampling offsets |
| `context.ts` | request timezone: which source wins, and reading core's `Ctx.tz` back off the ALS |
| `plain-date.ts` | `PlainDate` — a calendar date with no time and no zone, and the two conversions to an instant |
| `plain-date-range.ts` | `plainDateRange` — the bounded, frozen list of dates between two `PlainDate`s |
| `months.ts` | `addPlainMonths` / `addMonthsInZone` — month steps, the day clamped to the target month |
| `holidays.ts` | `holidaySet` — the memoised `Set` `isHoliday` reads, one per holiday list |

## Rules

- Never format without an explicit `timeZone`. No ambient default, no `toLocaleString()`.
- **The ambient zone IS `Ctx.tz`**, core's own declared field. This package publishes no writer and
  no field of its own: `ctxOf({ tz })` and `withChildContext({ tz })` are the way in,
  `currentTimeZone()` the way out. It kept `attachTimeZone`/`timeZoneOf` over `ctx['timeZone']`
  until 1.3.0 — a second ambient store, with **zero** writers, while `@ultimat3/http` wrote `tz` —
  so `currentTimeZone()` answered `UTC` for every request and every `@ultimat3/ui` server render
  formatted in UTC regardless of the zone the caller sent. Two ambient defaults is the worst
  possible version of the rule above. Never reintroduce either half.
- **`Intl` answers "can I format this", never "is this an IANA zone", and the two stopped
  agreeing.** ICU 78 (Bun 1.4) RESOLVES `CET`, `EST`, `EST5EDT`, `GMT`, `MST` and their families
  where ICU 75 threw, so a runtime upgrade alone reopened the golden rule above — silently, and in
  the direction that fails dangerous: an abbreviation names no DST rule. So the judgement is never
  delegated to `Intl`. Re-measured 2026-08-27 when the Bun 1.3 reversal was trialled:
  `new Intl.DateTimeFormat('en', { timeZone: 'CET' })` still THROWS on 1.3.14 and resolves on 1.4.0,
  while both list the same 445 zones — so the two ICUs disagree in the direction this rule already
  refuses, and a structural judgement is the only thing that answers the same on either runtime.
  That is the whole argument, and it is why the trial changed nothing here. `canonicalTimeZone` asserts the structural property itself: a zone is
  `Area/Location`, and `UTC` is the one legal exception. Never a denylist of the names ICU newly
  accepts — that list grows with every tzdata and ICU release, and no rule in it keeps `CET` out
  while letting `Japan` in, both being one label. The single-label `backward` links go with them
  (`Japan` → `Asia/Tokyo`, `GB` → `Europe/London`) and that is the point: the slashed spelling is
  the one that survives being a formatter-cache key. **Breaking at 6.0.0.** `zones.test.ts` pins
  one named case per refused name, so an ICU bump that reopens one names it.
- **A malformed locale tag is `X_LOCALE_INVALID` at EVERY entry point, `As of 2026-08-23`** —
  `formatDateTime`, `formatDate`, `formatTime`, `formatWithOffset`, `formatRange`, `formatRelative`,
  `formatDuration` and `zoneAbbrev`, not `describeCron` alone. Each of the other eight passed the
  caller's raw string to an `Intl` constructor, so `formatRelative(at, { locale: 'en_US', … })` died
  as a bare, uncoded `RangeError` several frames from the `Accept-Language` header it came out of —
  a code that has shipped since 1.0, with a runnable `fix:`, thrown by exactly one of nine callers.
  `format.ts` argued the pass-through decided "a cache key, never whether a locale is acceptable",
  which is true of the cache and was not an argument for letting the tag through. **Breaking at
  9.x.** `assertLocale` (**`@ultimat3/core`'s**, since 16.x — `locale.ts` is gone, because
  `@ultimat3/money` needs the identical screen and tier 1 may not import sideways) is the one
  screen and it VALIDATES AND CANONICALIZES in one
  step — `Intl.getCanonicalLocales` runs the same structural check `supportedLocalesOf` throws on
  and hands back the spelling the cache keys on, so there is no second question to ask. Well-formed
  but unknown to ICU (`zz`) is **not** refused: `Intl` falls back, and so must a rendered page.
- **Never cache an `Intl` formatter on a raw caller string.** A zone and a locale both arrive from
  a request header, so the key must be canonical (`canonicalTimeZone` for a zone, `assertLocale`
  for a locale) and the cache must be bounded (`cachedFormatter`). **`cachedFormatter`,
  `MAX_CACHED_FORMATTERS`, `canonicalLocale` and `assertLocale` are `@ultimat3/core`'s** — the
  first three as of 2.0.0 and the screen as of 16.x, with `X_LOCALE_INVALID` moving with it — not this
  package's: `@ultimat3/money` hit the identical unbounded-`Map`-on-a-header bug and tier 1 may not
  import sideways, so the mechanism moved down a tier rather than being copied. An unbounded
  `Map` keyed on `x-timezone` grew 31 MB for 4,096 casings of one zone name, and the casing space
  of a 13-letter zone is 2^12. **Both halves, always** — a canonical key does not bound anything
  (an unknown `-u-` extension value survives canonicalization as a distinct string) and the cap
  alone lets one locale evict itself under three spellings.
- **Never hand back the caller's own `Date`, and never export a shared one.** `Instant` is a
  branded `Date` and a `Date` cannot be frozen — `Object.freeze` does not close `setTime`, the
  value is in an internal slot. So `instant()` copies and `epoch()` is a function, not a constant.
- **`businessDaysBetween` is `[from, to)` on local calendar dates** — the interval `daysBetween`
  measures, so the two can never disagree. Comparing instants made the answer depend on the
  endpoints' time of day. A new day-counting function states its interval in its header.
- **`describeCron` declines what it cannot say.** `CronPhrases` is the caller's vocabulary and has
  no seconds phrase, so a 6-field expression with a non-trivial seconds field is
  `X_CRON_NOT_DESCRIBABLE`. Adding a required field to `CronPhrases` would break every caller
  (`packages/cli/src/cmd-tasks.ts` builds one) to describe a schedule almost nobody writes.
- **A `PlainDate` is a branded STRING, and the golden rule does not apply to it** — decided
  2026-08 for `@ultimat3/entity`'s `date()` column. "Never format a date without a zone" is about
  INSTANTS; a calendar date names no instant, so it needs no zone, and giving it one is the bug:
  `effective_on` stored as a `timestamptz` is a different date on either side of midnight for half
  the planet. Not a `Date` (that is an instant, and binding one to a Postgres `date` parameter
  fails outright — `time zone "gmt-0500" not recognized`, measured on 17.10) and not
  `{ year, month, day }` (an object sorts by nothing and JSON-stringifies as three fields). The ISO
  string sorts lexicographically exactly as it sorts chronologically, which is why every cursor,
  `orderBy` and `compare` in the framework handles it with no special case at all.
- **`plainDateIn` takes a zone and `plainDateUtc` does not, and neither is a default for the
  other.** An instant has a calendar date only in a zone; a `Date` a driver returns for a `date`
  column is midnight UTC and reading its LOCAL fields loses a day west of Greenwich. `bun test`
  pins the process to UTC, so that bug is invisible to every in-process test — `plain-date.test.ts`
  spawns a subprocess with `TZ=America/Los_Angeles` for exactly one assertion, and that is the only
  reason it can fail.
- **`fromIso` refuses a clock time with no offset.** `new Date('2026-03-14T09:00')` is the
  PROCESS's 09:00, so one CSV row imported on two pods becomes two instants — the ambient default
  this package exists to abolish, inside its own entry point. `Z` or an offset, or `X_INSTANT_INVALID`;
  wall-clock input is `fromZoned(wall, zone)`, which names its zone. A date-only form carries no
  clock time and is UTC by specification, so it still parses.
- **`fromEpochMs` checks the `Date` RANGE, not `Number.isFinite`.** ±8.64e15 ms is the limit, so a
  finite `1e16` used to hand back an Invalid Date branded as an `Instant` — a value `isInstant`
  answers `false` for (the type's own predicate rejecting what its constructor certified) and
  `toIso` throws a bare `RangeError` out of. `fromEpochSeconds`, `addMs`, `subtractMs` and
  `now(clock)` all reach it and none re-checks, so the one test is `new Date(ms).getTime()` being
  NaN — exactly what `instant()` already does.
- **`configureTime({ defaultZone })` goes through `assertTimeZone`**, which validates AND
  canonicalizes. It did neither: `'Mars/Olympus'` was accepted at boot and first refused inside a
  formatter at render time, from a stack naming no configuration, and `'eUrOpE/bErLiN'` travelled
  the process as its own zone string minting a permanent entry in every formatter cache. It throws
  where `resolveTimeZone` skips — a stale header must not fail a request, a default nothing can
  fall back to is a boot-time mistake with no second answer.
- **`formatIsoDate` is built from `isoDateInZone`, never from `Intl` directly.** `year: 'numeric'`
  neither zero-pads a year below 1000 nor carries the era, so it answered `'50-01-01'` where
  `isoDateInZone` answered `'0050-01-01'` — two functions in one package answering one question
  differently, and the short form matches no ISO pattern and is rejected by the `<input type="date">`
  it exists for. One padding rule, in one place.
- **`ordinal(value)` takes no locale.** It used to accept one, select the plural CATEGORY with it,
  and append the ENGLISH suffix for that category regardless: `ordinal(1, 'de')` was `'1th'`. A
  parameter that cannot change the answer correctly is removed, so a caller wanting a localized
  ordinal hears it from `tsc`. **Breaking.**
- **A day count is a whole number, and `formatDuration`'s `maxUnits` is at least 1.**
  `addBusinessDays(at, 0.5)` moved a whole day and `NaN` returned the input unchanged, which reads
  as "no movement was needed"; `maxUnits: 0` made the ceiling test true before the first unit, so
  every duration rendered as "0 sec". Both refuse through `scheduleInvalid`, the in-package generic
  range refusal `addPlainDays` already uses — not clamped, for the reason that error's own fix line
  gives.
- **`toSeconds` carries the sign out and rounds the MAGNITUDE.** `Math.round` breaks ties toward
  `+Infinity`, so `'1500ms'` was 2 and `'-1500ms'` was -1. `@ultimat3/money`'s `rounding.ts` is the
  framework's statement of this, and its `signed()` is why zero never comes back as `-0`.
- **`parseDuration` rejects an ISO body by its GROUPS, never by its total.** `'PT0S'` — the
  canonical zero most emitters write — was refused along with `'PT0H0M0S'` and `'P0W'`, while
  `'P0D'` was let through by a special case. `ISO_8601` already requires a component group for any
  body past a bare `'P'`, which is the case the guard was written for.
- **`parseDuration`'s rounded total must be `Number.isSafeInteger`** (`safeTotal`, both arms) —
  finite components can still sum to `Infinity` or past 2^53. `X_DURATION_INVALID`.
- **An impossible day/month pair is refused by `parseCron`, in constant time.**
  `isValidCron('0 0 30 2 *')` answered `true` and the refusal arrived ~150 ms later out of
  `nextCronOccurrence`, after 200,000 walk steps — a cost `firedSince` pays on every tick of the
  scheduler's leader loop. February is 29 in the table because leap years happen, and the check
  applies ONLY when day-of-month is restricted and day-of-week is not: Vixie's OR means
  `0 0 30 2 5` fires every Friday in February, so refusing it would break a working schedule.
  `MAX_STEPS` stays as the backstop for what the check cannot see.
- **"Restricted" is Vixie's star flag, the field's FIRST character** (`dayOfMonthRestricted`,
  `dayOfWeekRestricted`): beside a field that begins with `*` or `?`, a stepped one included, both
  day fields must match; with no star, either. `*/2 * 1-5` read as two restrictions fired on
  weekends. Whether a field NARROWS is its list's length, never the flag (`cron-describe.ts`).
- **The repeated hour of a fall-back night is run through by an INTERVAL and fired once by a FIXED
  time, `As of 2026-10`.** `CronExpression.wildcardTime` — the minute or hour field spelled `*` or
  `*/n`, Vixie's test — is the whole decision. The wall-clock walk alone cannot see the hour come
  round again (from 02:55 it reaches 03:00), so `*/5 * * * *` went dark 01:00Z–02:00Z in Berlin
  once a year while `matchesCron` answered `true` inside it. `nextCronOccurrence` walks a second
  time from the wall clock the transition lands on. A fixed time never returns its second pass,
  from ANY `after` — `@ultimat3/jobs`' `latestOccurrence` bisects over `after`, so the answer must
  be monotone in it; `cron-occurrence.test.ts` pins that. `matchesCron` stays the pure wall-clock
  predicate and is `true` for a fixed time's second pass: it answers "does this instant's clock
  match", not "is this an occurrence".
- **`addBusinessDays` builds every candidate from the calendar date + the ORIGINAL wall time.**
  Chained through `addDaysInZone`, a 02:30 that crossed a spring-forward Sunday became 03:30 and
  stayed 03:30 on Monday. `businessDaysBetween` reads the same dates (`localDayAt`): a chain steps
  OVER a date the zone never had (Samoa, 2011-12-30) and so counted the day `to` excludes. A date
  that does not exist is not a day of either kind.
- **Business days are counted arithmetically, never walked, `As of 2026-11`.** The walk asked
  `Intl` 2–3 times per DAY: 30 years of `businessDaysBetween` was ~830 ms, `addBusinessDays(…, 5000)`
  ~500 ms. Now whole weeks multiply (`business-span.ts`), holidays are a sorted binary search, and
  `Intl` is asked only for offset samples (`zone-skipped-days.ts`, one per 28 days) plus the dates
  near a transition that could remove one. The 28-day stride rests on a MEASUREMENT (every zone,
  1900–2050): transitions under 28 days apart are all 1-hour shifts, which move a date only for a
  wall time from 23:00 — where the stride drops to 6 days (closest pair: 7.0). After a tzdata
  change that adds a short-lived rule, re-measure: sample every zone's offset twice a day and list
  consecutive transitions under 28 days apart.
  `business-linear.test.ts` keeps the old walk as the ORACLE over random zones, walls, weekends and
  holidays; never delete it to make a change pass.
- **`formatRelative` takes `zone`, and from a day apart reads the CALENDAR** (`relative.ts`): days are
  midnights crossed, a month or a year has passed when its day is reached (or a shorter month's
  end), never blocks of 30 and 365. Under a day it is elapsed time; a full day apart with no
  midnight crossed (a 25-hour day) is hours, not "today". The word ("next month") is said only where
  the count is also the distance on the calendar. `relative.test.ts` holds it to an oracle.
- **A cron name matches EXACTLY** — its three letters or its whole word. First-three-letters
  matching read `marzipan` as March. Extra `-` and `/` parts are refused, not dropped.
- **A `PlainDate` has four year digits.** `plainDateUtc` (and so `addPlainDays`) and `plainDateIn`
  refuse a year outside 0000-9999 rather than brand `10000-01-01`, which `isPlainDate` rejects.
- **Months clamp, and the zoned step is Temporal's `'compatible'`, `As of 2026-10`.**
  `addMonthsInZone` moves the LOCAL date by `addPlainMonths` and resolves the original wall time
  once, `{ gap: 'next', overlap: 'first' }` — forward by the gap, the earlier offset in an overlap.
  Not an option: a second rule is a second answer. `months === 0` returns a copy, because
  re-resolving an overlap's second pass would answer the first. A recurring date is computed from
  its anchor; a clamp does not compose (`months.test.ts` pins both). Its refusals carry the
  corrected call as their fix (`monthsInvalid`) — an out-of-range count names the furthest one
  that lands in 0000-9999.
- **The holiday `Set` is keyed on the LIST, in a `WeakMap`, and the list is FROZEN when it is
  built.** Keyed on the calendar, a replaced `holidays` would answer stale. An in-place edit would
  too, and detecting one is a pass over the list per lookup — the cost the set removes — so it is
  made impossible: after first use an edit throws `TypeError` at the line that tried it. The WeakMap
  is the bound. `holidays.test.ts` counts builds through a Proxy, so a lost memo is a failing number.
- **`plainDateRange` refuses a span over `MAX_PLAIN_DATE_RANGE_DAYS` (3660) before allocating**, and
  a reversed range rather than answering it empty. Each refusal is `X_SCHEDULE_INVALID` with its
  OWN fix, the corrected call (`rangeInvalid`), never `scheduleInvalid`'s generic field prose.
- Never add `86_400_000` to cross a day boundary — use `addDaysInZone` / `fromZoned`.
- Never take the clock from `Date.now()`; accept a `Clock` (`now(clock)`).
- Cron and schedules iterate the **local wall clock**, then convert once with `fromZoned`.
- `m` is minutes, `ms` is milliseconds. A bare number is not a duration.
- **`toMs`'s NUMBER arm is screened, `As of 2026-08-26`** — `finiteOption('toMs', 'duration', …)`.
  The string arm has always been total, because `parseDuration` refuses everything it cannot read;
  the number arm passed straight through, so `toMs(Number(process.env.TTL_MS))` on an unset
  variable answered `NaN` and every `wakeAt > now` built from it read false forever — a sleep that
  never ends and a timeout that never fires, with no error anywhere. `??` does not guard it: `NaN`
  is not nullish. `@ultimat3/notify`'s `toDurationMs` had screened its own copy of the body and
  this one had not, so one duration vocabulary gave two answers to one input (#372);
  `packages/notify/src/plan-bounds.test.ts` calls BOTH on the same inputs and is what keeps them
  from drifting apart again.
  **`finiteOption`, never `finiteCount`**: a duration here is legitimately NEGATIVE —
  `parseDuration` accepts a leading `-`, and `toSeconds(-3000)` is a tested `-3` — and legitimately
  fractional. A caller that needs whole non-negative milliseconds narrows on top; narrowing here
  breaks the signed-duration contract `toSeconds` is built on.
- **`toMs(duration, subject?, option?)` names the caller's knob in the refusal, `As of 2026-08-26`.**
  `pass a finite duration to toMs` names a function an app author reached THROUGH rather than
  wrote: `@ultimat3/testing`'s `clock.advance('3s')` hands its argument straight down, and so does
  any wrapper an app builds. The two names are the same two, in the same order, that
  `@ultimat3/jobs`' `finiteDurationMs` takes — one shape, not two. They are **optional** here and
  required there because this one is published API: making them required is `TS2554` at every
  existing call site in every app, a major for a better sentence. The defaults reproduce today's
  message byte for byte, so the only observable change is at a call site that supplies them.
  `toSeconds` threads them too and defaults its subject to **`toSeconds`**, not to the delegate.
- Tests must cover a spring-forward gap, a fall-back overlap and a non-hour offset zone.

## Commands

```
bun test ./packages/time/
bun run --filter @ultimat3/time typecheck
```
