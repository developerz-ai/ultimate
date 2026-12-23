### Fixed

- `@ultimat3/cli`: a deploy whose framework schema is current takes no table lock. Missing tables are written one per transaction with a 500 ms lock wait and retries. Before, a deploy could deadlock a running job.
- `@ultimat3/cli`: framework tables are pruned whatever roles run, once an hour for the fleet.
- `@ultimat3/cli`: a cold web pod no longer answers 404 for a retained file, and an unknown asset URL waits at most 500 ms.
- `@ultimat3/cli`: a failed container boot writes one `fatal` JSON line instead of a stack dump.
- `@ultimat3/cli`: a retired worker container running several processes waits for its held jobs. It killed them at the drain budget.
- `@ultimat3/cli`: `x deploy --method kustomize` quotes every string YAML would retype, so a dated image tag no longer becomes a timestamp. The Helm chart quotes its identity labels and cuts `app.kubernetes.io/version` to 63 characters.
