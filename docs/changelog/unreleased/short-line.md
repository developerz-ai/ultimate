### Added

- `@ultimat3/cli`: `x heavy run --short -- <command…>`, a line of its own for work under 60 seconds. `x heavy run` is the queue all heavy runs on one machine wait in, so that together they fit its memory. A check of a few seconds no longer waits minutes behind a gate, and no number of checks makes a gate wait longer for its place: 2,496 MB of the capacity belong to the short line and the rest to the main one, on every machine with 8,320 MB or more to give out. With less, and on CI, `--short` is an ordinary run with no limit. The CPU is still shared. A run still going after 60 seconds is stopped with everything it started, and answers `X_HEAVY_NOT_SHORT` with the same line without `--short` to run instead (#1948).
- `@ultimat3/cli`: `x heavy status` shows both lines and how long the oldest waiter of each has stood there; in `--json`, `data.oldestWaitMs` and `data.short` (#1948).

### Changed

- `@ultimat3/cli`: where the short line exists, `data.capacityMb` of `x heavy status --json` is what the main line gives out: 2,496 MB less than before (#1948).

### Fixed

- `@ultimat3/cli`: a wall clock set back no longer lets a new run pass those already waiting in that queue.
- `@ultimat3/cli`: `x verify`'s typecheck of an app reserves 2,432 MB in that queue, not 768. Read again on the reference app it takes 2,383 MB from cold, so on a small machine it ran beside a test batch it did not fit with. The `lint` step reserves 2,624 MB, not 2,112: `biome check .` takes 2,564 MB on the framework's own tree.
- `@ultimat3/cli`: `x heavy status` no longer names a waiting run among the processes of a reservation.
