### Changed

- `@ultimat3/http`: a request that met a database it could not reach is answered 503 with `Retry-After`, `retry: "retryable"` and the code's own title. It was a 500 "unhandled server error" with `retry: "terminal"`, so clients and agents gave up on an outage of seconds. This holds where the connection was never opened (`X_DB_UNAVAILABLE`), for a pool that had none to give within `acquireTimeoutMs` and a server that has none left (`53300`, both `X_DB_POOL_EXHAUSTED`), for a server that refuses connections while it starts (`57P03`), and for any loss of the database while the session, the token of an MCP call or a rate limit was looked up. A statement of a policy or a handler that may have been sent and got no answer stays a 500, since it may have run. So do one that ran the server out of memory (`53200`) and a missing `DATABASE_URL`.
- An app with its own page for 500 at `apps/web/site/errors/500.html` wants one at `errors/503.html` too, or a visitor sees the framework's page during an outage.

### Added

- The fix of such an answer says what the caller can do: "nothing ran: send the same request again in 5 s" where the outage was met in one of those look-ups, and otherwise to send it again and to look first at what it has already done. The delay is 1 s where no connection was free, and 5 s where the database was away. A failed MCP tool call says the same.
- `@ultimat3/db`: an error that is an outage carries `meta.unsent`. `true` means that its statement never left, with `retry: 'retryable'` and `meta.retryAfterSeconds` beside it. `false` means that nobody knows whether it arrived, so it may have run. Jobs keep their own backoff.
- `@ultimat3/http`: `metBeforeWork(error)` notes that the request in scope met this error before its work began, for a surface of your own, and `outageFix(error)` is the line its caller is told.
