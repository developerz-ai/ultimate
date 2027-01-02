### Added

- `@ultimat3/entity`: `db.<table>.holdKey(key, { shared: true })` and `holdKeys(keys, { shared: true })` hold a key beside every other transaction that holds it shared; one that wants it alone, `holdKey(key)` or `lockKey(key, fn)`, waits until all of them have ended. For the many that rely on what a key guards, next to the one that changes it. It is the same key, of the same table and tenant. Postgres and the memory driver let waiters in by the same order, and the embedded database runs one transaction at a time. This retires the workaround `advisory-shared-lock-by-hand`: `x doctor` names a `pg_advisory_xact_lock_shared` written by hand. Move both sides to the handle in one change, or they no longer meet.

### Changed

- `@ultimat3/db`: with row security on, the text of a statement is read once for what could change its session and for the tables it names, and no longer on every send: about 130 µs of processor time less for a read of 18 columns, and 35 to 60 µs less for one in a transaction. In an app under load that reading was 9 % of the main thread. Who sends the text, and what the catalog says now, is still asked each time.
