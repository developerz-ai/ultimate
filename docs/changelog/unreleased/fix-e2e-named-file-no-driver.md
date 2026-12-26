### Fixed

- `@ultimat3/testing`, `@ultimat3/cli`: a driverless `.e2e.test.ts` file named directly in `bun test` fails with `bunx x test e2e --filter <file>` as the command to use. Bun discovery still skips driverless cases. Optional browserless e2e passes in `x test` and `x verify` report skipped, not passed; required `x verify` e2e steps still fail when no tests run.
