### Changed

- `@ultimat3/db`: where a migration gives a unique index that foreign keys use another shape under the same name, `x db gen` now builds the new one as `<name>_next_<hash of its definition>` instead of `<name>_next`. Migrations already on disk run as they are.

### Fixed

- `@ultimat3/db`: `client.listen` hears again when the server vanished without a word while one more channel was being subscribed. The old sessions never ended, so nothing was dialled until the kernel gave the connection up, which takes minutes. They now have one second to end, then the pool is replaced and every channel is dialled on the new one (`db.listen.connection_left`, at warn). Measured with one connection cut silently: no notification in 40 s before, the next one after 11 s now. What the old connection still brings if it comes back is not delivered a second time, and nothing is delivered after `unlisten()` was called. A silent connection is still noticed only once the client loses another one or a statement goes unanswered.
- `@ultimat3/db`: `unlisten()` waits at most one second for a connection that no longer answers.
- `@ultimat3/db`: a `LISTEN` check still under way when the pool was replaced, or the client closed and used again, no longer ends the new subscriptions.
- `@ultimat3/db`: a task that outlives the nested `withTransaction` it began in and opens another from there has its `onCommit` effects run with the outer COMMIT. They were dropped when the scope it began in had rolled back, though the rows were written. Two such scopes at once also destroyed each other's savepoints and lost the whole transaction. A single statement such a task sends is as before: it lands in the outer transaction.
- `@ultimat3/db`: a nested `withTransaction` still running when the outer one commits runs its `onCommit` effects and not its undos, because that COMMIT kept its rows. It did the opposite.
- `@ultimat3/db`: with row security on, a process that only reads and stands whole on a demoted primary follows its address to the new one. It dials one connection to ask, at most every 30 s. Reads that do not use the connections kept for row security still tell nothing, so such a process without row security reads old rows until it writes once.
- `@ultimat3/db`: replacing a unique index under foreign keys validates only the keys it moved. A key somebody left `not valid` on the same columns was scanned and, where its rows passed, validated. A step that failed between the two and runs again still tries all of them.
- `@ultimat3/db`: an index that already has the temporary name, made by hand or left by a deleted migration, is no longer taken for the new one.
- `@ultimat3/entity`: the memory driver compares and orders `bytes()` by content, as Postgres does, in filters, lists, ranges and `via`/`none` hops. It compared by identity, so an equal value was not found.
- `@ultimat3/entity`: on the memory driver, a transaction or a lock opened by a task that outlived its nested transaction belongs to the one around it. Its effects were dropped, and a key it took was held for good.
- `@ultimat3/entity`: `aggregateBy` on the memory driver refuses an operand no column of its kind can be compared with even when no row matches, as Postgres does.
- `@ultimat3/entity`: with a repository that has no `aggregateBy`, `countDistinct` counts up to 1,000 values beside a `NULL`, and the ceiling of 32 measures covers the whole call.
- `@ultimat3/entity`: `series` on Postgres refuses too many buckets before it reads a sum, so both drivers raise the same error.
- `@ultimat3/entity`: a missing list, a `null` measure or a hole in a list from untyped code is refused by name in `aggregate`, `aggregateBy` and `andWhereNode`, not with a `TypeError`.
