### Changed

- `@ultimat3/http`: a request that met a database it could not reach is answered 503 with `Retry-After`, `retry: "retryable"` and the code's own title. It was a 500 "unhandled server error" with `retry: "terminal"`, so clients and agents gave up on an outage of seconds. This holds where the connection was never opened (`X_DB_UNAVAILABLE`), for `X_DB_POOL_EXHAUSTED`, for a server that refuses connections while it starts (`57P03`), and for any loss of the database before the handler or the MCP call began. A statement of the handler that was sent and got no answer stays a 500, since it may have run, and so does a missing `DATABASE_URL`.
- An app with its own page for 500 at `apps/web/site/errors/500.html` wants one at `errors/503.html` too, or a visitor sees the framework's page during an outage.

### Added

- The fix of such an answer says what the caller can do: "nothing ran: send the same request again in 5 s" where the outage was met before the handler or the MCP call began, and otherwise to send it again and to look first at what it has already done. A failed MCP tool call says the same.
- `@ultimat3/db`: an error that is an outage carries `meta.unsent`. `true` means that its statement never left, with `retry: 'retryable'` and `meta.retryAfterSeconds` beside it. `false` means that it was sent and may have run. Jobs keep their own backoff.
- `@ultimat3/http`: `metBeforeWork(error)` marks an error as met before the work began, for a surface of your own, and `outageFix(error)` is the line its caller is told.
