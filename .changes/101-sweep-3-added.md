### Added

- `x upgrade --plan --json` lists every breaking entry the hop carries, each marked `codemod` or `manual` and tied to the app's tracked files that spell its names; nothing is written.
- `x upgrade` codemods:
  - `filtered-write-chain` now rewrites a one-line `db.<table>.updateWhere({…}, patch)` / `deleteWhere({…})` into `.where({…}).updateAll(patch)` / `.deleteAll()`, and reports every other call with why it was left.
  - `all-bounded` (new): a returned, ordered `db.<table>…all()` with no bound gains `.limit(50)`, the page 31.x answered; every other unbounded `.all()` is listed with `.inBatches(1000)` / `.limit(n)`.
  - `on-mount` (new): `solid-js` `onMount` becomes `onSettled` where every call is an inline block that returns nothing and calls no Solid primitive; the rest is listed call by call.
  - `dependabot-group` (new): adds the `@ultimat3/*` group to a `.github/dependabot.yml` bun update that lacks it, first under `groups:`, so every Ultimate package moves in one PR.
- `x doctor` and `x upgrade` report eight more superseded workarounds: a patch on an `@ultimat3/*` package, an extra JSX test preload, a Chrome symlink step, a build-before-verify wrapper, a hand-written `pg_advisory_xact_lock`, retry decided from error text, a copied OIDC discovery, and a limiter built on `LeaseStore`. The scan now also reads `#` comments, `bin/` scripts, manifests, `bunfig.toml` and CI workflows.
- `x deploy --method kustomize` writes a kustomize base and `overlays/production` from the same values and `--set` overrides as the Helm chart (`--emit <dir>`, default `docker/kustomize`); it applies nothing.
- `x deploy verify --manifests <path>` warns (`X_DEPLOY_PROBE_PATH`, in `data.warnings`) on a probe whose path or port the app does not serve, and on liveness or readiness pointed at `/metrics`; `--url` is optional with it.
- `x retire [--wait] [--pid] [--timeout]`: a container preStop sends the worker retire signal and waits until the process is gone; at the bound it exits 1 with `X_RETIRE_TIMEOUT`, and a refused signal is `X_RETIRE_SIGNAL_REFUSED`.
- `x env --contract [--role <r>] --json`: every env var the app and the framework read, whether it is required or optional, which role reads it, and whether it is secret; no values.
- `x verify` stops a step whose children print nothing and use no CPU for its idle limit (120 s; per step: `idleTimeoutMs` in `x.verify.json`), reporting `X_VERIFY_STEP_STALLED` with the step and its last line, instead of letting a hung suite hold its whole deadline.
