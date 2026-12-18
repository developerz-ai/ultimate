# 01 — Lanes and backlog (coordinator)

> Part of [`overview.md`](overview.md). Depends on: none. Tier: n/a. Coordinator only, sweep 0. Prerequisite of sweep 1.

## Actions
| # | Action | Command / where | Closes |
|---|---|---|---|
| 1 | Merge the green bench PR | `gh pr view 1755 --json statusCheckRollup` → `gh pr merge 1755 --squash` | #1755 |
| 2 | Unblock `next`: merge `main` into `next` by hand, resolving the 20+ conflicts (CHANGELOG, `bun.lock`, app islands, docs) in `main`'s favour except entries in `scripts/lib/next-breaks-list.ts` | branch `sync/main-into-next` off `origin/next`, `git merge origin/main`, `bun run verify`, PR into `next` | #1741 |
| 3 | Restore the scheduled next-sync report; its branch failed `scripts` coverage | fix the uncovered branch in the report script, re-run | #1764 |
| 4 | Dependabot health query vs verdict; gate isolation beside an active Compose stack | finish the stalled slices named in each issue | #1763, #1723 |
| 5 | Open a tracking issue for the flake bar (6 of the last 8 `flake-hunt.yml` runs red; `finished.ts` row `tests-deterministic`) with the failing test names from each run | `gh run list -w flake-hunt.yml --limit 8`, `gh run view <id> --log-failed` | feeds 09 |
| 6 | Refresh the parked-breaks tracker after 08 adds the Sass rename row | `bun run scripts/next-breaks.ts` | — |

## Done when
- `gh pr list --state open` holds no PR older than this plan except release lanes.
- `git log origin/next..origin/main` empty after action 2; next weekly `next-sync` run green.
- The flake issue lists every test that went red in the last 8 hunts.
