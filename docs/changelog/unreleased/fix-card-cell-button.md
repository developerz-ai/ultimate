### Fixed

- `@ultimat3/ui`: on a phone, a `ConfirmDialog` in a `DataTable` cell draws its button as wide as its
  words. The dialog has no box of its own, so the card stretched the button over the whole column,
  where a badge or a link in the same place was as wide as in the table.
