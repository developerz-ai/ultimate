### Fixed

- `@ultimat3/http`: HTTP 503 refusals marked with `routineRefusal()` and a valid `meta.retryAfterSeconds` now log at `warn` instead of `error`. Other 5xx failures remain at `error`; response status, problem body and `Retry-After` are unchanged.
