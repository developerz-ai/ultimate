### Fixed

- `@ultimat3/http`: HTTP 503 refusals marked with `routineRefusal()` and a valid `meta.retryAfterSeconds` now log at `warn` instead of `error`. Other 5xx failures remain at `error`; response status and problem body are unchanged. Retry delays are read once for logging and headers; values that would emit exponent notation are omitted.
