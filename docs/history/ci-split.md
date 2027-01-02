# CI: one runner per unit

Decided 2026-10-01, on the owner's instruction: split `ci.yml` across parallel free runners by
unit — "1 ci runner does the app a: lint, tests, code cov". It reverses one line of the root
`CLAUDE.md`, and only that line.

## What was reversed, and what was not

| Rule | Before | After |
|---|---|---|
| "lint, typecheck, boundaries and every suite are `verify`'s **steps**, never a second job" | one `verify` job ran the whole gate | the gate runs in parts, one per runner (`gate`), and `verify` merges them |
| axiom 1 — one way to do each thing | unchanged | unchanged: a part is `x verify --only <steps>`, the same step list, and no step runs twice |
| axiom 5 — one command means shippable | `bun run verify` | `bun run verify`, unchanged. CI's verdict is `x verify merge`, which is that command's answer over the parts |
| no `lint` / `typecheck` / `test` job **beside** the gate | forbidden | still forbidden — a job beside the gate re-runs a step; a part of the gate is the step |

The old rule's reason was cost: four jobs beside the gate re-ran what the gate ran (~2.2
runner-minutes) and added their slowest to the critical path through `needs`. A part re-runs
nothing, and nothing waits on a part except the merge.

## Why

Measured on the last six `ci.yml` runs before the split, seconds per job:

| Job | Range |
|---|---|
| `verify` | 307–362 |
| `packages` | 138–183 |
| `reference-app-verify` | 119–160 |
| `scaffold-smoke` | 65–116 |
| `container` | 24–58 |
| `deploy-proof` (main only) | 5–231 |

