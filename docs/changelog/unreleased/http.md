### Highlights

- **A refusal you mean is no longer an error.** Throw `routineRefusal(error)` where your app answers 503 with a delay,
  because a breaker is open for example: the line is `warn`, the error monitor is not told, and the same
  `Idempotency-Key` sent again after `Retry-After` runs.
  [A refusal on purpose](https://github.com/developerz-ai/ultimate/wiki/Actions#a-refusal-on-purpose-routinerefusal)

### Added

- `@ultimat3/http`: exports `routineRefusal`, `isRefusedForNow` and `errorLogLevel`. A 503 that carries
  `meta.retryAfterSeconds` and is marked with the first is logged at `warn` and counted in `http_refusals_total`. Every
  other 5xx stays an `error` line and a monitor event.

- `@ultimat3/query`: a live query, or the `scoped()` policy it is read under, that compares a text column with `gt`,
  `gte`, `lt` or `lte` logs `query.live.range_collation` once, with the edit. Postgres orders text by the column's
  collation and a live change is judged by code point, so a changed row could be shown that the next read leaves out.
  Nothing is refused.
  [Live queries](https://github.com/developerz-ai/ultimate/wiki/Queries-And-Live-Queries)

### Fixed

- `@ultimat3/action`: a marked refusal that names when to come back is not kept as the outcome of its `Idempotency-Key`.
  A client that waited as it was told, with the same key, was answered the old 503 for 24 hours.
- `@ultimat3/cache`: with several servers over one Redis, a cached query that asks another cached one no longer keeps the
  old rows when it is filled while a write is clearing the inner entry. An entry that a bust has begun to clear is a miss
  from that moment, whatever tags the read names, at no extra round trip where it names the entry's own.
  [Caching](https://github.com/developerz-ai/ultimate/wiki/Caching-And-Invalidation)
- `@ultimat3/cache`: a value whose fill lost the race with a write is not picked up by another server in the moment before
  it is withdrawn. That server kept it in its own memory for the whole `ttlMs`.
- `@ultimat3/cache`: a Redis that is reachable and answers nothing no longer holds an action whose write has committed.
  Telling the other servers is given up after one second and sent again once Redis answers.
- `@ultimat3/cache`: `lruTier({ maxBytes })` counts what holding the entries costs, not their text alone. A cache full of
  tiny answers ("no such row") took over a gigabyte under the default 64 MiB; it takes about 90 MiB now, and holds
  roughly 60,000 to 115,000 such entries. Raise `maxBytes` in `runtime.ts` if you want more. An entry whose
  tags alone take more than that (about 1,700 row tags where `maxBytes` is 1 MiB) is refused with
  `X_CACHE_TOO_LARGE`, where it would have emptied the cache.
