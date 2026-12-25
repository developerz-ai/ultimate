# Timezones and dates

Store UTC. Format at the edge with `Intl.DateTimeFormat` and an **explicit IANA `timeZone`**.

A `Intl.DateTimeFormat` or `toLocaleString` call with no `timeZone` option is a lint failure and fails `x verify` (check 2). It silently uses the process `TZ`, which in a container is `UTC` and in a laptop is not — the same code renders two different days depending on where it runs.

## Storage

| Rule | Detail |
|---|---|
| Column type | `timestamptz`, always. `timestamp` (without zone) is a build error in a generated migration |
| Stored value | the UTC instant. Postgres normalizes on write; the session `TimeZone` is `UTC` on every role |
| Never stored | a formatted string, a local wall-clock time, or an offset in a separate column |
| Date-only values | `date` column for a true civil date (birthday, invoice date). A `date` has no instant and is never converted |
| Wall-clock intent | when a user means "9am in their city", store `timestamptz` **plus** the IANA zone in its own `text` column. An offset (`+02:00`) is not a zone — it does not survive DST |
| Zone strings | IANA identifiers only: `Europe/Berlin`, `America/Sao_Paulo`. Never `CET`, never `GMT+2`, never `PST` |

## The actor's zone

```ts
import { currentTimeZone } from '@ultimat3/time';
```

`resolveTimeZone` reads, first valid IANA name wins, canonicalized; an invalid one is skipped, never thrown. As of 2026-11:

| Source | Precedence |
|---|---|
| the member's saved zone (`actor.tz`) | 1 — what a person chose |
| `x_timezone` cookie, written by a zone picker | 2 — chosen |
| `?tz=Europe/Berlin` | 3 — share links, email previews |
| `x-timezone` header, sent by a client from `Intl` | 4 — what the browser is installed as |
| `x_timezone_detected` cookie, written by the zone script under `time.detect` | 5 — a guess, never written over a pick |
| `configureTime({ defaultZone })` | 6 — `UTC` unless the app says otherwise |
| Process `TZ` | never |

### Detecting a new visitor's zone

A document navigation sends no `x-timezone`, so a new visitor's server-rendered `app/` pages render in the default zone. `time: { detect: true }` in `app.config.ts` (off by default: it writes a cookie) puts a 153 B inline script on every `app/` document — never on `site/` — that writes `x_timezone_detected` from `Intl.DateTimeFormat().resolvedOptions().timeZone`. The first paint stays the default; every page after it is in the visitor's zone. The script is admitted by its own CSP hash, and it never touches the chosen `x_timezone` cookie.

```ts
import { defineConfig } from '@ultimat3/core';

export const config = defineConfig({ name: 'my-app', time: { detect: true } });
```

The zone rides the ALS request context alongside the locale: `currentTimeZone()` and `currentLocale()` (`@ultimat3/i18n`) read them, and every `format*` helper takes both as `{ locale, zone }`. Jobs and scheduled tasks carry the enqueueing actor's zone in the payload — a worker has no request and must not invent one.

## Formatting

