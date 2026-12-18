# 09 — Flake bar, file-size headroom, CI under 5 minutes

> Part of [`overview.md`](overview.md). Depends on: 01 (flake issue). Tier: 0–5. Sweep 4, agents V, W, X, Y.

## Evidence (as of 2026-12-18)
| Ratchet | State | Target |
|---|---|---|
| `flake-hunt.yml` | 2 green of last 8; `finished.ts` row `tests-deterministic` red | 4 green weekly in a row |
| files ≥ 470 LOC (non-test) | 74; 11 at exactly 500 (`realtime/src/{sync-node,pg-replication,client,client-channels}.ts`, `cli/src/{prerender,heavy-ledger}.ts`, `auth/src/errors.ts`, `scripts/reference-app-gate.ts`, `scripts/error-render.ts`, …) | none at 500; split by responsibility, never trimmed to fit |
| main CI wall time | 7.5–10.5 min; unit-1/unit-4 398 s, e2e 315 s, dummy verify 299 s, deploy-proof 278 s | < 5 min (`docs/history/ci-split.md:33`) |
| coverage pins | `scripts` 86/91, `cli` functions 94.3 (`scripts/lib/coverage-pins.ts`) | 95/95 or a pin row with a reason |

## Steps
1. V: every test named in the 01 flake issue — root cause (order dependence, wall-clock, port reuse, shared tmp); fix the cause, never a retry. Verify each fix with `gh workflow run flake-hunt.yml` (dispatches prove a fix, they do not count). The 4-green bar counts **scheduled** weekly runs only (`gh run list -w flake-hunt.yml --event schedule`).
2. W: split the four `realtime` files at 500 by responsibility; X: same for `cli`, `jobs`, `auth/src/errors.ts`, scripts. One file, one job; header comment states it.
3. Y: rebalance `scripts/test-shard*` by measured per-file time (from the last 10 main runs), add a shard if a job is still > 4 min; e2e and deploy-proof: cache the built image between them.
4. Scripts coverage: move each script's `import.meta.main` body into a tested `run(argv)`.

## Tests
- `bun run filesize`, `bun run coverage`, per completed attempt, `run_started_at` from `gh api repos/{owner}/{repo}/actions/runs/<id>/attempts/<n>` to the latest `completed_at` in `gh api repos/{owner}/{repo}/actions/runs/<id>/attempts/<n>/jobs --jq '[.jobs[].completed_at]|max'` (never `createdAt`→`updatedAt`: a re-run an hour later inflates it).

## Done when
- `bun run scripts/finished.ts --check` row `tests-deterministic` green.
- No non-test source file at ≥ 490 LOC; 5 consecutive main CI runs < 5 min.
- `bun run verify` green.
