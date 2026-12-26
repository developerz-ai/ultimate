### Added

- `@ultimat3/entity`: `decodeRows(entity, rows)` is `decodeRow` for the rows of one statement. Use it
  after a `sql` read of your own that names some of an entity's columns. The first row says which
  columns there are, so rows put together from two statements go through `decodeRow` one by one.

### Changed

- `@ultimat3/entity`: a read of a few columns of a wide entity costs less. The columns it left out
  were looked for in every row, now once for the whole result.
