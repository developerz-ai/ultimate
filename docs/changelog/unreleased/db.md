### Highlights

- `aggregateBy(['method', 'status'], { n: { fn: 'count' }, gross: { fn: 'sum', column: 'amount' } })` answers several measures per group in one statement, with `{ bucket }` for a day, a week or a month beside the columns.
- `andWhereNode({ none: … })` finds the rows with no related row: invoices never paid, people who never signed in.

### Added

- `@ultimat3/entity`: `aggregateBy(columns, measures, { bucket })` on every chain, on Postgres and in memory. A sum over several currencies is one answer per currency where `'amount.currency'` is among the columns, and stays refused (`X_AGGREGATE_MIXED_CURRENCY`) in a group that holds two. See [Several measures per group](https://github.com/developerz-ai/ultimate/wiki/Entities-And-Migrations#several-measures-per-group-one-statement).
- `@ultimat3/entity`: `{ fn: 'countDistinct', column }` counts a column's different values, in `aggregate` and `aggregateBy`.
- `@ultimat3/entity`: a `none` hop in `andWhereNode`, the opposite of `via`. It is one `not exists` on Postgres, reads the related table under its own tenant and soft delete, and is refused where an `undefined` would make it match everything. An `updateAll()` or `deleteAll()` takes a short list of conditions inside it and refuses the rest, `X_WRITE_UNFILTERED`. See [`or`, a related row, and no related row](https://github.com/developerz-ai/ultimate/wiki/Entities-And-Migrations#or-a-related-row-and-no-related-row).

### Fixed

- `x db gen` can change a unique index that a foreign key uses, in one migration, under a new name or its own. The new index is built beside the old one, the keys move over in one short transaction, and no orphan or duplicate gets in meanwhile. `x db migrate` used to stop with `2BP01`. See [A unique index that foreign keys use](https://github.com/developerz-ai/ultimate/wiki/Migrations-And-Backfills#a-unique-index-that-foreign-keys-use).
