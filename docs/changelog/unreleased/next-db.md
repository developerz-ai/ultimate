### Fixed

- `@ultimat3/cli`, `x doctor`: the line that takes the right to create in a schema from a serving role works where that role had handed the right on. Postgres refused it (`dependent privileges exist`). It now takes the handed-on right too, however often it was handed on, and names everybody who loses it by that, so you can give them one of their own first. Where another role than the schema's owner gave it the right as well, the line takes that grant back too, and says that it needs a superuser: it left the right in place and said nothing.
