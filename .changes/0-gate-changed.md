### Changed

- `@ultimat3/cli`: a test run that ended before it finished (a `process.exit(0)` in a test) says so in every suite and in `x test`: a warning naming where it stopped, the files that never ran and the fix, and a last line that opens with how many. `steps[].neverRan` carries the number. Red from the next major; `ULTIMATE_TEST_PROOF=strict` makes it red now.
- `@ultimat3/testing`: a `test warning` for an `evalTest` with no cases, a threshold that is not a number or a score that is not one, and for a step name `toEmitSteps` took twice or that is reserved. Red from the next major, or now under `ULTIMATE_TEST_PROOF=strict`.
- `@ultimat3/cli`: `x verify` says what it used to drop: exercise warnings, evals no test scores, `test.only`, test files with no test, a contract break already committed on the branch, and the files `--changed` left out. A green run's last line counts them.
