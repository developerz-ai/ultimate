### Fixed

- `@ultimat3/http`: `postgresRateLimitStore`, the shared store the boot installs, cancels a statement that it gives up after its deadline (250 ms). The statement was left running and kept its connection, so behind a lock on the counter table a few requests emptied the pool and the app's own statements answered `X_DB_POOL_EXHAUSTED`.

### Added

- `@ultimat3/db`: a statement may carry a `signal` of its own (`SqlFragment.signal`). When it fires, a statement sent with `query`, `one` or `execute` on a pool is cancelled at the server, a write too, or leaves the queue for a connection unsent. A reserved connection and `copyIn` do not hear it.
- `@ultimat3/core`: `PgExecutor.query()` takes `{ signal }` as a third argument, and `dbExecutor()` hands it on. An executor of your own that ignores it works as before.
