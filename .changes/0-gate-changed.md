### Changed

- `@ultimat3/cli`: a test run that ended before it finished (a `process.exit(0)` in a test) is red, `X_TEST_FAILED`, and names the files that never ran.
- `@ultimat3/testing`: `evalTest` is red when it has no cases, its threshold is not a number, or a score is not one, and `toEmitSteps` refuses a step name taken twice or reserved.
- `@ultimat3/cli`: `x verify` says what it used to drop: exercise warnings, evals no test scores, `test.only`, test files with no test, a contract break already committed on the branch, and the files `--changed` left out. A green run's last line counts them.
