### Fixed

- `@ultimat3/query`: the typed client carries `null` and `[]`. An empty filter no longer answers every row.
- `@ultimat3/entity`: a filter value its column cannot hold matches no row instead of failing the query, and `contains` works on a column declared `.collate('C')`.
- `@ultimat3/entity`: `findById` in a long job no longer answers a row it read from an earlier page for the life of the attempt.
- `@ultimat3/entity`: the `fix:` of `X_ENTITY_STALE`, `X_STATE_CONFLICT` and the search-version refusal names a call the `db` handle has, and a `via` hop into an entity no tenant owns says which declaration is missing.
- `@ultimat3/db`: a pool that grows keeps the one it replaces until its work has finished, `reserve()` included, and no longer refuses a statement sent in the same turn.
- `@ultimat3/db`: a required column added to a table that holds rows is refused by table, column and SQLSTATE, with a `fix:` that runs.
- `@ultimat3/cache`: a tag bust that lands during `stack.write()` is no longer undone for the entry's whole lifetime.
- `@ultimat3/policy`: `X_PERMISSION_UNKNOWN` never suggests another resource's permission, and says when load order may be the reason.
- `@ultimat3/action`: a page POST binding coerces the values in its URL, so one-click unsubscribe with a numeric id works.
- `@ultimat3/action`: a streamed action is no longer cut while it is quiet under a short `requestTimeoutMs`.
- `@ultimat3/schema`: a generated sample for a date pattern is a day that exists.
- `@ultimat3/db`: the read-only SQL check reads a long run of name characters once.
