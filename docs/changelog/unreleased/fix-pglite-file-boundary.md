### Fixed

- `@ultimat3/testing`: restoring the frozen clock at a test file boundary no longer sends idle embedded Postgres into a timer retry loop. The next file can keep using the same database.
