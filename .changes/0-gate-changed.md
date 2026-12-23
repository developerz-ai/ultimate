### Changed

- `@ultimat3/cli`: a test run that ended before it finished (a `process.exit(0)` in a test) is red, `X_TEST_FAILED`, and names the files that never ran.
- `@ultimat3/testing`: `evalTest` is red when it has no cases, its threshold is not a number, or a score is not one.