- `verify` alone was over the five-minute target the root `CLAUDE.md` states.
- It hit its 12-minute timeout twice on a push to `main` and delayed a release (#589).
- Two changes in flight make it slower: coverage instrumentation on `unit`, a schema-dump check on
  `drift`.

## The gate's steps, as the gate printed them

Run 36899716351 (`main`, 4-core runner, 2026-10-01). Wall 299 s; the step times sum to more
because the static steps run beside the serial suites.

| Step | Seconds | Tests ran |
|---|---|---|
| `typecheck` | 8.4 | |
| `lint` | 22.0 | |
| `boundaries` | 7.9 | |
| `filesize` | 20.8 | |
| `package-shape` | 17.4 | |
| `errors` | 37.2 | |
| `unit` | 179.9 | 19,608 |
| `contract` | 3.5 | 22 |
| `live` | 64.1 | 296 |
| `job` | 0.4 | 9 |
| `e2e` | 42.5 | 68 |
| `eval` | 0.2 | 2 |
| `manifest` | 34.8 | |
| the six app-surface steps, `roadmap` | 0 | skipped at the repo root, or instant |

Job overhead around it: 22 s service containers, 3 s checkout, 13 s setup, 8 s for the two
servers a `services:` block cannot start.

## The graph

| Job | Runners | What one runner does |
|---|---|---|
| `gate` | 13 | one part of the framework gate: `unit`, `contract` and `job` in seven shards against one Postgres, `live` in three against every server, `e2e` in two, `static` (the compiler, then the static steps beside `eval`) — as of 2026-12-24, below |
| `verify` | 1 | `x verify merge` over the parts — the framework gate's verdict. `release.yml` reads the whole run's conclusion, which includes it (2026-10-03) |
| `reference-app-verify` | 3 | one tracked app: build, gate, ratchet — the docs site the third since 2026-11-06 (plan 101, 42-adopt-docs-site) |
| `scaffold-smoke` | 5 | one scaffold per runner: default, `--no-example`, and one per `x new --shape` (`api`, `blog`, `dashboard` since 2026-11-06), held to `NEW_SHAPES` by `scripts/ci-workflow-shape.test.ts` |
| `packages` | 8 + 1 | each unit tested and covered alone; `cli` cut into weight-band parts, four on 2026-12-24, a shard each, the other 32 units on four more; `packages (merge)` folds the parts and judges `cli` (2026-11-17 and 2026-12-24, below) |
| `container` | 1 | unchanged |
| `deploy-proof` | 1 | `main`, and a pull request whose diff touches a deciding path (2026-11-19, below) |
| `fault-drills` | 1 | `x drill` on `examples/dummy` against one Postgres: `pg-blackhole`, `worker-sigkill`, `web-sigterm` — added 2026-11-06, below |
| `release-rehearsal` | 2 | pull requests only: on a diff touching `scripts/`, the CLI's templates, codemods or upgrade, or any `package.json`, `release.ts --bump minor --rehearse` stamps the next minor in the runner's checkout (never committed) and the version-sensitive suites run against it — a test that bakes the current version breaks here, not on the release PR (added 2026-11-15; two shards since 2026-12-24) |
| `windows` | 1 | native Windows in PowerShell: lint, typecheck, a path-heavy unit subset, a scaffold smoke — added 2026-10-05, below |
| `changes` | 1 | can this diff reach the six jobs that read no prose? — added 2026-11-07, below. `packages` asks the same action in each shard since 2026-12-25 |
| `tested` | 1 | a push only: did a green pull-request run already test this tree? Skipped on every other event since 2026-12-23, below |

The pattern is the one `wiki/CI-Parallel-Gate.md` documents for an app: a matrix of parts, every
part uploading its `--json` document, one job merging them.

No static part until 2026-11-09 (below), when `live` was split and a shard may name no other step.
The first cut had two (`typecheck`, `errors`, `manifest` and `lint`, `boundaries`,
`filesize`, `package-shape`), and they bought nothing: the runner already puts those steps BESIDE
the serial suites whenever `live` is in the list, where the slowest (37 s) fits inside `live`'s
64 s. Folding them into the `live` part removed two runners and four billed minutes without moving
the critical path.

Fixed cost of a part, measured on `main`: 7–11 s for checkout and setup — the install cache is a
34 MB restore keyed on `bun.lock`, and the install after it takes under a second — plus the
services where it starts any (22 s + 8 s before this change, for two servers by hand and two as
`services:`).

## The jobs, one line each

Moved out of root `CLAUDE.md` on 2026-11-27, for room under its 16 KB ceiling. Each job's question
is the comment above it in `ci.yml`; `awk '/^jobs:/{j=1;next} j && /^  [a-z-]+:$/{print $1}'
.github/workflows/ci.yml` re-derives the list.

| Job | What it is |
|---|---|
| `gate` | the gate in parts: `x verify --only <steps>` per runner, `unit` sharded. Never a verdict, and never a lint/typecheck job beside it |
| `verify` | the verdict: `x verify merge` over the parts, red for a step no part ran |
| `scaffold-smoke` | a scaffolded app gates twice per row (the second gate catches broken generators): every row on a dispatch, the weekly run (Mondays) and a push that reuses no run; on a pull request away from the scaffold code, `demoapp`, `bareapp` and `saasapp` (2026-11-27, below); on a push that reuses that pull request's run, the rows it left out (2026-12-27, below); none on a push of prose alone |
| `windows` | native Windows in pwsh: lint, typecheck, a path-heavy unit subset, scaffold smoke |
| `fault-drills` | `x drill` on the reference app: three faults, real Postgres |

## What holds it

| Claim | Enforced by |
|---|---|
| the parts are the gate's step list, each step once, every shard of a split | `scripts/ci-workflow-shape.test.ts` (before a push) · `x verify merge` → `X_VERIFY_MERGE_INCOMPLETE` (after) |
| a part's flags are ones the repo gate accepts | `scripts/ci-workflow-shape.test.ts`, against `VERIFY_FLAGS` |
| `release.yml` still reads the verdict | same test: the check is named `verify`, and that job is the merge |
| `deploy-social-demo.yml` reads the demo app's own gate | same test: its `CHECK` is the matrix job's name for that app |
| every tracked app has a runner | same test: the matrix is `GATED_APPS` |
| a part starts only the services it exports URLs for | `scripts/test-services-shape.test.ts` |
| a suite that needs a service URL is run by a part that exports it | `scripts/test-services-shape.test.ts` |
| `windows` is the one non-Ubuntu runner, pwsh on every step, ≤ 25 min | `scripts/ci-workflow-shape.test.ts` |
| no check runs on `main` alone: a workflow a push to `main` starts runs on a pull request over the same paths, unless it publishes; no `ci.yml` job a push runs is skipped on a pull request | `scripts/ci-workflow-main-only.test.ts` |

## Trade

| | Before | After |
|---|---|---|
| critical path, pull request | 307–362 s | ~140 s expected: the slowest part (~115 s) plus the merge (~25 s) |
| jobs per run | 6 | 14 |
| runner-minutes as GitHub bills them (each job rounded up) | 16–19 | 23–26 |

More runner-minutes for less wall time, on free runners. The per-package matrix that was removed
on 2026-09-16 (32 jobs, 33 of ~40 runner-minutes) is not what this is: a job here is a unit of
real work measured in tens of seconds, never a five-second suite paying a minute.

## Job names

| Name | Reader | Changed |
|---|---|---|
| `verify` | `release.yml` `check` job; `PUBLISHING.md` | no — same name, now the merge |
| `reference-app-verify` | `deploy-social-demo.yml` | yes — the check is `reference-app-verify (<app>)`; the workflow reads `reference-app-verify (dummy/social-media-clone)` |
| `scaffold-smoke` | docs and wiki, by job id | no — the id is unchanged; the checks are `scaffold-smoke (demoapp)` and `scaffold-smoke (bareapp)` |
| `packages`, `container`, `deploy-proof` | none | ids unchanged |
| `windows` | none yet; `required` once green | new, 2026-10-05 |
| `fault-drills` | none | new, 2026-11-06 |
| `release-rehearsal` | none: not required | new, 2026-11-15 |
| branch protection | none: `main` is unprotected and has no rulesets (`gh api repos/developerz-ai/ultimate/branches/main/protection` → 404, `As of 2026-10-01`) | — |

If `main` is ever protected, the one required check is `verify`.

## Rebalanced, 2026-10-03

Measured on eight runs of 2026-10-03 (run 37101906027 among them), seconds per job: `packages (2/2)`
169–225 (one package, `cli`, is 168.6 s of it, covered in one process), `gate (live)` 129–157,
`reference-app-verify (examples/dummy)` 115–150, a `unit` shard 80–125, `gate (e2e)` 55–70.

| Change | Why |
|---|---|
| `contract` (12 s) and `job` (16 s) moved from `live` to `e2e`, which starts Postgres | `live` was the slowest part, and `verify` waits on the slowest part; both suites read only `TEST_DATABASE_URL` |
| services started before `setup`, waited for after it | the pull (10–20 s) and the cache restore (4–9 s) no longer add up |
| a part's `--json` document is uploaded, never printed | a red one is a single line over 1 MB, and the Actions log dropped it and the step table after it (run 37103688822) |
| the step table, its `(fail)` test names and the merged verdict go to the job summary | a red run names its step and `fix:` on the run page |

The run's wall time is still `packages (2/2)` until `cli`'s coverage is split across processes
(`scripts/coverage-gate.ts`), which is outside this change — done 2026-11-05, below.

## Rebalanced again, 2026-11-05

Measured on main, the two full runs of 2026-11-05 (41965364111, 42032367633), seconds per job: `packages (2/2)` 318–451, `gate (e2e)` 245–283, `gate (live)` 219–256, a `unit` shard 112–197, `packages (1/2)` 108–118. Two jobs at or past the five-minute target.

| Change | Why |
|---|---|
| `contract` and `job` moved from `e2e` into the three unit shards: `--only unit,contract,job --shard i/3` | `e2e` is serial by design and cannot be split; both suites are in `SHARDABLE_STEPS` and read only `TEST_DATABASE_URL`, which every unit shard starts. `x verify merge` folds each step's three slices on its own; an empty slice (fewer files than shards) is a pass with zero tests, the floor applied to the sum (`verify-merge.test.ts`, "three parts, each a slice of unit, contract and job") |
| a unit with more than 200 test files runs on `bun test --parallel=<n>`, every file isolated, leasing n cores (`scripts/lib/coverage-schedule.ts`) | `cli` alone was the critical path. Bun folds the workers' coverage by function identity, so the reading is the one-process reading (`scripts/coverage-gate-parallel.test.ts`). `--no-isolate` was refused: which files share a worker is the clock's choice, and two suites went red that way |
| `--shard` deals units by measured core-seconds (`UNIT_SECONDS`), heaviest first | round-robin by name put `cli`, `jobs`, `testing` and `entity` in one shard; by weight `cli` gets a shard to itself |
| each unit's `bun test` gets the env minus every `docker/test-services.env` URL and `DATABASE_URL` | the pins are measured with no services, so a laptop that sourced the env file read a number of its own; and side-by-side units handed one `TEST_DATABASE_URL` would each clone and `DROP … WITH (FORCE)` `ultimate_test_template_w1` (`packages/testing/src/template-db.ts`) |

Local, not CI: one box, 8 cores, pinned to four with `taskset -c 0-3`, shared with other work, Bun 1.4.4.

| Run | Before (main's script) | After |
|---|---|---|
| `--all --shard 1/2` | 81 s | 249–286 s — `cli` alone, four workers |
| `--all --shard 2/2` | 402 s — `cli` one process, beside 15 units | 129–159 s — the other 31 units |
| `cli` alone | 432 s, one process | 286 s, four workers; 793 s user CPU |

The critical path moves from ~400 s to 250–290 s here. Not yet a CI number: the runner may be slower than this box, so `packages (1/2)` can still sit at the five-minute target. What is left is `cli`'s own tests — the `x upgrade` hop (30–72 s) and the scaffold `tsc` runs — not the gate.

## Measured, and what moved, 2026-11-07

Run 42323662996 (a green PR, 22 jobs, wall 389 s), per job and per step from the Actions API. Fixed
cost is small: checkout 3–5 s, setup 6–17 s (Windows 29 s), services ready 3–12 s. The time is the
work, and the work is single-pole:

| Job | Wall | Where it goes |
|---|---|---|
| `packages (1/2)` | 378 s | `cli` alone, 364.2 s on 4 workers (`ceil(664 files / 200)`): the run's end |
| `gate (live)` | 334 s | `live` 302 s, one serial `bun test`, with the six static steps beside it for their first 95 s (`errors` 95, `manifest` 97, `filesize` 61, `package-shape` 59, `boundaries` 57, `lint` 36) |
| `gate (e2e)` | 275 s | `typecheck` 20 s, `e2e` 229 s, serial |
| `windows` | 274 s | setup 29 s, lint 24, typecheck 23, seven unit steps ~105 s one process each, scaffold setup + verify 68 s |
| `reference-app-verify (examples/dummy)` | 261 s | the ratchet script, 242 s |
| `gate (unit-1/2/3)` | 256 / 223 / 179 s | `unit` 200 / 153 / 117 s: round-robin by file, not by time |
| six prose-blind jobs | ~1,120 runner-s | `windows`, `macos`, five `scaffold-smoke`, `fault-drills`, `container`, `compose-deploy` |

| Change | Why |
|---|---|
| `changes` job, beside `tested`: `scripts/ci-changes.ts` classifies `git diff --no-renames`; `heavy=false` only when every path is `wiki/**.md`, `docs/**.md` or root `*.md` | a prose-only diff re-proved ~19 runner-minutes of bytes it never touched. The six jobs skip on an explicit `false` only, so a red, cancelled or silent `changes` is a full run (`scripts/ci-workflow-changes.test.ts`) |
| the gate, `verify`, `packages` and every `reference-app-verify` never read it | `x verify merge` is red for a step no part reported, and `errors`, `manifest` and the citation tests read exactly these files; the docs site builds the wiki |
| not a workflow `paths:` filter | that leaves every check of the workflow pending forever; a skipped job concludes |
| `windows`: the seven unit steps are one `bun test --isolate --parallel` | ~105 s on one core of four; `x verify`'s unit step already runs `--parallel` green on the same runner |
| the bun install cache keyed on one resolution set, no `restore-keys` (`.github/actions/setup/action.yml`, held by `scripts/ci-workflow-shape-caches.test.ts`) | the fallback restored the previous lock's cache and saved it again with the new packages on top, so the entry only grew: 34 MB (2026-10-01) → 168 MB → 287 MB, restored in every job. Keyed on `bun.lock` whole until 2026-11-13, a release (7 in two days) rewrote every workspace version and cost a cold ~168 MB install in every job; since then the key is a digest of the lock's `"packages"` section alone, so only a real dependency change goes cold (plan 101 sweep 16, G6) |

Not done here, each with the measurement that decides it:

| What | Where | Expected |
|---|---|---|
| split `cli`'s files across two `packages` runners and fold their lcov | `scripts/coverage-gate.ts` | **blocked on Bun's lcov, measured 2026-11-07**: it carries `FNF`/`FNH` counts and no `FN:` records, so lines union exactly across runners and functions only as a per-file max, a lower bound. `db` whole against two halves folded: lines 8180/8428 both ways; functions 1197 → 1182 (−1.19 points) split by name, 1189 (−0.63) with each subject's tests kept together. `cli` clears the 95% bar on functions by 0.43, so a split reads red over unchanged coverage, or needs a lower bar. Reopens when Bun writes `FN:`/`FNDA:`. **Done 2026-11-17, below**: cut by weight band, and a pin that names the bound |
| `live` and `e2e` shardable across runners (`SHARDABLE_STEPS`), and a merge that can read a step skipped by path | `packages/cli/src/verify-shard.ts`, `verify-tests.ts`, `verify-merge.ts` | `gate (live)` 334 s → ~170 s on two; a prose-only PR could then skip `live` and `e2e` too. `live` split 2026-11-09, below |

## `live` in two shards, a static part, 2026-11-09

Measured on main (runs 42447766689, 42480668181, 42540901591), seconds per job: `packages (1/2)`
363–408 (`cli` alone, 392 s on four workers), `gate (live)` 333–347 (`live` 280–302, serial),
`packages (2/2)` 216–339, `gate (e2e)` 220–248, a `unit` shard 218–264. Wall 6 m 21 s – 7 m 10 s.

| Change | Why |
|---|---|
| `live` → `live-1`, `live-2`: `--only live --shard i/2`, every service in both | `live` was one serial `bun test` and `SHARDABLE_STEPS` already lists it; ~300 s → ~150 s a shard |
| every part running a step must supply its services (`scripts/lib/test-service-coverage.ts`) | a suite lands on the shard the sorted file list deals it, so "some part exports Redis" let a shard without Redis skip whatever Redis suite it got |
| a `static` part: the six static steps, `eval` and the steps that apply only to an app | a shard refuses a non-shardable step (`X_VERIFY_SHARD_INVALID`), so they left `live` |
| the static steps run BESIDE the first serial suite listed, not only `live` (`packages/cli/src/verify-run.ts`); `eval` is that suite in `static` | alone they were serial: the sum of six whole-tree scans, ~400 s. Beside `eval`, the slowest: `manifest` 99 s. Pinned by `verify-run-overlap.test.ts` |
| `packages` NOT re-sharded | `cli` is one unit and the critical path by itself; a third shard moves the other 31 units, not `cli`. The split is the row above (blocked on Bun's lcov) |

Expected: the gate's slowest part ~200 s; the run's end is still `packages (1/2)` at 363–408 s —
over five minutes until `cli` can be split across runners.

Re-measured 2026-11-09, Bun 1.4.4: is the `cli` split still blocked? Yes. A two-file probe still
writes `FNF`/`FNH` and no `FN:`/`FNDA:` records. Then all 778 of `cli`'s test files ran whole and in
two halves, each run `bun test --coverage --parallel=4` with no `TEST_*` URLs. The halves were folded
by `mergeFileCoverage` (`packages/cli/src/coverage-lcov.ts`), the fold `x verify merge` uses.
`cli`'s own sources:

| Run | Lines | Functions (hit / found) |
|---|---|---|
| whole, one `bun test` | 94.95 | 94.79 (5658 / 5969) |
| two halves, contiguous in sorted order, folded | 94.94 | 94.25 (5623 / 5966) |
| two halves, round-robin, folded | 94.94 | 93.57 (5576 / 5959) |

The tree was mid-edit and some suites were red in all three runs, so the whole run reads under CI's
96.07 / 95.48. The three runs share that tree, so the gaps between them are what matters.
Lines fold to within 0.01, as `mergeFileCoverage`'s comment says. Functions lose 0.54–1.22 points
(35–82 functions), because a file whose functions are split between the halves keeps only the
better half. CI reads `cli` at 95.48% functions, 0.48 points over the 95% bar: either split reads
red over unchanged code. The halves were also uneven (229–255 s against 407–449 s on a shared
12-core box), so a split by file count would not halve the wall time anyway. Reopens when Bun's
lcov carries function identity; until then `packages (1/2)` holds the run over five minutes.

## `cli` cheaper, not split: e2e suites out of coverage, 2026-11-09

Run 42717817244 (green PR, three `packages` shards): `packages (1/3)` 353 s, `cli` alone 338 s on
four workers; the next slowest jobs `gate (unit-3)` 288 s and `gate (e2e)` 266 s. `cli` was the
run's end on its own.

Where `cli`'s time went, local junit profile (759 `src` files, six workers, Bun 1.4.4): no single
file dominates — the top ten are 24% — but `./packages/cli` also runs `packages/cli/e2e/` (34
files, ~286 core-s) and the `.contract.`/`.live.`/`.job.` suites in `src` (~174 core-s), each
already run by its own gate step. `upgrade.e2e` 76 s, `six-deploys.e2e` 46 s,
`generate-sign-in.contract` 43 s, `sign-in.e2e` 33 s, `db-fix-truth.job` 32 s.

Measured on one frozen copy of HEAD, `coverage-gate.ts --package`, four workers, no services:

| Left out of every unit's coverage | `cli` | `cli` lines / functions | the other units |
|---|---|---|---|
| nothing (before) | 285 s | 96.15 / 95.46 | green |
| **e2e paths** (shipped) | **195 s** | 96.14 / 95.42 | `testing`, `http`, `admin`, `core`, `scraping` (the rest carrying e2e) green |
| every typed suite | ~126 s (−49%, six workers) | 96.04 / 95.56 | **red**: `jobs` 92.13 / 91.22 (its `.job.` suites are its tests), `mcp` 94.97 lines, five fixtures unimported (`X_COVERAGE_UNMEASURED`) |

| Change | Why |
|---|---|
| `testCommand` passes `--path-ignore-patterns` for each of `E2E_PATH_GLOBS` (`packages/cli/src/verify-tests.ts`) | the e2e step's own substrings spelt as globs — one definition read by the e2e step, the unit step and this gate (`verify-tests.test.ts`, `coverage-gate-parallel.test.ts`). An e2e suite drives a built app through a browser and child processes, which no in-process lcov sees |
| contract, live and job suites stay in | the third row |
| plain unit tests for what only typed suites reached (`compile-executable`, `generate-sign-in-fixture`, `client-emit-customer`, `static-cards-serve`, `dev-live-fixture`, `scaffold-typecheck-fixture`, `cdp-shot-page`) | `cli`'s unit-only reading now equals the all-suites one (lines 96.04 vs 96.03; functions 3 short of 5,883), so the third row is open for `cli` once `jobs` and `mcp` are |

Expected on CI: `cli` ≈ 338 × 0.68 ≈ 230 s, `packages (1/3)` ≈ 245 s; the run's end moves to
`gate (unit-3)` / `gate (e2e)`, ~5 minutes with the merge. `UNIT_SECONDS` is left for the next CI
refresh: `cli` at ~830 still gets a shard to itself.

Next lever, not done: **an on-disk embedded database restored from the PGlite snapshot.**
`pglite-snapshot.ts` serves only `memory://`; `x dev` and every `startDev`/`startDb` test boot
an on-disk data directory, an `initdb` each — ~3 s against ~1 s restored, measured 2026-11-09.
77 `cli` test files boot one (~256 local core-s). The change is `@ultimat3/db`'s `pgliteClient`
plus `runtime-queue.ts`'s `startDb`.

## Unit parts at one worker per core, timings carried over, 2026-11-14

On main 2026-11-14 (runs 43542607182, 43562415694) the three `gate (unit-N)` jobs took 254–338 s,
two of them past the 5-minute target in each run; `unit` alone was 200–276 s, printed as
"3 workers (budget 3.9 GB)" on the 4-core 16 GB runner.

| Change | Why |
|---|---|
| `gate` job `env: ULTIMATE_TEST_MEMORY_BUDGET: 5g` — 4 workers on the runner | the default budget is a quarter of RAM, for a laptop shared with an editor and other gates (`test-workers.ts`); a runner is the part's alone. 5 GiB is 4 × `WORKER_BYTES`, so the cores bound the width. `packages (1/3)` has run `cli` at 4 isolated workers on the same runner since 2026-11-05 |
| unit parts restore `.x/test-timings.json` (newest `test-timings-*`), upload theirs, `verify` merges and saves | the gate passes `--timings` and Bun starts a batch's slowest files first from it, but a checkout has no `.x/`: every batch began in sorted order and waited on the slow `scripts/*` files that sort last. Modelled on unit-2's 1289 files: ~46 s of batch tails at 3 workers, ~5 s longest-first. Order only — shard and batch membership stay a pure function of the sorted list |

Expected: unit-2 276 s → ~190–230 s, the part under 5 minutes. Estimated, not yet measured on a
runner; the first run's step table (`4 workers (budget 5.0 GB)`, the `unit` ms) is the proof.
Held by `scripts/ci-workflow-shape-unit-speed.test.ts`, which runs the merge step.

## ARM runners, measured and not adopted, 2026-11-16

`ubuntu-24.04-arm` is free for public repositories, so sweep 8c ran the gate parts, the package shards, `reference-app-verify` and `scaffold-smoke` on it twice (runs 43922474956 and 43923955231, the second with Chromium installed) against x64 main run 43903381662:

| Job | x64 | arm 1 | arm 2 |
|---|---|---|---|
| gate (unit-1) | 415 s | 273 s | 303 s |
| gate (unit-2) | 388 s | 269 s | 289 s |
| packages (1/3) | 394 s | 318 s | 333 s |
| gate (e2e) | 242 s | 153 s* | 282 s |
| reference-app-verify (examples/dummy) | 241 s | 175 s* | 291 s |
| scaffold-smoke (blogapp) | 124 s | 12 s* | 160 s |

`*` failed early, so it ran short.

- **No Chrome:** Google ships none for linux/arm64. Playwright's Chromium launches under the CDP driver, but three phone-frame e2e tests fail on it (pull-to-refresh, last-row clearance at 390×844), so the gate would test a browser adopters do not run.
- **Install cost:** installing Chromium costs 30–40 s per job.
- **Cache key:** the bun cache key carries no `runner.arch`.
- **Gain:** only `unit-1` and `unit-2` were faster both times.

The same imbalance is cut on x64 by weighting the shards (below), with one architecture, one browser, one cache.

## `cli` cut across runners, folded, 2026-11-17

`packages (1/3)` ran `cli` alone in 330-440 s against its 450 s `--unit-timeout` (run 44167916553:
418.8 s, 96.59 / 95.23), and about one run in three died `X_SPAWN_TIMED_OUT`. `cli` went from 888 to
1028 test files in four days: every cheaper `cli` would be overtaken within a week, so it is cut.

The fold, measured on one tree (`cli`'s 1035 coverage files, four isolated workers each, no
services). Lines are exact either way; functions keep each file's best part, a lower bound:

| `cli` | Lines (hit / found) | Functions (hit / found) |
|---|---|---|
| whole, one `bun test` | 96.60 (61805 / 63978) | 95.25 (7699 / 8083) |
| two parts, longest-first deal, folded | 96.59 (61796) | 94.25 (7606 / 8070) |
| **two parts, weight bands, folded** | 96.61 (61809) | 94.88 (7665 / 8079) |

| Change | Why |
|---|---|
| a unit whose coverage files weigh over `PART_MS` (800 s of `scripts/lib/ci/test-weights.json`) is cut into `ceil(weight / PART_MS)` parts, scheduled as `cli#1/2`, `cli#2/2` and dealt to the shards at their share of `UNIT_SECONDS` (`scripts/lib/coverage-parts.ts`, `coverage-units.ts`) | the cut follows the suite: a new file costs the weights' median, so the part count grows with no number edited. 800 s × ~1.26 under coverage, over four workers, is ~250 s |
| parts are WEIGHT BANDS — heaviest files to part 1, the many light files last — not longest-first | the light band is the unit tests, which reach nearly every function a heavy suite does; longest-first puts half of a file's callers in each part and loses three times the functions (table) |
| a shard judges nothing about a part: it writes the part's lcov, scoped to the unit's own source, to `.x/coverage-parts/` and uploads it; `packages (merge)` runs `coverage-gate.ts --merge` and judges the fold with the same `judge()`, bar and pins | the reading is one lcov either way (`renderLcov` → `readingOf`), so a cut unit cannot be judged by a second rule. `--package cli` and `--all` run every part on one machine and fold there: the laptop reads the runner's number |
| a part missing, or measured over another plan (`corpusHash` of its files, its `total`), is `X_COVERAGE_UNMEASURED` | a fold over the parts that happened to report would be a reading of a fraction |
| `cli` pinned on functions at the fold's number, lines at the bar (`scripts/lib/coverage-pins.ts`) | the fold can only read LOW (Bun names no function), never over the truth. The pin holds the fold where it is; `X_COVERAGE_PIN_STALE` deletes it once the fold clears 95%, i.e. once a unit test reaches what only a heavy suite does, or Bun writes `FN:` |
| four `packages` shards, not three | two `cli` parts of ~840 core-seconds each hold a shard alone; the other 31 units are two ~670 halves |
| `UNIT_SECONDS` refreshed from run 44167916553 | `cli` 1221 → 1675; `jobs`, `db`, `entity` widened onto two workers since |

Timing. Before: CI `cli` 418.8 s wall, 1675 core-seconds; on this box (`taskset` four cores,
load ~7) 498.5 s wall, 1911 CPU-seconds. After, the same two parts on two four-core sets of an
eight-core box another team loaded to 23-43: wall is not a measurement there (5 s test timeouts
fired in both), but CPU splits the parts 43 : 57 (1077 : 1421 CPU-seconds) — the light band costs
more under coverage than its weights say, ~0.4 s of isolation per file. Expected on CI:
`cli#1/2` ≈ 0.43 × 418.8 ≈ 180 s, `cli#2/2` ≈ 240 s, then `packages (merge)` ≈ 40 s of checkout,
install and a fold of two ~150 KB documents. The first run's `packages` logs are the proof; the
next lever is a per-file overhead in `planParts`' cost, so the bands balance at ~210 s each.

## Nothing checks `main` alone, 2026-11-19

Two jobs ran only on a push to `main`, and both went red on the merge of a green pull request
(#1272): `deploy-proof` (`docker/deploy-proof/held-job.sh` edited a registry shape `x new` no
longer wrote) and `tutorial-run` (Tutorial 2's `x db gen` line gained its tables). Each now runs on
a pull request too, over the paths it already depended on:

| Job | On a pull request | Cost |
|---|---|---|
| `deploy-proof` | when `scripts/deploy-proof-due.ts` finds a `VERDICT_PATHS` file in the diff (merge commit against its first parent, depth 2); none: the job runs its decision step and skips the rest. It inherits nothing — `main` still decides by the predecessor rule | ≤ 8 min, beside the gate, off the critical path |
| `tutorial-run.yml` | `pull_request.paths` equal to `push.paths`; the list gained `cmd-new*`, `cmd-db*`, `db-*` and `messages*`, where the tutorial output it diverged on lives | ~2.5 min, its own workflow |

`verify` is still the one verdict: neither job is in its `needs`, neither is required, and a
path-filtered workflow never leaves a check pending — a red one is a red check on the pull request.
`scripts/lib/health-tutorials.ts` reads `--branch main` alone, so a pull request's red is never
main's health. `scripts/ci-workflow-main-only.test.ts` holds the rule: a workflow pushed on `main`
with no `pull_request` trigger, or with different paths, fails unless it is a named publisher
(`wiki.yml`, `scorecard.yml`); a `ci.yml` job whose `if` runs on a push to `main` and not on a pull
request fails — each `if` evaluated for both events (`scripts/lib/workflow-if.ts`), never matched
as a substring.

## Fault drills, 2026-11-06

`fault-drills` asks one question no other job can: does the reference app keep the framework's
declared behaviour while a dependency fails (plan 101 / 40, `x drill`). Not a gate part — the gate
needs nothing, a drill needs a real Postgres — and reused through `tested` like every job a green
PR run already answered.

| Choice | Why |
|---|---|
| three of the eight drills | the 5-minute budget, measured locally 2026-11-06: `pg-blackhole` 67 s, `worker-sigkill` 49 s, `web-sigterm` 6 s. `pg-slow` 68 s and `pg-restart` 98 s held too; they run by hand |
| `redis-down`, `nats-down` not run | `examples/dummy` declares no `redis` tier and an in-memory transport: refused `X_DRILL_SERVICE_MISSING`, never green over nothing |
| Postgres alone | the only service the three dial |
| one document per drill, uploaded | the `--json` verdict is the evidence; the log gets each summary and every finding's fix |
| the reverted-fix proof is a test, not a CI drill | `packages/testing/src/drill-pg-blackhole.live.test.ts`, in the gate's `live` part: the unanswered-statement bound off through the pool's own seam turns `pg-blackhole` red |

## Windows, 2026-10-05

Plan 101 sweep 8 (`docs/plans/2026/10/04/101-squeaky-clean-sweep/08-windows.md`, W6): native
Windows — PowerShell, no WSL — is a supported platform, and a `windows-latest` job is what says
so. Free, because the repository is public. It is not a part of the gate and not a job beside it
in the sense this page forbids: its question is the platform, which no Ubuntu runner can answer.

| Rule | Why |
|---|---|
| `shell: pwsh` on every step; the setup composite installs in pwsh on Windows | Git Bash ships on the image and would run a bash dependency in silence |
| checkout with the runner's default `core.autocrlf` | that is a contributor's clone; `.gitattributes` has to make it LF |
| a path-heavy unit subset, `./`-prefixed, not the full suite | ~2× slower runner, 25-minute budget; bare (no `./`), `packages/core` also selects `examples/dummy/packages/core` |
| `continue-on-error: true`, outside `verify`'s `needs` | lands red first so the sweep's rows can watch it turn green; flipped to required in the diff that makes it green |

## Cheaper on every pull request, 2026-11-27

Measured over runs of 2026-11-24..27: a full pull-request run was ~120 billed runner-minutes and
6–7.5 min wall, and about one run in four was red. Plan 101 (`finish-ultimate-close-issues`), W13.

| Change | Why | Billed minutes, estimated |
|---|---|---|
| a plan's `status.yml` (`docs/**/*.yml`) is prose to `scripts/ci-changes.ts` | PR #1377 ran every heavy job for one tracker of 15 paths; only the gate's plan guards read it | a docs-and-plan PR: ~45 (the six heavy jobs and `packages`) |
| `packages` and `packages (merge)` skip on `heavy=false` | every suite of theirs that reads a page is a `unit` file the gate runs on every diff; a page moves no line of source, so only the coverage bar is skipped | a prose-only PR: ~25 |
| `scaffold-smoke` reads its rows from `changes` (`scripts/lib/ci/scaffold-matrix.ts`): three on a pull request away from the scaffold code, all eleven otherwise | eleven rows were ~28 a run | ~19 per such PR run |
| `ci.yml` runs in full nightly (`schedule`, 03:11 UTC); `ci-nightly.yml` keeps one `ci-nightly` issue open while it is red | the sample's blind spot — a shape-only regression from outside the scaffold code — surfaces within a night, never only in the Actions tab | +~120 a night |
| `flake-hunt.yml`: two rounds per suite, not three | a third `unit` round was ~20 of ~83 a night; seven nights still shuffle fourteen orders per suite | ~27 a night |
| the deploy workflows publish only when a shipped path changed since their last green run (until 2026-12-31, below) | a docs-only push rebuilt the demo image and redeployed the site | ~3 (demo) / ~1 (site) per such push |
| `codeql.yml`, an advanced setup that ignores prose and cancels a superseded PR run | default setup ran 112 times in 3.5 days, ~7 min each, docs-only pushes too | ~7 per prose-only push or superseded PR run |
| `lefthook.yml` pre-push runs `bun run changelog-check` (every git hook removed 2026-12-23: each repeated a CI check; `bun run preflight` is the on-demand run) | the changelog rules were among the reds; ~1 s locally | one avoided red round each |

Kept as they were: `reference-app-verify` (the docs site builds `wiki/`, and a job-level `if` cannot
pick one row of a matrix), and the `flaky` and `release-rehearsal` due checks (folding them into
`changes` saves at most ~2 runner-minutes on a pull request that changes no test and no stamp,
and would put both behind `changes` and move two guard tests). `scripts/lib/ci/test-weights.json`
is not regenerated in this change: run 46012186539's timings flatten the four `unit` shards from
283–295 s to 288 s each, ~7 s of wall, and put nine test files over `test-slow`'s 20 s budget with
no stated reason — those headers come first.

## Nothing waits for a matrix, and more shards, 2026-12-23

Eight green pull-request runs of 2026-12-21 (50761631378, 50782406314, 50787275288, 50791024531,
50794304962, 50800196273, 50805846086, 50817945128), from the Actions API: wall 396–489 s, mean 448.
Every run ended in one of two merges, behind the slowest runner of a shard set:

| Leg of the critical path | Seconds, range (mean) |
|---|---|
| queue of any job | 2–25 (8.5) |
| `tested` + `changes`, before any other job may start | 20–46 (32) |
| slowest `gate (unit-N)` of four | 319–387 (358); one step 204–361 (265) |
| `gate (e2e)`, one part | 277–346 (305) |
| slowest `packages (i/4)` | 285–405 (348); shard 2 alone 173–249 (207) |
| `verify` / `packages (merge)`, with their queue | 22–44 / 17–51 |
| fixed cost of a gate part | 27: checkout 4, setup 6, Postgres healthy 8 past setup, uploads |

Shards were balanced (means within 7%); runners are not. The same shard ran 204 s and 361 s, so a
count is sized for the slowest runner of the set, never for the mean.

| Change | Why |
|---|---|
| the gate's matrix is committed rows (`scripts/ci-gate-matrix.ts --write`), not `fromJSON` of `tested`'s output | that output was the only data `tested` carried on a pull request, and every part queued behind its queue, checkout and install for it. The rows stay the plan's: `scripts/ci-workflow-shape.test.ts` is red, naming the command, when they are not `x verify plan`'s groups |
| `tested` is skipped off a push | its question was already a push's alone; a skipped `needs` resolves at once. Named in `scripts/ci-workflow-main-only.test.ts`: a question, not a check |
| `changes` fetches trees and its own sources, installs nothing (`bun --no-install`) | 12–20 s → ~8 s expected: checkout 5.2 → ~2.5 s, dependency restore and install 3.6 → 0 |
| `unit` 4 → 7 shards | ~1,060 s of work a run: 265 → ~151 s a shard |
| `e2e` 1 → 2 shards, `typecheck` to `static` | `e2e` has been shardable since `SHARDABLE_STEPS` gained it. Dealt by count (no weights): 115 / 194 s of 309 s measured on one box, six-deploys (75 s) and sign-in (39 s) in one shard |
| `packages` 4 → 6 shards | three `cli` parts a runner each |
| `no-cache: true` on the composite's `setup-bun` | the download is 2 s where the restore was 3.1 s, and its entries held 1.1 GB of the 10 GB cache cap |

The shard count alone could not end `packages` sooner, for two reasons in how `cli`'s parts were cut
and run, both fixed the same day:

| Change | Why |
|---|---|
| a part of a cut unit runs on four workers (`partWorkersFor`, `scripts/lib/coverage-schedule.ts`) | its width was read from its file count (`FILES_PER_WORKER`), so `cli#1/3` — the 49 heaviest files — ran on ONE worker: 262, 348 and 361 s on a four-core runner in three runs |
| a file costs its weight plus 0.89 s (`FILE_MS`, `scripts/lib/coverage-parts.ts`), and `PART_MS` is 1100 s of that | the three parts weighed the same (546–558 s) and cost 324, 410 and 773 core-seconds: 0.54 × weight + 0.48 s a file, within 1%. The cut moves from 49 / 244 / 999 files (325, 417, 780 core-seconds by that rule) to 109 / 487 / 696 (509, 506, 507) |

Moving files between bands moves the function fold, a lower bound (2026-11-17, above). It read
96.32% / 94.64% before, against pins of 95 / 94.3; the reading after is the first run's
`packages (merge)`. Below the pin, the bands go back; the pin does not come down.

Expected, not yet run on a runner: 4,000 draws from the eight runs' own queues, fixed costs and
per-runner factors (the model reads the old layout as 432 s against the 448 measured). The last two
rows also assume a part's core-seconds spread evenly over its four workers; no quiet machine has
timed it:

| Layout | Wall, mean / p90 | `verify` | `packages (merge)` | under 300 s |
|---|---|---|---|---|
| before | 432 / 469 | 412 | 412 | 0% |
| the workflow alone | 389 / 464 | 267 | 389 | 0% |
| + `cli` parts on four workers | 294 / 321 | 267 | 272 | 67% |
| + bands cut by weight and file count | 283 / 301 | 267 | 234 | 89% |

After that the ends are level: `reference-app-verify (examples/dummy)` (217–284 s) and `windows`
(167–271 s) are the next to cut, and neither is a shard count.

Runners: 31 → 36 jobs on a pull request away from the scaffold code, under the organisation's 60
concurrent. Two runs at once are 72, so the second's last jobs queue for a runner.

### `actions-cache.yml`, hourly to daily

It was hourly for CodeQL's default setup, replaced by `codeql.yml` on 2026-11-27; no CodeQL entry
is in the cache. Its last 40 runs (2026-12-16 to 12-23) freed 0.52 GB between them and 25 freed
nothing, against 2 GB between its budget and GitHub's cap.

What filled the cache was 376 of its 712 entries, 5.7 of 8.0 GB, on `refs/pull/N/merge` for 68 pull
requests that were all closed. GitHub restores such an entry to runs of that ref alone, so nothing
could read them again. The script now deletes them: the ref matches exactly, and GitHub, asked for
that pull request by number, says `closed`. A state that cannot be read stops the run before the
first delete. Expected on the first run: 2.25 GB stays.

### Tokens

OpenSSF Scorecard, 2026-12-22: Token-Permissions 0, Dangerous-Workflow 0, Pinned-Dependencies 9.
`scripts/ci-workflow-permissions.test.ts` holds each rule below over every workflow.

| Finding | Decision |
|---|---|
| top-level writes: `actions-cache.yml`, `bench.yml`, `wiki.yml` (and `issues` in `registry-audit.yml`) | fixed: `permissions: {}` at the top, the grant on the job |
| job-level writes: `next-sync.yml`, `release-tag.yml`, `security-channel.yml` | needed, and warnings only. What was wrong beside them is fixed: a job whose token moves the repository no longer runs a dependency's install script (`bench` split in two; the advisory and prune jobs take Bun alone) |
| "untrusted checkout": `deploy-docs-site.yml`, `deploy-social-demo.yml`, `release-tag.yml` | false positive. The check reads the `ref` and not the job's `if`: each needs a green `ci` run, started by a push or a dispatch, of this repository, on `main` (or a release line). A fork's pull request starts none of them; the test evaluates each `if` against one. The score stays 0 on all three until the ref is spelt another way, which would buy no safety |
| `npm install -g npm@11.5.2` in `release.yml` | fixed 2026-12-24: the tarball is downloaded, held to a committed sha512 and installed `--offline`; npm bundles its own dependencies, so that one file is all of it. Scorecard matches `npm install` by name and may still list the line |

## Weights from eleven runs, not one, 2026-12-24

The first green runs on the 2026-12-23 layout: 51397808847, 51443991086, 51492580464, 51493047633,
51494474961, 51496632857, 51497574031, 51513053128, 51518377204, 51521944069, 51528462502. Seconds
per job; a merge (`verify` 13–30, `packages (merge)` 11–19) follows the first three rows:

| Job | Range (mean) |
|---|---|
| `packages (1/6)`, `cli#1/3` beside three small units | 230–371 (274) |
| the other five `packages` shards | 142–266 (196) |
| `gate (e2e-2)` / `gate (e2e-1)` | 224–260 (245) / 97–132 (112) |
| `gate (unit-N)`, the slowest of seven in each run | 211–266 (232) |
| `reference-app-verify (examples/dummy)` | 211–287 (239), `e2e` 137–179 of it |
| `windows` | 153–259 (228) |
| `deploy-proof`, when due | 250–284 (265), beside the gate |
| set-up, any Ubuntu job | checkout 3–5, setup 4–6, release tags 1–2, services 7–9 past setup |

A pull request's first attempt took 294–486 s, mean 376. All eight ended in `packages (merge)`, seven
of them behind `cli#1/3`. Set-up has nothing left to give and no two jobs build the same app: the
time was in three deals made on weights that were stale or missing.

| Change | Why |
|---|---|
| `scripts/lib/ci/test-weights.json` is each file's median over the eleven runs (`scripts/test-weights.ts` takes one directory a run) | it was one run of 2026-11-16: 850 of 5,082 files unknown to it, 365 of them `cli`'s. One runner is up to 35% off the mean, so one run is one draw. `test-timings-*` artifacts are kept 7 days, as the documents they pair with |
| a part of a cut unit is weighed by its files' weights alone, `PART_MS` 525 s of them | the parts cost 970, 704 and 564 core-seconds, 1.32, 1.25 and 1.26 of what they weigh on fresh weights, at 116, 513 and 713 files: the 0.89 s a file added on 2026-12-23 had fitted the stale weights, and it moved the cut onto the heaviest part |
| `packages` 6 → 8 shards; `cli` is four parts of ~140 s | on six, three parts of ~188 s left the slowest runner past five minutes with its queue and merge |
| `e2e` dealt on `scripts/lib/ci/e2e-weights.json` | no CI part times an `e2e` file, so the two shards were cut by count: 86 and 223 s of suite, `upgrade` (85 s) and `six-deploys` (52 s) in one. Dealt: 155 and 155 |

The same files run as often: over one tree, the seven, three and two gate shards and the 36
scheduled coverage units hold the same multiset of paths on the old weights and the new
(5,007 `unit`, 23 `contract`, 62 `job`, 275 `live`, 69 `e2e`, 5,363 under coverage).

`cli` folded from its four parts on one machine reads 96.5% lines and 94.79% functions, over its pin
(95 / 94.3); three parts read 94.86% functions on CI.

Expected, not yet run on a runner: 6,000 draws from the runs' own queues and runner factors.

| Layout | Wall, mean / p90 | `verify` | `packages (merge)` | under 300 s |
|---|---|---|---|---|
| before | 340 / 379 | 295 | 335 | 8% |
| after | 288 / 312 | 272 | 258 | 77% |

Runners: 36 → 38 jobs on a pull request away from the scaffold code.

Not done:

| What | Why |
|---|---|
| `reference-app-verify (examples/dummy)` in two, its `e2e` sharded | ~4 s of mean wall for a runner, and `x verify` judges a mostly skipped suite on a whole run only, so the split would lose a check |
| `windows` in two | ~6 s for a second Windows runner that repeats 35 s of checkout and setup |
| `scaffold-typecheck-shapes.contract.test.ts`, 39 s | one file is one worker: the shard that holds it waits ~25 s for it alone. Two parts in `SCAFFOLD_PARTS` end that |

## The weights were still November's, and `packages` queued twice, 2026-12-25

The section above says the weights file is the median of eleven December runs. That file never landed:
it was taken out of #1874 "for a pull request of its own", and the shard counts tuned to it stayed.
Until this change main dealt on one run of 2026-11-16. 433 of `cli`'s 1,409 coverage files were unknown
to it and weighed the median, so they fell into the last part.

Weights and `UNIT_SECONDS` are now from the ten newest green runs of main that ran everything:
51799736556, 51802474207, 51804652860, 51804891833, 51807593047, 51808037163, 51808312302, 51808684552,
51810003588, 51810539801. Seconds of suite at four workers, both deals priced on those same measurements:

| Shard | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
|---|---|---|---|---|---|---|---|---|
| `packages`, dealt on November | 125 | 128 | 171 | **277** | 103 | 122 | 77 | 172 |
| `packages`, dealt on December | 177 | 174 | 175 | 175 | 119 | 118 | 119 | 118 |
| `gate (unit-N)`, dealt on November | 143 | 140 | 142 | 131 | **158** | 132 | 151 | |
| `gate (unit-N)`, dealt on December | 144 | 142 | 142 | 142 | 142 | 142 | 142 | |

| Change | Why |
|---|---|
| the weights file and `UNIT_SECONDS` | above |
| a widened unit gets the weights as `--timings` (`scripts/lib/coverage-command.ts`) | its workers went by name, and `cli#1/4` ended on 72 s of `runtime-queue-replaced.test.ts`. Never a one-process unit: there the order is part of the reading |
| `packages` needs `tested` alone; each shard asks `.github/actions/changes` itself, as `deploy-proof` decides inside its job | a job that waits for another queues for a runner twice. `changes` works 11 s; the shards were created 96 s after a pull request's run began in the median of 15 runs, 530 at most (51805645663) |
| each shard leaves a receipt of the units it ran, and `packages (merge)` is red for a unit on none (`scripts/lib/coverage-receipts.ts`) | a shard judges its whole units itself. One that measured nothing was as green as one that measured everything, and the fold knows only the cut units |
| `verify` names the tree it tested (`tested-tree-<tree>`, a pull request's `-on-<the base's tree>`: its jobs skip by the diff), and `x ci tested` lets that decide | a pull request's run tests the merge, and the command compared the head: 26 of 50 pushes carried a tree a green run had tested, 19 were recognised |
| `tutorial-run`, `upgrade-fixtures` and `workflow-lint` are keyed by SHA on main | the second of two merges ended the first one's run |
| the weekly run is red when the weights are over 21 days old | nothing said so for five weeks |

Which would have shown it earlier: the age, from 2026-12-07 on, and the coverage gate's own lines, which
print each part's seconds: `cli#4/4` at 345 beside 102 to 169.

Replayed over real runs, each with its own queues and its own runners' speeds:

| Mean wall, s | as it was | new deal | and `packages` asks at once |
|---|---|---|---|
| 15 pull-request runs | 833 | 751 | 691 |
| 9 runs of main | 554 | 520 | 520, `tested` is waited for as long |

Expected, not yet run on a runner. The first runs say: `packages (4/8)` under ~215 s, `packages (merge)`
green, and `created_at` of the shards equal to the run's start on a pull request.

Every file runs as often as before: old and new weights deal the same files, each once, over the gate's
shards and over the coverage units.

The cut moves the folded function count, a lower bound. On one machine the new parts fold to 96.56% lines
and 94.8% functions for `cli` (pin 95 / 94.3) and 86.87% / 91.44% for `scripts` (pin 86 / 91). No other
unit is cut, so no other reading depends on the weights.

Not done:

| What | Why |
|---|---|
| CodeQL `trap-caching: true` | it is on by default. Main's log says `Skipping upload of TRAP cache for javascript as it is too small` (under 10 MB), so there is nothing to restore |
| CodeQL's `actions` language behind a path filter | a check would become conditional, and code scanning warns on every pull request that lacks a configuration main has |
| weights for `live` | the `live` parts end no run, and their files' times are recorded nowhere: `x verify` passes `--timings` to the parallel suites alone |
| `input-growth.test.ts` in three | it starts first now, so it is a tail only where it alone is longer than its shard, 175 s. It took 172 s in one run of ten |

## A sample proves the rows it ran, and a merge asks its shards alone, 2026-12-27

From the review of #2064. Seconds are run 52065642347's, a push to main that ran everything.

| Change | Why | Costs or saves |
|---|---|---|
| a push that reuses a run asks GitHub for that run's jobs and runs the scaffolds it left out (`scripts/ci-scaffold-rows.ts`). It says which, or `all`; no answer, for any reason, is every row, unless `changes` confirmed that the diff is prose (`heavy` is `false`): then none. A push of prose whose diff `changes` could not read runs them too | a green run of three rows was taken for all eleven, so a shape-only regression waited for the weekly run | a pull request: 0. Such a push: eight rows, 1,049 runner-s, ~3 min of wall where a reused push took 26 s |
| every `packages` shard leaves a receipt, one with prose alone says so, and `packages (merge)` always runs over them. Green without a fold only when all of them say prose | it was skipped on the answer `changes` had found for itself. A shard that could not read the diff ran, and its parts of a cut unit were judged by nobody | a code diff: 0. A prose diff: 22 runner-s, beside a gate of minutes |
| `packages (merge)` is green only where the result of `packages` is `success`, and names the shard that is not where GitHub answers | a receipt says what was measured. That its shard ended it cannot say: one that is re-run and dies leaves the receipt of the attempt before | 0 when green; ~1 s when red |
| exactly one receipt of each shard of one split, and of a shard that ran again the newest attempt's files alone (`scripts/lib/coverage-receipts.ts`, `coverage-attempts.ts`) | receipts were one union: a unit the new attempt no longer ran still counted, and `1/2` beside `1/1` were two of two | 0 |
| `coverage-part-*` and `verify-part-*` are kept 31 days, from 1 and 7 | one job can be re-run for 30 days, and its merge needs what the other jobs uploaded | ~370 KB a run, ~1 GB at 90 runs a day; a public repository is not billed for it |
| a shard installs after the question, with Bun alone before it; the setup composite is told that Bun is there (`bun: present`) | eight shards installed everything to learn that a README has no coverage | a prose diff: ~6 s on each of eight runners. A code diff: 0, Bun is asked for once as before |
| any run but a pull request's first attempt is in a concurrency group of its own, by run id, in all five workflows | a group holds one running and one pending run, and a newer one takes the pending one's place. Keyed by SHA, a schedule and a dispatch behind the push of one commit lost one of them | 0; two runs of one commit are now side by side |
| the `flaky` job reads both lists of its plan before it uses them | as `done < <(jq …)`, a plan that could not be read was no file to run, and green | 0 |

Nothing relied on two runs of one commit excluding each other: `test-timings` are saved by run id and
attempt, the deploys are grouped by the event that started `ci` (one group each since 2026-12-31), `release-tag.yml` cuts in a group of its
own, and `release.yml` reads the push's run.

A shard with prose alone writes its receipt before anything is installed (one with code installs
first), so `scripts/lib/coverage-receipt-write.ts` imports nothing of the workspace: there
`@ultimat3/schema` is not found.

## One release line, 2026-12-24

Only the latest major is released, from `main`. The lane an older major had (`release/<major>.x` in
two triggers, a check in `release-tag.yml`, `scripts/lib/release-lane.ts`) is gone. What refuses an
older major now:

| Where | Refuses |
|---|---|
| `release-tag.yml`, trigger and `if` | cuts from `main` alone. `workflow_run` runs main's copy, so it holds an old line whose own `ci.yml` still runs |
| `release.yml` `check` | a tag whose commit is not on `main` (a prerelease: `main` or `next`), and a version whose major is under npm's `latest` (`scripts/dist-tag.ts`, `X_RELEASE_VERSION_INVALID`), both before the publish job |
| `scripts/release.ts` | a bump on any `release/*` branch (`X_RELEASE_BRANCH_NAME`), or of an older major than `origin/main` stamps |

A checkout of an older major is not audited either: `scripts/registry-audit.ts` answers `git switch
main` there, never `npm dist-tag add … latest` (`scripts/registry-audit-older-major.test.ts`). The
`maint-<major>` tags it used to ask for are still on npm; nothing reads or moves them.

A tag runs its own copy of `release.yml`. One pushed by hand on an old line, and dispatched there by
hand, still publishes under that line's `maint-<major>`, never `latest`; no file on `main` can stop it.

## The other workflows

Moved out of root `CLAUDE.md` on 2026-11-03 to make room for the facts `AGENTS.md` carried alone
when it became a symlink to `CLAUDE.md`. `ci.yml` runs on pushes to `main` and `next`.

| Workflow | Trigger → what it does |
|---|---|
| `release-tag.yml` | green `ci` push of a release commit to `main` at an untagged version → annotated tag, Release, `release.yml` dispatched |
| `release.yml` | that dispatch or a **published** Release → npm via OIDC, after `check` |
| `registry-audit.yml` | daily, or dispatched on `main` (on another branch it is skipped, since 2027-01-01) → a `registry-drift` issue on disagreement, retitled to the current gap, closed by the next clean run |
| `actions-cache.yml` | daily (05:37 UTC; hourly until 2026-12-23, below) + dispatch → `scripts/actions-cache-prune.ts --apply`: deletes cache entries a newer one supersedes; one `actions-cache` issue while over the 8 GB budget, closed by the next clean run (added 2026-11-18, when CodeQL's ~1.1 GB overlay base per `main` push filled the 10 GB cap) |
| `deploy-social-demo.yml` | green `ci` on `main`, of a push or dispatched → the demo image, of the newest commit `ci` passed alone (2026-12-31). Started by hand it asks for that green `ci` run as well (2027-01-01): the app's own check was enough, with the rest of `ci` still running or red |
| `deploy-docs-site.yml` | green `ci` on `main` → `dummy/docs-site`'s static build on GitHub Pages, of the newest commit `ci` passed alone (2026-12-31); **inert** — every job skipped — until the owner sets the `DOCS_SITE_ORIGIN` repository variable (`scripts/ci-workflow-shape-docs.test.ts`) |
| `wiki.yml` | push to `main` → the wiki |
| `tutorial-run.yml` | weekly (Sunday 05:29 UTC, added 2026-11-19, so `scripts/health.ts`'s `tutorials-run` row reads a newest `main` run under 8 days old), push to `main` or a PR touching a tutorial, a generator, `x new`, `x db` or the CLI's messages → tutorials 1–4 fence by fence, `X_DOC_TUTORIAL_DIVERGED`; never in `ci`, never required (on PRs since 2026-11-19, below) |
| `bench.yml` | weekly + dispatch → re-measured first-hour/http-hello JSON, and the pages that state those figures, as one PR on `bench/re-measured`, replaced by the next run; measured and written under a read-only token, published by a second job that runs no package's code (2026-12-23) and copies the files `PUBLISHED` names out of an artifact unpacked outside its checkout (2026-12-30: until then the pages were nobody's job, so every PR opened red), and only when this attempt uploaded one; never in `ci`. No `release` trigger: a Release `release-tag.yml` creates with `GITHUB_TOKEN` starts no run, so it never fired. Needs Actions allowed to create pull requests (repository and organisation Actions settings); the cost is that required reviews must come from CODEOWNERS, which the bot cannot satisfy. Both 2026-11 runs were refused the PR; a refusal now says so and prints the `gh pr create` that opens it by hand, never the approve switch as the remedy |
| `workflow-lint.yml` | push or PR touching `.github/**` → zizmor 1.32.0 at `medium` and above, online audits (impostor commits, advisories) included; a deliberate finding is suppressed in place with its reason. Its own workflow so a path filter can gate it; not a required check, so the filter never leaves one pending (added 2026-11-09) |
| `scorecard.yml` | push to `main`, weekly, a change to `main`'s rules → the OpenSSF Scorecard run, published to the Scorecard API the README badge reads (`publish_results: true`); never gates a merge (added 2026-11-10) |
| `security-channel.yml` | daily → asks whether private vulnerability reporting is on, and opens one `security-channel` issue when it is not (added 2026-11-10) |
| `upgrade-fixtures.yml` | a PR or `main` push touching templates, codemods or upgrade code, weekly, dispatch → one row per past release: scaffold at that version, `x upgrade` to HEAD served from a loopback registry, its gate; `X_UPGRADE_FIXTURE_*`. Its own workflow: a red baseline must not block merges, and every row needs npm (added 2026-11-15) |
| `flake-hunt.yml` | weekly (Monday 02:23 UTC, nightly until 2026-11-28), dispatch with an optional `seed` → `unit` and `live` four rounds each, file and test order shuffled by `bun test --randomize --seed`; one `flake-hunt` issue per failing test, found again by its title, carrying the seed and the rerun line (`scripts/flake-hunt.ts`). An open issue whose test ran and passed in all four rounds has its recorded seeds replayed on the test's file (the `replay` job, `main` alone, over at its first step when no issue is open), and is closed by the second such hunt in a row, 8 orders, when nothing else was written on it since the first (since 2027-01-01; a person closed them before). Not a gate, outside the 5-minute budget; `issues: write` on the filing job alone; its conclusion is `scripts/health.ts`'s `flake-hunt` row (added 2026-11-15) |
| `compat.yml` | weekly (Sat 03:41 UTC) + dispatch → the gate's `unit` and `live` on Bun latest and canary, Postgres 16/17/18 and Solid's newest 1.x, 30 jobs; one `compat` issue per red cell, closed by its next green run (`scripts/compat.ts`). Not a gate; `issues: write` on the filing job alone; its conclusion is `scripts/health.ts`'s `compat` row (added 2026-11-16) |
| `ci-nightly.yml` | a scheduled `ci` run on `main` finishing → one `ci-nightly` issue naming the red jobs, retitled and commented each red night, closed by the next green one; no checkout (added 2026-11-27) |
| `codeql.yml` | push to `main` or a PR, prose (`docs/**`, `wiki/**`, `**/*.md`) ignored, daily (04:13 UTC; weekly until 2026-12-25) → CodeQL for `javascript-typescript` and `actions`, a PR incrementally over the daily run's database; replaces the repository's default setup, which must be switched off once it lands (added 2026-11-27) |
| `next-sync.yml` | weekly (Sun 04:41 UTC) + dispatch → merges `main` into `next`, pushes, dispatches `ci.yml` there (a job-token push starts no workflow); a conflict, or a merge carrying `.github/workflows/` changes the job token may not push, fails the run and opens one `next-sync: main is not merged into next` issue (with the maintainer's exact push command), closed by the next clean run; an optional `NEXT_SYNC_TOKEN` secret (contents + workflows write) lets it push those too. The merge job reads only; `contents: write` + `actions: write` on the push job (no repo code), `issues: write` on the report job (added 2026-11-16). A blocked week stays red: #1747 would have ended it green with the issue open, so a hand-closed issue read as a healthy `next`, and the reason given, a required check, is not so (`main` requires `verify` and the review) |

## Where a pull request's minutes go, `As of 2026-12-29`

Read off 220 `ci.yml` runs of 2026-12-22 to 29, before the changes beside it.

| Found | Measured | Changed on 2026-12-30 |
|---|---|---|
| a `git fetch` inside `actions/checkout` that goes silent | 21 of 7,565 checkouts, 81 to 449 s each, none between 24 and 80 s: one run in ten had one | cut after 20 s of silence and asked again (`GIT_HTTP_LOW_SPEED_*`, held by `scripts/ci-workflow-stalled-fetch.test.ts`) |
| the last job to end is a `packages` part | 292 to 393 s a run; one part held 105 test files nobody had weighed | an unweighed file costs the mean, not the median, and the weights are new. Replayed over 14 green runs: that part 262 to 166 s, the run 345 to 325 s |
| an older commit's docs site published over a newer one | twice in 374 | only the newest commit of `main` that `ci` passed is published, asked of `ci`'s own runs; an older one is skipped. A deploy that ended red is run again by hand. One run at a time, whatever started it, and each waits its turn (`queue: max`). What is live, and what changed, is not asked (2026-12-31): that had passed over 46 of 342 demo runs and 37 of the site's since 2026-11-28, and took a record of the last publish, which a run that failed after its push made wrong |

## What the bots filed and nobody closed, `As of 2026-12-30`

| Found | Measured | Changed |
|---|---|---|
| `bench.yml`'s weekly pull request opened red (`X_BENCH_CLAIM_STALE`): it carried new JSON and last week's prose | #2155, red on nothing else. Each of the 7 measurements ever committed, replayed over today's pages: 26 to 29 stale figures, 0 after `--write`; the one whose first `verify` had failed is not written, which the job reports | the measuring job writes the pages too, all of them or none |
| `flake-hunt` issues are opened and never closed | 54 open, 20 of them red in the newest hunt. Over 24 hunts (86 orders of `unit`, 84 of `live`) 93 tests failed, and failed again 313 times; the longest quiet spell before one was 8 rounds. A bound of 8 closes one of 67 too early, 9 none of 50, 16 none of 39 | at first nothing: a close after 16 was built and taken out (2026-12-31), for it needed a red round to name every test that failed, and Bun's output does not promise that. Since 2027-01-01 a close needs the test named as passed, in the JUnit report each `bun test` of a round leaves, so a test that was renamed, skipped or lost with its process closes nothing, and nor does one whose title was cut short. After 8 such orders, in two hunts that follow one another with no other word on the issue between them, and the recorded seeds green on the file alone. It is read again right before the close, and left open when it changed since its seeds were replayed. The one in 67 that is too early reopens by itself at its next failure |
| a `flake-hunt` issue quoted the twelve lines above `(fail)`, cut by the rule for a whole output | of the 55 issues of 2026-12-28 and 29, 35 said nothing but `[redacted]`: one test had printed a secret's name and a quote it left open. Others held only the annotations Bun repeats for GitHub | each failure's own text from the JUnit report, redacted alone (2027-01-01). A process that left no report is still read off the console |
