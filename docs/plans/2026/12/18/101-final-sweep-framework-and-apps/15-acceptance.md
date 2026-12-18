# 15 — Acceptance

> Part of [`overview.md`](overview.md). Depends on: 12–14. Coordinator only. Sweep 6.

## Measure
| Check | Command | Pass |
|---|---|---|
| framework gate | `bun run verify`; `bun run scripts/reference-app-gate.ts` | green |
| finished tracker | `bun run scripts/finished.ts --check --json` | 10/10 |
| every downstream pin | per repo: `grep '"@ultimat3/core"' package.json` (discover as in 12) | slice-11 version, 15/15 |
| downstream CI | `gh run list -R <org>/<repo> --branch main --limit 3` | green |
| forks / wrappers | per repo: `jq '.severity' guards/shipped.json` + `ls guards/app-*`; `x doctor --json` superseded rows | 0 forks of shipped guards; 0 superseded rows |
| runtime, org B cluster | read-only `kubectl logs --since=48h` per Ultimate role via the infra repo's kubectl wrapper; count `X_*` codes | 0 `X_DB_POOL_EXHAUSTED`; NATS names carry app/role/host; disconnects summarised |
| runtime, org A cluster | same, after exporting the SSH key + kubeconfig variables its infra repo README names and opening its tunnel (not reached during planning) | same; record the first baseline if none existed |

## Then
- Set `status.yml` to `complete`, evidence = every PR (framework + downstream).
- Anything still red → `wiki/Known-Gaps.md` row with the measured number and date.
