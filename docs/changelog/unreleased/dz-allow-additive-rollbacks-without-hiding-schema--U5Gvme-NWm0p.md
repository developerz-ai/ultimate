### Fixed

- `ROLE=migrate` now accepts a ledger-approved rollback over additive migrations, allowing extra tables and columns that older inserts can omit while still rejecting missing or incompatible schema required by the older build.
