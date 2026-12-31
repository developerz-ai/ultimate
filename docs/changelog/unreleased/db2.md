### Security

- `@ultimat3/storage`: an object on S3 is read as it is stored. Whoever holds an upload URL chooses its `Content-Encoding`, and a file of 193 bytes sent as `br` was inflated to 128 MB in the server that read it, past `maxGetBytes` and also while an upload was being promoted. An object that another tool stored as gzip now reads as gzip: call `Bun.gunzipSync(bytes)` on it. See [Storage and uploads](https://github.com/developerz-ai/ultimate/wiki/Storage-And-Uploads).
- `@ultimat3/storage`: a ZIP archive no longer passes as `application/pdf`. A policy that took PDFs alone also took any archive.

### Fixed

- `@ultimat3/storage`: `stat()` and `get()` on S3 answer `metadata` and `cacheControl`, as the local and memory disks do. They were `undefined` there, so code that read them passed its tests and failed in production. S3 answers a metadata name in lower case. `stat()` is one request now, it was two.
- `@ultimat3/db`: after a failover, a process whose connections reached the old primary while it was coming back as a standby refused every write (`25006`) until somebody restarted it, with `/readyz` green. The first refused write now makes the pool open new connections, at most every 5 seconds, and logs `db.pool.moved_off_standby`. Reads that go in one message under row security follow it to the new primary (`db.prepared_reads_moved`): they are never refused, so they answered old rows for as long as the pod had traffic. The refused write is still the caller's to repeat.
- `@ultimat3/db`: a `LISTEN` whose connection died in a failover and was dialled again to the old primary was refused there until a restart, so jobs started up to 2 seconds late and a pod no longer heard of a migration. It is dialled again after 10 seconds, on a new connection each time.
- `@ultimat3/storage`: `get()` on S3 is one request, so the bytes and the `etag`, type and size beside them are of one version. It was two, and an upload in between gave the bytes of one with the `etag` of the other. A disk with a `client` of your own now stops at `maxGetBytes` while it reads, not only before.
- `@ultimat3/db`: `tx.onCommit` called late, by a promise the body forgot to await, follows its own savepoint. It ran after the root's COMMIT although the savepoint was rolled back, and was lost where the savepoint had been released. The in-memory driver does the same.
- `@ultimat3/db`: the `fix:` of a refusal that is not the statement's fault says what to do. A standby, a server that was stopping or starting, a row whose partition is not made yet and a default partition in the way of `partitions()` all said "fix the SQL or the data it names".
- `@ultimat3/db`: a transaction that waited for a server that accepts no connection said that every connection of the pool was in use. It says that the database accepted none.

- `@ultimat3/storage`: `streamRange()` on S3 answers the bytes asked for or `X_STORAGE_READ_FAILED`. An endpoint that ignores `Range` sends the whole object, and its first bytes were handed out as the slice. A body that ended early passed for the whole slice.
- The migrate step builds an index of a large framework table `concurrently`: the audit trail, the notification inbox and sign-in tokens take writes while it runs. A build that was cut off is dropped and built again. See [Upgrading](https://github.com/developerz-ai/ultimate/wiki/Upgrading#3350-not-breaking-but-you-will-see-it).
- `x db gen` no longer gives a unique index that a foreign key uses the name of one of your views while it is rebuilt.
- `@ultimat3/entity`: the `fix:` of a refused `updateAll()` or `deleteAll()` keeps the rest of the chain. Pasted as it was, it wrote rows that the other filters kept out.
- `@ultimat3/entity`: on a store of your own, a measure may be named `__proto__`, as on Postgres and in memory. It was missing from the answer.

### Changed

- `@ultimat3/db`: a function handed to `tx.onCommit` or `tx.onRollback` that throws is one `error` line,
  `db.transaction.effect_failed`. It was dropped without a word. The transaction still ends as it did.
- `@ultimat3/storage`: a test that reads a real S3 server under the framework's test preload needs `s3Driver({ clock })` with the real time and `allowHost(…)`, as a ranged read or a copy already did. A disk with a `client` of your own is not affected.
