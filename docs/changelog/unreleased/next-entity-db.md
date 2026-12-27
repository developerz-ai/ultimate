### Added

- `@ultimat3/entity`: a seed's `upsert` whose `by` holds a `null` says so when two rows hold that key: `entity.seed.two_rows` in the log names both and prints the call that removes the one that is not kept up to date. The one with the lowest id was kept, without a word; 34.0.0 refuses such a seed.
