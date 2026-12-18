# 15 — Acceptance

> Part of [`overview.md`](overview.md). Depends on: 12–14. Coordinator only. Sweep 6.

## Measure
| Check | Command | Pass |
|---|---|---|
| framework gate | `bun run verify`; `bun run scripts/reference-app-gate.ts` | green |
| finished tracker | `bun run scripts/finished.ts --check --json` | 10/10 |
| every downstream pin | freeze the inventory before slice 12: `inventory.json` in this plan dir = every `package.json` path (root, `apps/*`, `console/`, `packages/*`) holding an `@ultimat3/*` range, per repo; re-check those same paths, every `@ultimat3/*` entry | slice-11 version in every listed manifest |
| downstream CI | per merged upgrade PR: required contexts from `gh api repos/<org>/<repo>/branches/main/protection --jq '.required_status_checks.contexts[]'` (no protection → the check names of the PR-gating CI workflow), then the check runs **by name** on the merge SHA: `gh api repos/<org>/<repo>/commits/<merge sha>/check-runs --paginate --jq '.check_runs[]|[.name,.conclusion]|@tsv'` | every required context present by name with `success` on that SHA; a missing or failed required context fails the row, whatever other checks say |
| deployed per deployed app: `kubectl rollout status deploy/<d> --timeout=10m` complete, then every **ready** pod's `status.containerStatuses[].imageID` = the digest the image workflow published for the merge SHA (from that run's log/summary); `/healthz` 200 | rollout complete, every ready replica on the merge-SHA digest |
| rollout events | captured **during** each rollout (slice 14 step 5): `kubectl get events -n <ns> -w -o json` from rollout start to `rollout status` complete, saved under `node_modules/.cache/<run>/events/<app>-<sha>.json` | file present and 0 `FailedPreStopHook`, 0 `BackOff`, 0 `Unhealthy` after ready; a missing capture is missing evidence, never zero |
| forks / wrappers | per repo: `jq '.severity' guards/shipped.json` + `ls guards/app-*`; `x doctor --json` superseded rows | 0 forks of shipped guards; 0 superseded rows |
| runtime, org B cluster | read-only `kubectl logs --since=48h` per Ultimate role via the infra repo's kubectl wrapper; count `X_*` codes | 0 `X_DB_POOL_EXHAUSTED`; NATS names carry app/role/host; disconnects summarised |
| runtime, org A cluster | same, after exporting the SSH key + kubeconfig variables its infra repo README names and opening its tunnel (not reached during planning) | same; record the first baseline if none existed |

## Then
- `status.yml` → `complete` only when every row above passes: merged PRs, successful runs on their SHAs, deployed revisions, clean events and logs. Evidence = every PR + deploy.
- A red row keeps the plan `in_progress` (or `blocked` with the reason): fix it. `wiki/Known-Gaps.md` takes only a framework gap found here that is out of this plan's scope — never a failed rollout of this plan.
