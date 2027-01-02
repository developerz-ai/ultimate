### Fixed

- `@ultimat3/testing`: `toMatchObject` compares a `Date`, a `Set`, a `Map`, a `RegExp`, an `Error` and a function as `toEqual` does, at any depth. Bun 1.5.0 takes any two of them as equal, and `{}` as equal to each (oven-sh/bun#44405), so such an assertion was green whatever it said. A test of yours that turns red now checked nothing before; `wiki/Upgrading.md` says what to do.
