# Unreleased

### Changed

- `@ultimat3/db`, `@ultimat3/cli`: a migration's `.snapshot.json` holds only the tables its migration changed, and names the migration it was generated after. It held the whole schema: in an app with 11,000 lines of it, one new column now takes 135. Files on disk stay valid, and the first new one goes on from the last of them with nothing to run. `x db gen --merge-fork` changes two lines of it, as a rule. An older snapshot edited by hand is named now, by `drift`, `x db gen` and `x doctor`: `X_MIGRATION_SNAPSHOT_EDITED`. A tool of your own that reads these files takes the whole schema from `readMigrations()` or `snapshotStates()`. An older release takes a new file for a missing one (`X_MIGRATION_SNAPSHOT_MISSING`) and offers to delete the migration: run `bun install` after merging the upgrade, and delete nothing. The file's first line, `"needs"`, says so too. A branch still on the older release writes whole files, which stay valid (#1937).
