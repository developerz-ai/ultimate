# 07 — Deploy emit, retire, env contract, ops docs

> Part of [`overview.md`](overview.md). Depends on: 05. Tier: 5. Sweep 3, agents S★, T, U.

## Why
Neither production cluster uses the shipped Helm chart; both hand-write kustomize (base + `overlays/production`) per app and drift: liveness on `/metrics` instead of `/healthz`, an inline `bun -e "process.kill(1,'SIGUSR2')…"` worker preStop that Kubernetes reports as `FailedPreStopHook`, hand-computed grace periods, env requirements known only from comments (`ULTIMATE_CURSOR_SECRET`, `ULTIMATE_PROCESSES`), memory requests sized by hand.

## Files to change
- `packages/cli/src/cmd-deploy-kustomize.ts`, `scaffold-kustomize.ts` (new) — `x deploy --method kustomize --emit <dir>`: base + one overlay, rendered from **the same deploy spec** the Helm templates render from (`scaffold-helm-*.ts`); one source, two projections (axiom 2). Parity test like `scaffold-helm-parity.test.ts`: every probe, drain, retire, migrate Job, NetworkPolicy and ServiceMonitor equal across both.
- `packages/cli/src/cmd-retire.ts` (new) — `x retire --wait`: signals PID 1, waits for drain up to the role's retire budget, exits 0 before the container dies. Helm and kustomize preStop both call it.
- `packages/cli/src/cmd-env.ts` — `x env --contract [--role <r>] --json`: every env var the app + framework read per role, required/optional, secret or not. Generated from the config readers, never a hand list.
- `packages/cli/src/deploy-probes.ts` (new), `cmd-deploy-verify.ts` — `x deploy verify` against manifests: liveness on `/metrics` → `X_DEPLOY_PROBE_PATH` (new); preStop not `x retire` on a worker → warning.
- `docs/ops/01-kubernetes.md:12-25` — allow base/overlays; point at `--method kustomize`. `:49-58` → "common mistakes" box. `:140-152` — recurring-drop runbook, `failures:1` repeating = many outages, Slow Consumer triage, loop-lag gauge (02). `:344-347` + `07-deploy-contract.md:68` — preStop is `x retire --wait` for any method.
- `docs/ops/04-datastores.md`, `06-runbooks.md` — worker pool ≥ concurrency + 3 (02).
- `docs/ops/02-secrets.md` — `ULTIMATE_CURSOR_SECRET` required in production; CDN purge selection by zone id (02).
- `docker/README.md` — probe table matches the chart; measured image size (~195–295 MB) and idle memory per role (72–286 Mi, as of 2026-12) as a starting request table.

## Tests
- `bun test ./packages/cli/src/scaffold-kustomize-parity.test.ts` — fails on any field drift from Helm.
- `bun test ./packages/cli/src/cmd-retire.test.ts` — exits within budget; exits non-zero if PID 1 never drains.
- `bun test ./packages/cli/src/cmd-env.test.ts` — a config reader added without a contract row fails.
- `bun test ./packages/cli/src/deploy-probes.test.ts`.

## Done when
- `x deploy --method kustomize --emit node_modules/.cache/kustomize-dummy --cwd examples/dummy`, then `kubectl kustomize node_modules/.cache/kustomize-dummy/overlays/production` and `x deploy verify` against that directory, both pass.
- `bun run verify` green.
