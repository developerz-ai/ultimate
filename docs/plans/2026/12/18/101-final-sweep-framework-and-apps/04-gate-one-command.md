# 04 — `x verify` needs no wrapper

> Part of [`overview.md`](overview.md). Depends on: 02. Tier: 5. Sweep 2, agents H, I.

## Why (axiom 5)
Every larger downstream app wraps `x verify` in a `bin/check` (90–330 LOC) for the same reasons:
| Wrapper does | Apps | Framework cause |
|---|---|---|
| `x build` before verify | 6 | `budgets` reports `X_BUDGET_UNMEASURED` on a fresh clone (`packages/cli/src/budgets-unmeasured.ts:93`) |
| shards the suite into sequential parts | 1 (step deadline hit at 1,336 s, every test green) | `SUITE_STEP_TIMEOUT_MS = 480_000` fixed (`packages/cli/src/verify-step-deadline.ts:22`) |
| skips tests under git-ignored dirs (cost 20 min) | 1 | test discovery ignores `.gitignore` |
| writes a `roadmap` skip reason | 8 | `roadmap` is framework-only (`packages/cli/src/verify-step.ts:62`) |
| `setDefaultTimeout(20_000)`, test-storage cleanup (14 GB) | 1 | `packages/testing/src/preload.ts` |

Plus a silent contract bug: `packages/cli/src/app-openapi.ts:40` spreads `queryOpenApiPaths()` over action paths per path key, so a query and an action on one path lose the action's `put`/`delete`.

## Files to change
- `packages/cli/src/budgets-*.ts`, `verify-step.ts` — when the stats file is missing or its recorded input hash differs from the current build inputs (every `site/`/`app/`/`shared/` source, `bun.lock`, `app.config.ts`, resolved `@ultimat3/*` versions), the `budgets` step runs the build itself; the build writes that hash into the stats file (the same build `x build --target static` runs), then measures. `X_BUDGET_UNMEASURED` stays for a build that ran and still could not weigh a route.
- `packages/cli/src/verify-step-deadline.ts:22`, `verify-deadline.ts` — suite deadline = `min(SUITE_STEP_CEILING_MS = 45 min, max(480 s, files × measured per-file p95 × 1.5))` from the last run's timings in `.x/`; first run uses `min(ceiling, 480 s × ceil(files / 400))`. Plus an idle timeout: no test result for 120 s → the step stops as stalled (`X_VERIFY_STEP_STALLED`, new), so a hung suite never holds the full deadline.
- Test discovery (`packages/cli/src/verify-*` unit step) — exclude paths `git check-ignore` reports.
- `packages/cli/src/verify-step.ts:62` — `roadmap` not in an app's applicable set; a skip reason for it becomes a no-op warning (never an error — apps carry it today).
- `packages/testing/src/preload.ts` — default per-test timeout 20 s for tests that touch a db/app fixture (5 s stays for pure units); remove the test storage root at process exit.
- `packages/cli/src/app-openapi.ts:40` — merge per method: `{ ...actions[path], ...queries[path] }`; a method on both is `X_OPENAPI_METHOD_CLASH` (new, `cli`).
- `packages/cli/src/cmd-g-job*` — `x g job` defaults to a queue the app's worker serves (read `app.config.ts` queues), not `default`.

## Tests
- `bun test ./packages/cli/src/budgets-autobuild.test.ts` — fresh fixture app, no stats → step builds and passes (fails today); existing stats + an edited route source → rebuilds before measuring; existing stats + only `bun.lock` changed → rebuilds.
- `bun test ./packages/cli/src/verify-step-deadline.test.ts` — 2,000-file corpus → deadline > 480 s; 100,000 files → capped at the ceiling; a suite silent 120 s → `X_VERIFY_STEP_STALLED`.
- `bun test ./packages/cli/src/app-openapi.test.ts` — action `PUT /x/:id` + query `GET /x/:id` → both methods present; action and query both on `GET /x/:id` → `X_OPENAPI_METHOD_CLASH` (a plain spread would pass the first case and fail this one).
- `bun test ./packages/testing/src/preload.test.ts`.

## Done when
- `x verify` on a fresh clone of `examples/dummy` with no prior build: green, no wrapper.
- `bun run verify` green.
