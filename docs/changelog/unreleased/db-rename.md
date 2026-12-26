### Added

- `@ultimat3/db`, `x db gen`: a column can be renamed with its values. `x db gen "rename title to headline" --rolling-unsafe` writes one `alter table … rename column`, renames the indexes and constraints named after the column, and its `down` brings the old name back with every value. It is for an app that was never deployed, or that stops before it starts. For a rolling deploy the refusal prints the other way, which needs no migration: `.column('title')` on the renamed property. Where two tables lose a column of one name, the name says whose: `rename posts.title to headline, notes.title to subject`.

### Changed

- `@ultimat3/db`, `x db gen`: a column that left an entity while one of the same type arrived is asked about, with every flag. `--allow-destructive --rolling-unsafe` used to drop the old column and add an empty one without a word about a rename. The migration's name answers: `rename title to headline`, or `drop title`.

### Fixed

- `@ultimat3/db`, `x db gen`: a migration that drops, retypes or renames a column, or drops a table, rebuilds the views that read that table, and the views that read those. It rebuilt every view of the app. A rebuilt view keeps what was granted on it by hand, which `drop view` used to take: `down` keeps it as well, and a grant on a column the new view does not have ends the migration and is named.
- `@ultimat3/db`, `x db gen`: an index name that goes from one table to another is free for it: the index that has it is renamed first, and dropped later as before. A new index of that name was silently never built, since the old one still had it, and a new table's one failed with `42P07`.
- `@ultimat3/db`: `x db gen` after an entity or its table was renamed prints the line that keeps the rows first: `table: '<old name>'` on the entity. It printed only `--allow-destructive`, which drops the old table with every row in it, and still does so unasked when you give it. A rename is seen when the new table has every column of the old one, retired ones apart.
- `@ultimat3/db`, `x db gen`: the first refusal of a required column's drop says to make it optional first. It printed `retired: ['title']`, which was then refused for being required. The line for an app that stops before it starts now holds the migration's own name in place of `<name>`, and a refusal over a missing `--allow-destructive` keeps the `--rolling-unsafe` you gave.
- `@ultimat3/db`, `x verify`: a hand-written `rename column` or `rename to` that is refused because old and new pods run side by side is no longer answered with the steps that drop the column. The line names `.column('title')` or `table: 'posts'`, which keep every row.
- `@ultimat3/cli`, `x verify`: the fix of `X_MIGRATION_UNGENERATABLE` works on a migration that is already applied. It asked for a line at the top of the file, which the next `x db migrate` refused as `X_MIGRATION_CONFLICT`, and taking the line out brought the first finding back. `-- ungeneratable: <n>` is now also read right under `-- down`, which the checksum does not cover, and that is where the fix puts it.
- `@ultimat3/db`, `x db gen --merge-fork`: where one branch dropped a column, the merged snapshot took its CHECK and its indexes back from the other branch's. The next `x db gen` then wrote a `drop constraint` that every database refused, since the constraint had gone with the column.
