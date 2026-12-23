### Security

- `@ultimat3/policy`: `not()` around a predicate that answers with something other than `true` or `false` (a promise, `undefined`) denies, and logs `policy.predicate_non_answer`.
- `@ultimat3/db`: a database error's text is redacted whole when the connection string's password holds an `@`.
