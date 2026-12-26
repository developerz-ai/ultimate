### Fixed

- `x verify merge --json` of a split `unit` step has the coverage of all its shards in
  `data.coverage.unit` (`lines`, `funcs`, `files`). It was only in the step's `output`.
- `x verify merge` gives and judges no coverage when it refuses the split: a `unit` shard that never
  arrived, one file in two shards, two corpora. The gap is a finding (`X_VERIFY_MERGE_INCOMPLETE`);
  the number of such a set says nothing about the tests.
