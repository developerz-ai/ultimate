### Changed

- `@ultimat3/testing`: two conformance checks ask more, as a test warning until the next major, for an adapter
  of your own. `cacheTierConformance` reads the long entry from another request as well, so a tier that let it
  go with the short one, behind a memo of the request, is told. `transportConformance` renews a member late in
  its life: a bus whose `shared.touch` answers `true` and leaves the old deadline passed before.

### Fixed

- `@ultimat3/testing`: a mocked `fetch(request, { signal: undefined })` keeps the signal of the `Request`, as
  the real one does. A wrapper that hands on `options.signal` lost it, so a call that was already aborted was
  answered, and took an answer from a list. `signal: null` still means none.
