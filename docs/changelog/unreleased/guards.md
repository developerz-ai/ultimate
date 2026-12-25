### Added

- `@ultimat3/cli`: the shipped guard `frozen-clock-limit`. `expect(Date.now() - started).toBeLessThan(2_000)` in a test can never fail: the test preload freezes `Date`, so the difference is 0 however long the work took. Each such limit is listed on `boundaries` as `X_FROZEN_CLOCK_LIMIT`, and so is the same difference in an error message. Read both ends from `performance.now()`, which keeps running; for time the test decides, `advanceClock(ms)` and an exact value. A file that calls `realClock()` is left alone. It warns in an existing app and fails the gate in a new one (#1973).

### Fixed

- `@ultimat3/cli`: the shipped guards `fixture-in-image` and `image-excluded-import` read the ignore file of the Dockerfile your app builds from. They read `docker/Dockerfile.dockerignore` whatever the app built, so one that builds `deploy/web.Dockerfile` was warned about files its image does not hold. The Dockerfile is the one a workflow, a compose file, `package.json` or a script names, else the only one there is; one without an ignore file of its own is judged by the root `.dockerignore`, as Docker does. Where neither settles it, the warning ends on the file it read and why (#1978).
