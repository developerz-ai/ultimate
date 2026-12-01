### Fixed

- The boot's default push subscription store runs on the open transaction's connection when that transaction was opened on the boot's database, as the outbox does: a subscription saved by an action whose transaction rolls back is gone with it. A transaction on another database (`withTransaction(fn, { client: shard })`) leaves it on the boot's pool (#1457).
