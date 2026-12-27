### Added

- `@ultimat3/entity`: a seed's `upsert` whose `by` holds a `null` says so when two live rows hold that key, a soft-deleted one aside: `entity.seed.two_rows` in the log names both and prints the call that removes the one that is not kept up to date. Where the lowest id is a soft-deleted row, the seed leaves every row of the key alone and says nothing, as before. The one with the lowest id was kept, without a word; 34.0.0 refuses such a seed.
