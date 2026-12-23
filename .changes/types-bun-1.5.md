### Fixed

- `@ultimat3/core`: a fresh install typechecks again. The scaffold's `^1.4.0` for `@types/bun` admits 1.5.0 (2026-12-19), which types the exit code of a killed `Bun.spawnSync` as `null`, so every new app was red on the framework's own source. A killed `icacls` run is now reported as exit -1.
