### Changed

- `@ultimat3/query`: `_null` and `_empty` carry `null` and `[]` on the wire, so neither can be the name of an input member.
- `@ultimat3/entity`: `text()` and `url()` refuse a string cut in the middle of an emoji; Postgres stored it as a replacement character.
