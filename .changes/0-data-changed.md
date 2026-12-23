### Changed

- `@ultimat3/query`: `_null` and `_empty` carry `null` and `[]` on the wire, so neither can be the name of an input member.
- `@ultimat3/entity`: a `text()` or `url()` value cut in the middle of an emoji is stored by the memory driver as Postgres stores it, with a replacement character, and `entity.text.half_character` is logged once with the cut that keeps the character. From the next major the column refuses it.
