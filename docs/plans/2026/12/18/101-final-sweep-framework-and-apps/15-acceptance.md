# 15 — Acceptance

> Part of [`overview.md`](overview.md). Depends on: 12–14. Coordinator only. Sweep 6.

## Measure
| Check | Command | Pass |
|---|---|---|
| framework gate | `bun run verify`; `bun run scripts/reference-app-gate.ts` | green |
| finished tracker | `bun run scripts/finished.ts --check --json` | 10/10 |
| every downstream pin | freeze the inventory before slice 12: `inventory.json` in this plan dir = every `package.json` path (root, `apps/*`, `console/`, `packages/*`) holding an `@ultimat3/*` range, per repo; re-check those same paths, every `@ultimat3/*` entry | slice-11 version in every listed manifest |
| downstream CI | per merged upgrade PR: `gh run list -R <org>/<repo> --commit <merge sha> --json conclusion` | a successful run **for that SHA** |
| deployed | per deployed app: the running image digest (`kubectl get deploy -o jsonpath=…image`) = the image built from the merge SHA; `/healthz` 200 | every deployed app on its upgrade SHA |
| rollout events | `kubectl get events -n <ns> --field-selector involvedObject.kind=Pod` over the rollout window | 0 `FailedPreStopHook`, 0 `BackOff`, 0 `Unhealthy` after ready |
| forks / wrappers | per repo: `jq '.severity' guards/shipped.json` + `ls guards/app-*`; `x doctor --json` superseded rows | 0 forks of shipped guards; 0 superseded rows |
| runtime, org B cluster | read-only `kubectl logs --since=48h` per Ultimate role via the infra repo's kubectl wrapper; count `X_*` codes | 0 `X_DB_POOL_EXHAUSTED`; NATS names carry app/role/host; disconnects summarised |
| runtime, org A cluster | same, after exporting the SSH key + kubeconfig variables its infra repo README names and opening its tunnel (not reached during planning) | same; record the first baseline if none existed |

## Then
- `status.yml` → `complete` only when every row above passes: merged PRs, successful runs on their SHAs, deployed revisions, clean events and logs. Evidence = every PR + deploy.
- A red row keeps the plan `in_progress` (or `blocked` with the reason): fix it. `wiki/Known-Gaps.md` takes only a framework gap found here that is out of this plan's scope — never a failed rollout of this plan.
