### Fixed

- `postgresAuthAdapter`'s `findUserById` (`@ultimat3/auth`) answers `null`, with no statement, for a string the `uuid` type refuses, as `memoryAuthAdapter` does, where it was a failed cast. So `findUsersByIds(adapter, ids)` over an adapter without the batch member reads a batch holding such an id as the one-statement batch does: that id absent, the stored users returned.
