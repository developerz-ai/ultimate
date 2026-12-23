### Fixed

- `@ultimat3/admin`: an edit form writes only the fields the operator changed. Null, empty, multi-line, scaled-money and out-of-scope reference values are kept, null can be set again, and integer foreign keys save.
- `@ultimat3/admin`: a row whose required boolean is `false` can be saved, a required select nobody answered is asked for instead of posting its first option, and a refused form is drawn again as it was typed.
