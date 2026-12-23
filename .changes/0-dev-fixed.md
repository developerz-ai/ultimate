### Fixed

- `@ultimat3/cli`: in `x dev`, a page that does not parse answers with the file, line, column and source line, and the server survives it. A stylesheet or island that does not compile says the same.
- `@ultimat3/cli`: a page whose `load` throws is reported at the app's own line.
- `@ultimat3/cli`: a `site/` page that reaches the database gets one finding, whose fix passes.
- `@ultimat3/manifest`: the fix of `X_MANIFEST_BREAKING` also regenerates the manifest.
- `@ultimat3/cli`: a `.tsx` that does not parse is named at its own column; the loader's own import was counted on line 1.
