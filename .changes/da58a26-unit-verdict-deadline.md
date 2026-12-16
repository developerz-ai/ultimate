### Fixed

- `x verify --only unit --json` now emits a bounded verdict when `performance.now()` is pinned or the heavy-wait credit is large, instead of heartbeats without a verdict; a cold pace probe can no longer stretch a step deadline past a finite timer.
