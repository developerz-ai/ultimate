### Fixed

- `x dev`'s N+1 ledger no longer counts a transaction's framing (#1463): with `database.rowSecurity` on, the `BEGIN`, `set_config` and `COMMIT` around a bare read carried the read's attribution, so two reads of one entity reported `X_N_PLUS_ONE_QUERY: <entity>.findMany ran 5 times`. Transaction control and a statement of only `set_config` calls are skipped, including a `BEGIN` that carries its settings; five real reads still warn.
