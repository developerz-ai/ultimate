### Fixed

- `@ultimat3/cli`: an app's own queue driver whose `close()` rejects no longer leaves the database pools open. Every step of the stop runs, the first rejection is still the answer, and each later one is logged as `queue.release.failed`.
