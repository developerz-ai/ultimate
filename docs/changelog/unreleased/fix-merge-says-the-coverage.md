### Fixed

- `x verify merge --json` has the coverage in `data.coverage.unit` (`lines`, `funcs`, `files`), as a
  run that was not split. It was only in the step's `output`.
- `x verify merge` no longer blames the coverage when a `unit` shard never arrived. The missing shard
  is the finding (`X_VERIFY_MERGE_INCOMPLETE`); the number of the other shards says nothing.
