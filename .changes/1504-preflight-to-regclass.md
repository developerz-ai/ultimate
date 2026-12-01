### Fixed

- The replicator's preflight resolves entity names with `to_regclass`, so an entity whose table is not migrated yet reaches the CREATE or ALTER failure that names the statement, not a raw `regclass` cast error. A foreign-table partition below an entity is told apart from an UNLOGGED one: its fix asks for a reviewed replacement partition and never `SET LOGGED`, which Postgres refuses for it; no `DROP` is issued, which would leave the range with no partition.
