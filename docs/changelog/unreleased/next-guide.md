### Fixed

- `@ultimat3/cli`: `x upgrade` and `x doctor` name a workflow whose `git fetch` brings a tag and nothing else (`git fetch origin tag v1`): `contract-diff` has no commit to compare with there either. A fetch with a branch beside the tag, one that names no ref, and one that stores the tag as a branch still count as bringing one.
