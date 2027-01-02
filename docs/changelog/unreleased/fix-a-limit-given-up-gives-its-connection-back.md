### Fixed

- `@ultimat3/http`: the shared rate-limit store cancels a statement that it gives up after its deadline (250 ms). The statement was left running and kept its connection, so behind a lock on the counter table a few requests emptied the pool and the app's own statements answered `X_DB_POOL_EXHAUSTED`.

### Added

- `@ultimat3/db`: a statement may carry a `signal` of its own (`SqlFragment.signal`). When it fires, a pooled statement is cancelled at the server, a write too, or leaves the queue for a connection unsent. On a reserved connection it is not heard.
- `@ultimat3/core`: `PgExecutor.query()` takes `{ signal }` as a third argument, and `dbExecutor()` hands it on. An executor of your own that ignores it works as before.