| Helper | Output | Notes |
|---|---|---|
| `formatDate(instant, { locale, zone })` | `26 Jul 2026` in that zone and locale | `Intl.DateTimeFormat`, `dateStyle: 'medium'` by default |
| `formatTime(instant, { locale, zone })` | `14:30` | 12/24h from the locale, never hardcoded |
| `formatDateTime(instant, { locale, zone })` | date + time | one formatter, cached per (locale, zone, style) |
| `formatRelative(instant, { locale, zone, now })` | `3 days ago` | `Intl.RelativeTimeFormat`; `now` is the caller's, `now()` in a page, so a test's frozen clock decides it. From a day apart it reads the **calendar in the zone**, so it takes `zone` like every other formatter: 47 hours ahead across two midnights is `in 2 days`, 1 to 31 January is `in 4 weeks`. `next month`, `last year` and `next week` are said only where the calendar agrees, else the number: `in 1 month` ([the rule for each unit](https://github.com/developerz-ai/ultimate/blob/main/packages/time/README.md)). `As of 2026-12-24` |
| `formatRange(a, b, { locale, zone })` | `Jul 24 – 26, 2026` | `formatRange` on the native formatter, so the collapse rules are CLDR's |
| `zoneAbbrev(zone, instant, locale, 'long')` | `Central European Summer Time` | the name depends on the date, so it takes the instant; `'short'` (the default) is `CEST` in `en-GB`, `GMT+2` in `en-US` |
| `toZoned(instant, zone)` | `{ year, month, day, hour, … }` | for arithmetic that must respect civil calendars |

All of them pass `timeZone` explicitly to `Intl`. There is no ambient default and no variant that omits the zone.

### Pickers

`As of 2026-11`. A calendar date the user picks is a `PlainDate` — `DatePicker`, `DateRangePicker`
and `Calendar` take and post `YYYY-MM-DD` and know no zone. Month and weekday names are
`Intl.DateTimeFormat` with `timeZone: 'UTC'` on the plain date's UTC midnight, which names the date
and never shifts it; the week starts on the locale's day (`Intl.Locale#getWeekInfo`). A *window* is
instants: `timeRangeUrl(url, { presets, default, timeZone, now })` reads a custom `from`/`to` as
wall-clock time in `timeZone` (a spring-forward gap resolves forward); `href({ from, to })` writes
`:ss` when an instant has seconds and writes the end so it reads back at or after the instant
asked for, so a window touching a fall-back hour reads back as one containing the window given,
never `invalid` or an hour early (`As of 2026-11-19`). Every list cursor on the page, a namespaced
one (`runs.after`) included, is dropped when the window changes. And `TimeRangePicker` requires
the same `timeZone` as a prop — omitting it is a type error. "Today" is the caller's: pass `month`
(or `now`) computed with `plainDateIn(now(), actor.tz)`; with none, `Calendar` opens on today in
`useUi().timeZone`, the request's zone, never the device's.

## Common mistakes

| Mistake | What breaks | Fix |
|---|---|---|
| `new Date().toLocaleDateString()` | uses process `TZ`; wrong day for half your users | `formatDate(instant, { locale, zone })` |
| `Intl.DateTimeFormat(locale)` with no `timeZone` | same, and lint-failing | pass `timeZone` or use a helper |
| `timestamp` column | the offset is lost on write; two writers disagree | `timestamptz` |
| Storing `+02:00` as "the zone" | breaks at the next DST transition | store the IANA zone |
| `Date.now()` in a test assertion | flake | `clock.advance('3d')` and assert on the frozen instant |
| `setHours(0, 0, 0, 0)` for "start of day" | midnight in the server's zone, not the user's | `startOfDay(instant, zone)` |
| Adding `24 * 60 * 60 * 1000` for "tomorrow" | wrong on the 23h and 25h DST days | add one **calendar** day in the zone |
| `date` column read as an instant | shifts by a day west of UTC | `date` columns are civil dates; never convert |
| Formatting in a service or repo | untestable, unlocalizable | format in the route/component only |
| `date.setMonth(date.getMonth() + 1)` | Jan 31 + 1 rolls into March | `addMonthsInZone(at, 1, zone)` or `addPlainMonths(date, 1)` — [Month arithmetic](#month-arithmetic) |

## Month arithmetic

A month has no fixed length, so both helpers clamp the day to the target month's last day.

| Function | Answers |
|---|---|
| `addPlainMonths(date, months)` | a `PlainDate`: `2026-01-31` + 1 → `2026-02-28`; `2024-01-31` + 1 → `2024-02-29`; negative counts go back. A non-integer count or a year outside `0000`–`9999` is `X_SCHEDULE_INVALID` |
| `addMonthsInZone(at, months, timeZone)` | an `Instant` at the same **local** wall-clock time `months` calendar months away; `timeZone` is required. A wall time that does not exist moves forward by the gap; one that exists twice takes the earlier instant |
| `plainDateRange(start, end, { exclusive?, stepDays? })` | a frozen array of `PlainDate`s, `[start, end]` by default; a span over `MAX_PLAIN_DATE_RANGE_DAYS` (3660) is `X_SCHEDULE_INVALID` |

**Compute a recurring date from its anchor, never by chaining.** A clamp does not compose:
`2026-01-31` + 1 + 1 is `2026-03-28`, `2026-01-31` + 2 is `2026-03-31`.

```ts
import { addMonthsInZone, fromIso } from '@ultimat3/time';

const anchor = fromIso('2026-01-31T00:00:00-05:00');
const renewal = (n: number) => addMonthsInZone(anchor, n, 'America/Bogota');
// renewal(1): Feb 28 00:00, renewal(2): Mar 31 00:00 — never stuck on the 28th
```

Full rules: [`packages/time/README.md`](https://github.com/developerz-ai/ultimate/blob/main/packages/time/README.md#months-clamp).

## Duration strings

One notation for every "how long" field.

| String | Means | Used by |
|---|---|---|
| `'30s'` | 30 seconds | cache TTL, retry backoff floor |
| `'15m'` | 15 minutes | `step.sleep`, live-query reconnect window |
| `'6h'` | 6 hours | ISR revalidate TTL |
| `'3d'` | 3 days | `step.sleep`, semantic cache `ttl` |
| `'7d'` | 7 days | LLM semantic cache default |

Parsed once into milliseconds. A bare number is a type error — the unit must be in the string. See [Caching and invalidation](Caching-And-Invalidation) and [Jobs and workflows](Jobs-And-Workflows).

## Scheduled tasks

`tz` is required on every `task` and must be an explicit IANA zone. There is no default.

```ts
// task (cron)
import { type JobHandle, task } from '@ultimat3/jobs';

declare const sendDigest: JobHandle<Record<string, never>>;

export const nightlyDigest = task({
  cron: '0 3 * * *',
  tz: 'UTC',
  enqueue: () => [[sendDigest, {}]],
});
```

| Concern | Rule |
|---|---|
| Missing `tz` | type error, then `X_CONFIG_INVALID` at boot if bypassed |
| `'UTC'` | correct for machine work: digests, compaction, exports |
| A civil zone | correct for user-facing schedules: "9am local" is `tz: 'Europe/Berlin'`, not `'0 7 * * *'` in UTC |
| Leader election | one `scheduler` role, holding an expiring lease row in `x_scheduler_leader` — never an advisory lock. A task fires once per cluster, not once per pod |
| Catch-up | a missed window is logged and skipped, never replayed silently |

See [Scheduled tasks](Scheduled-Tasks).

### DST-crossing recurrence

| Case | Behavior |
|---|---|
| Spring forward, `0 2 * * *` in a zone that skips 02:00 | fires at the zone's next valid instant that day (03:00) — shifted, never skipped |
| Fall back, `0 2 * * *` in a zone that repeats 02:00 | a fixed time fires **once**, on the first pass |
| Fall back, `*/5 * * * *` or `0 * * * *` — the minute or hour field is `*` or `*/n` | an interval runs through **both** passes of the repeated hour: it is real elapsed time, and no hour of the night is dark |
| `step.sleep('1d')` across a transition | sleeps 24h of elapsed time, not one calendar day. For calendar semantics, sleep the difference: `step.sleep('until-tomorrow', differenceMs(now(), addDaysInZone(now(), 1, zone)))` |
| Monthly on the 31st | months without a 31st are skipped, not clamped to the 30th. Use `'0 3 28 * *'` if you need every month |

Cron is a civil-calendar schedule; sleeps are elapsed time. Mixing them is where "the job ran twice in November" comes from.

## Tests

| Control | Behavior |
|---|---|
| Frozen clock | time starts at `2026-01-01T00:00:00.000Z` (`DEFAULT_NOW`), does not advance on its own |
| `clock.advance('3d')` | moves it, and makes a `step.sleep` due. It fires no cron: a task test reads `task.entries(occurrenceMs)` ([Scheduled tasks](Scheduled-Tasks#testing)) |
| Fixed zone | `UTC` unless a test declares otherwise |
| Fixed locale | `en-US` unless a test declares otherwise |
| tz-dependent bugs | fail deterministically — declare a zone in the test and the bug reproduces every run |
| Wall clock | never asserted on. `Date.now()` in an expectation is a rejected PR |

Declare a zone when the behavior is the point:

```ts
import { expect, test } from '@ultimat3/testing';

declare const org: { readonly id: string };
declare function digestWindow(org: { readonly id: string }, zone: string): { readonly label: string };

test('digest window respects the org zone', async ({ clock }) => {
  clock.advance('1d');
  const window = digestWindow(org, 'Europe/Berlin');
  expect(window.label).toBe('Jan 2, 2026');    // the frozen clock starts at 2026-01-01T00:00Z
});
```

See [Testing](Testing).

## Rules

- `timestamptz` for instants, `date` for civil dates. Nothing else.
- Never format without an explicit IANA `timeZone`.
- Never read the process `TZ`. Roles run with `TZ=UTC` and it is not an input.
- Zone comes from the actor; a worker gets it from the job payload.
- Format at the edge only — routes and components, never services or repos.
- Durations are strings with units.
- `tz` on a `task` is explicit and required.
- Advance the frozen clock; never sleep in a test.
