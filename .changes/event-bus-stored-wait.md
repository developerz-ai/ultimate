### Fixed

- `step.waitForEvent` (`@ultimat3/jobs`) on the in-memory event bus outside development and test is now refused with `X_DRIVER_UNAVAILABLE` (retryable) instead of parking silently to its 24 h timeout and resolving `undefined`, which a cross-process publisher can never reach through one process's heap. Waits under `isLocal()` and on a bus with `stored: true` still park and resolve as before.
