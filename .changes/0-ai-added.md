### Added

- `@ultimat3/ai`: a provider's `Retry-After` is waited inside the caller's deadline. When it does not fit, the next provider or model is asked at once, and the error carries `meta.retryAfterSeconds`.
