### Added

- `@ultimat3/entity`: the memory driver warns once per constraint where Postgres would have refused the write or changed other rows: a partial unique index, `onDelete`, a statement after a caught failure. `setMemoryParity('strict')` makes it answer as Postgres does.
- `@ultimat3/cli`: `x exercise` warns about a view over a tenant's table that has no tenant column.
- `@ultimat3/cli`: `x db gen` warns when a new required column has no default and the table may hold rows.
- `@ultimat3/cli`: `x verify` warns `X_QUERY_REF_DRIFT` for a `useQuery` ref whose name, `live`, `entity` or input keys disagree with the declared query. In development `useQuery` logs a ref or input the server refused.
