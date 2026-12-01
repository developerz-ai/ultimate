### Fixed

- `x db gen --merge-fork` replays the indexes a merged migration dropped, not only what it built (#1478): an index one forked branch dropped no longer survives in the repaired sidecar, so the next `x db gen` writes no migration dropping it again. An index the newest sidecar still records after another branch dropped it is reported by `X_MIGRATION_FORKED` as stale, in the new optional `MigrationFork.staleIndexes` (`ForkStaleIndex`, `@ultimat3/db/schema-dump`); one built again by a later `create index`, or rebuilt by its own migration's concurrent follow-up, is not.
