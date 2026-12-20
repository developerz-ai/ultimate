### Highlights

- `x upgrade --plan --json` previews every breaking entry a hop carries, marked codemod or manual. Four new codemods ship: `filtered-write-chain`, `all-bounded`, `on-mount` and `dependabot-group`.
- `x deploy --method kustomize` emits a kustomize base and overlay from the chart's values. Its `data.apply` runs the migrate Job first and gates the roles on it.
- `x retire` gives a worker's preStop a real drain. Its pidfd-bound signal never reaches a reused pid.
- `x env --contract` lists every env var the app and framework read, by role, with no values.
- `x verify` stops a silent, CPU-idle step with `X_VERIFY_STEP_STALLED`, with credentials cut from what it reports.
