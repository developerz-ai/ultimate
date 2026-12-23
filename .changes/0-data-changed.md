### Changed

- `@ultimat3/query`: `_null` and `_empty` carry `null` and `[]` on the wire, so neither can be the name of an input member.
- `@ultimat3/entity`: a `text()` or `url()` value cut in the middle of an emoji is stored by the memory driver as Postgres stores it, with a replacement character, and `entity.text.half_character` is logged once with the cut that keeps the character. From the next major the column refuses it.
- `@ultimat3/entity`: `updateAll()` / `deleteAll()` with a `neq` value the column cannot hold ("every session but this one", with an id that is no uuid) is `X_WRITE_UNFILTERED`. It excepted no row, so it reached every one.
