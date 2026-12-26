### Added

- `@ultimat3/testing`: `TEST_COUNTED_ENV` (`ULTIMATE_TEST_COUNTED`). `1` in the environment of a `bun test` says that whoever started it reads its counts; `x test` and `x verify` set it.

### Changed

- `@ultimat3/testing`: `bun test ./some.e2e.test.ts` is red when no test in that file could run for want of a browser: exit 1, `X_TEST_FIXTURE_UNAVAILABLE`, with the command that does run it, `bunx x test e2e --filter some.e2e.test.ts`. It exited 0 after testing nothing, and still does on Windows, where the command line of a run cannot be read. **A script or a CI job of yours that names e2e files to `bun test` turns red here**: run them with that command, or, if it reads the counts itself, set `ULTIMATE_TEST_COUNTED=1`. `x verify`, `x test`, a plain `bun test` and one over a directory go on reporting a skip (#1999).

### Fixed

- `@ultimat3/testing`: the name of a skipped `e2eTest` says the command that runs its file. It named `x e2e`, which does not exist (#1999).
- `@ultimat3/testing`: `session.requests()` and `session.sockets()` list a service worker's request once. It was there once for the browser and once more for every open tab of the origin, so two tabs made three lines of one request. A tab that closes while the worker is sending costs no line. A test that divided the count by two has to stop doing so. The wiki's Testing page says what the two logs hold and what they leave out (#1952).
