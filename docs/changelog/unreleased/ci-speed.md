### Added

- `@ultimat3/cli`: `x ci tested` reuses a pull request's green run also when the branch was behind its base. A pull request's run tests the merge, and the command compared the head's tree. A workflow says which tree it tested with an artifact named `tested-tree-<git rev-parse 'HEAD^{tree}'>`; a run without one is read by its head, as before. One with more than 100 artifacts gets a full run.

### Fixed

- `@ultimat3/cli`: `x ci tested` no longer answers `tested: true` for a run that says it tested another tree, though the head's tree is the pushed one: the base of that run held a change that was reverted before the merge.
