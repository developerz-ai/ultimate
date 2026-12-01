### Fixed

- The `@ultimat3/testing` preload clears `@ultimat3/http`'s refusal-log window at each test file boundary, as it resets the rate-limit store. A 4xx logged at `info` is `debug` for the same route and code for a minute after, and that window is one process', so a file asserting a refusal's `info` line went red whenever an earlier file on the same worker met that refusal first, and passed alone. The reset is `resetRefusalLog`, now on `@ultimat3/http/adapter`.
