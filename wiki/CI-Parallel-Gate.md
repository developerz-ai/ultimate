# CI: the gate across parallel jobs

`x verify` is the gate on a laptop (its `budgets` step builds when the stats are stale): one
process tree, bounded to a memory budget. On CI, where wall time is what a pull request waits on,
the same gate splits across jobs — each step runnable on its own, the parallel test steps sharded —
and one aggregate job folds the parts back into the one verdict. Green means exactly what the local
gate's green means: every step, over the whole tree, passed.

## Every step is its own command

`x verify --only <step>[,<step>…] --json` runs just those steps, in one process, paying nothing
for the others (no app load for a step that does not need one, no test run for a static step). Its
JSON is a *part*: `x verify merge` reads it back.

| Step | One job runs | Needs |
|---|---|---|
| `typecheck` | `x verify --only typecheck --json` | nothing |
| `lint` `boundaries` `filesize` `package-shape` `errors` | `x verify --only lint,boundaries,filesize,package-shape,errors --json` | nothing |
| `unit` | `x verify --only unit --shard i/n --json` | nothing (PGlite in process) |
| `contract` | `x verify --only contract --shard i/n --json` | nothing |
| `job` | `x verify --only job --shard i/n --json` | nothing |
| `live` | `x verify --only live --json` (or `--shard i/n`) | the test services (`docker/test-services.env`): Postgres (`TEST_DATABASE_URL`), the logical + TLS server (`TEST_REPLICATION_URL`, `TEST_TLS_REPLICATION_URL`), pooler, standby, Redis, NATS, S3 — one process per runner |
| `e2e` | `x verify --only e2e --json` (or `--shard i/n`) | the static build (`x build --target static --no-preflight`), Chrome — one process per runner |
| `eval` | `x verify --only eval --json` | nothing; baselines committed |
| `drift` `contract-diff` | `x verify --only drift,contract-diff --json` | nothing |
| `budgets` `seo` `i18n` `policy` | `x verify --only budgets,seo,i18n,policy --json` | the static build — `budgets` weighs `.x/build-stats.json` |
| `manifest` `roadmap` | `x verify --only manifest,roadmap --json` | nothing |

The grouping is yours: any split works as long as every step lands in exactly one part (or, for a
sharded step, in shards `1..n` exactly once). `x verify merge` refuses anything else.

## `--shard i/n` — the parallel test steps

```bash
x verify --only unit --shard 2/4 --json > part-unit-2.json
```

- Only with `--only`, and only over the test steps: `unit`, `contract`, `live`, `job`, `e2e`
  (any other step is `X_VERIFY_SHARD_INVALID`). `live` and `e2e` stay ONE process inside a shard —
  serial means one replication slot and one browser per machine, and each runner starts its own
  services — so when sharded, their shards split across runners, never across workers.
  This repository's CI runs `live` on three runners and `e2e` on two, `As of 2026-12-23`. Split a
  suite when its part is among the slowest jobs of a run; before that a second runner costs minutes
  and saves no wall clock.
- The split is a pure function of the step's **sorted** file list, `n` and the `--timings` file
  when given: round-robin by default, so job 2 of 4 is the same files on every runner and on your
  laptop. `--timings <file>` — `{ "path": ms }`, or any JSON object whose `files` is that map
  (Bun's own `--update-timings` file is one) — deals longest-first instead: every file, heaviest
  first (ties by path), to the lightest shard so far (ties to the lowest index). A file the timings
  do not know costs their median; timings that know none of the step's files deal exactly
  round-robin. **Commit the file** and pass the same path to every shard: the deal is then as
  reproducible as round-robin. A per-run cache (`.x/test-timings.json`) restored in one job and not
  another splits two ways — `merge` names the file that ran twice or nowhere. Stale timings cost
  balance, never a verdict.
- **An app's `unit` step deals whole processes, not files.** Its suite runs as processes of at most
  16 files, the tests of a directory together, and a file's function coverage is the best one process
  reached. So a runner gets whole processes, by the sum of their files' timings (by their number of
  files without any), and `merge` prints the number one machine prints. An app with fewer processes
  than shards leaves a shard empty, which is no error.
- The part's JSON carries `data.shard` (`index`, `total`, and per step the `corpusHash` of the whole
  list plus the `files` this shard ran), and each step carries the same facts as `steps[].shard`.
- A shard whose slice is empty, or ran only skipped tests, is not red: the zero-tests floor
  (`x.verify.json`) is applied by `merge`, on the counts summed over every shard.
- An app's coverage floor is not judged by a shard — one slice cannot hold it. The shard is green
  on coverage and carries what it covered in `data.coverage.unit.facts`; `merge` folds every shard and judges
  once (`X_COVERAGE_BELOW_FLOOR`). Shards that carry nothing fold to 0%, never to a skip. The merged
  document has the numbers of a split `unit` step in `data.coverage.unit`.
- Under `--json` each finished step is one line on stderr (`{"step":"unit","ok":true,"ms":61250}`),
  so a cancelled job's log ends on the last step that finished. Redirect stdout only.
- A red shard reproduces locally with the same flags.

## `x verify merge <part.json…>` — the verdict

```bash
x verify merge parts/*.json --json
```

Reads each part (the **last** JSON line of the file, so an older scaffold's `bun run check --json` output works too) and
answers the gate:

- every step of the gate appears — `X_VERIFY_MERGE_INCOMPLETE` names a step no part ran;
- a sharded step has shards `1..n` exactly once, all with one `corpusHash` — a missing shard, a
  duplicate, or two corpora (jobs on different commits) is named;
- and their `files` partition that corpus: a file in two shards, or in none (the union does not
  hash to `corpusHash` — shards split by two rules, one with `--timings` and one without), is named;
- the zero-tests floor is applied to each sharded step's summed counts;
- an app's coverage floor is applied to the fold of a sharded `unit` step's `data.coverage.unit.facts`,
  once the set is whole: over a gap named above, no coverage is given or judged;
- a red step in any part is red here, with its findings and output kept.

The merged document has no `notAGateRun` — it is the gate's answer — and its `durationMs` is the
slowest part's, which is the wall time CI waited. A part that is not an `x verify --json`
document is `X_VERIFY_MERGE_INPUT` — and so is a step whose `durationMs` is not a number or whose
`findings` are not each a `code`, `cause` and `fix`.

## `x verify plan` — the parts, as data

`As of 31.17.0`. `x verify plan [--parts n] --json` answers the split instead of a workflow spelling
it: `data.matrix` is a GitHub `strategy.matrix`, one row per part —
`{ part, only, shard?, needs }` — derived from `VERIFY_STEP_NAMES`, so a step the gate gains lands in
a part with no workflow edit. Pure: no file read, nothing started.

```text
$ x verify plan --parts 4
unit-1  x verify --only unit,contract,job --shard 1/1  (database)
live-1  x verify --only live --shard 1/1  (services)
static  x verify --only lint,boundaries,filesize,package-shape,errors,exercise,eval,drift,contract-diff,budgets,seo,i18n,policy,manifest,roadmap  (none)
e2e  x verify --only typecheck,e2e  (database)
```

| `--parts` | Layout |
|---|---|
| `1` | `gate`: every step on one runner, `needs: services` |
| `4`–`64` (default `4`) | `static` and `e2e` (`typecheck` + `e2e`, the two slow unsharded steps) whole; the rest of the runners split between shards of `unit,contract,job` and of `live`, the unit group taking the odd one |
| `2`, `3`, `0`, `65`+ | `X_CLI_BAD_FLAG` — two or three runners cannot hold this layout |

`needs` is a level, not service names: `none`, `database` (the test Postgres alone) or `services`
(every test service) — the compose file is the app's, and the workflow is the one place its names are
spelled. **`x new`'s `.github/workflows/ci.yml` reads it**: a `plan` job runs
`bun run verify plan --parts 4 --json` and hands `.data.matrix` to the `gate` job by `fromJSON`;
each part runs `bun run setup`, starts what its `needs` asks for, runs
`bun run verify --only "$ONLY" ${SHARD:+--shard "$SHARD"} --json` and uploads the document, red or
green; `verify` downloads every part and runs `bun run verify merge`. An app scaffolded before 31.17.0
keeps its one-job workflow, which still works; to adopt, copy a fresh scaffold's
`.github/workflows/ci.yml`.

This repository's own `ci.yml` commits the rows instead, `As of 2026-12-23`: a job that prints a
matrix is a job every part waits on, 20-46 s before the first test. `bun run scripts/ci-gate-matrix.ts
--write` takes the plan's groups and `needs`, cuts each into the shards its measured time asks for
(seven unit, three live, two e2e), puts `typecheck` with `static` and names each row's test services;
`scripts/ci-workflow-shape.test.ts` is red while the rows are not its answer. Every shard passes `--timings <weights>`, the file its row
names: `scripts/lib/ci/test-weights.json`, each file's median wall ms over the last ten or so green
runs, written by `bun run scripts/test-weights.ts <artifacts-dir>…` (one directory a run; the download
command is its header) and held canonical by `scripts/lib/ci/test-weights.test.ts`;
`scripts/lib/ci/e2e-weights.json` for the two `e2e` shards, which no CI part times. `As of 2026-12-24`
seven weighted `unit` shards are predicted at 146-152 s each, and two `e2e` shards at 155 s where a
split by count ran 86 and 223 s.

### How much of the gate a commit owes

`As of 2026-12`. The `plan` job `x new` writes answers one of three, and any doubt is `full`:

| `scope` | When | What runs |
|---|---|---|
| `tested` | a first push run of a tree its pull request already proved ([`x ci tested`](#a-push-a-green-pr-run-already-tested)) | nothing else |
| `prose` | only `.md` files in the root, `docs/` or `wiki/` changed since the nearest ancestor a green push run proved | one job: `bun run verify --changed --base <that commit>` |
| `full` | everything else, a re-run and the weekly run always | every part |

`verify` is skipped only where another job proved the tree; a `plan` job that failed leaves it red. If a
page of your app renders files from `docs/` or `wiki/`, take that directory out of the pattern in
the workflow's `scope` step. A workflow scaffolded earlier: copy the `scope` step, the `prose` job and the
two conditions from a fresh `x new`; `x upgrade` (codemod `ci-dead-plan`) fixes the failed-plan case
in place.

## A GitHub Actions workflow, by hand

The same shape with a matrix you write yourself — for a split the plan does not make:

```yaml
name: ci
on: [push, pull_request]

jobs:
  part:
    name: ${{ matrix.name }}
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false # every part must upload, red or green: merge decides
      matrix:
        include:
          - { name: typecheck, only: typecheck }
          - { name: static, only: 'lint,boundaries,filesize,package-shape,errors' }
          - { name: unit-1, only: unit, shard: 1/4 }
          - { name: unit-2, only: unit, shard: 2/4 }
          - { name: unit-3, only: unit, shard: 3/4 }
          - { name: unit-4, only: unit, shard: 4/4 }
          - { name: contract-1, only: contract, shard: 1/2 }
          - { name: contract-2, only: contract, shard: 2/2 }
          - { name: job, only: job, shard: 1/1 }
          - { name: tail, only: 'eval,drift,contract-diff,manifest,roadmap' }
          - { name: built, only: 'e2e,budgets,seo,i18n,policy', build: true }
          - { name: live, only: live, postgres: true }
    env:
      TEST_DATABASE_URL: ${{ matrix.postgres && 'postgres://postgres:postgres@localhost:5432/postgres' || '' }}
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - if: matrix.postgres # live needs logical replication: a service container cannot pass -c
        run: |
          docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:17 -c wal_level=logical
          until docker run --rm --network host postgres:17 pg_isready -h localhost; do sleep 1; done
      - if: matrix.build
        run: bunx x build --target static --no-preflight
      - name: x verify (one part)
        run: |
          bunx x verify --only '${{ matrix.only }}' \
            ${{ matrix.shard && format('--shard {0}', matrix.shard) || '' }} \
            --json > "$RUNNER_TEMP/part.json" || true
      # Outside the checkout: the file is open and empty while the part runs, and `lint` walks the tree.
      - uses: actions/upload-artifact@v4
        with: { name: 'part-${{ matrix.name }}', path: '${{ runner.temp }}/part.json' }

  check: # the one required status check
    needs: part
    if: always()
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - uses: actions/download-artifact@v4
        with: { pattern: 'part-*', path: parts }
      - run: bunx x verify merge parts/*/part.json
```

Make `check` the single required status. A job that crashed before uploading its part is not a
pass: its steps are missing and `merge` names them.

## A push a green PR run already tested

Merging a green pull request whose base has not moved since its run pushes a tree CI has already
tested. `x ci tested` says so — `data.tested` — and every job that run answered skips. As of 2026-11, 55
of this repository's last 81 pushes to `main` were such a tree.

| `tested: true` needs | Why |
|---|---|
| the subject ends `(#N)` | only a merge of PR N is a candidate |
| PR N merged as **this** commit | a `(#N)` typed by hand proves nothing |
| its head is in this repository | a fork writes its own workflow; its green is not reused |
| the newest same-repository run on that head that did not conclude `skipped` concluded `success`, under `--max-age` (default `24h`) | a run that skipped every job judged nothing, so the one before it decides; the runner image and the registry move |
| the tree that run tested is this tree | a base that moved after the run is an untested merge. The run says its tree with an artifact, below; without one the head's tree is compared, which a branch behind its base never matches |
| the base that run named, `-on-<tree>` in the artifact, is this commit's parent, tree for tree | the run skipped jobs by what the pull request changed on THAT base; over another one the push changes more than it looked at. A run that named no base skipped nothing by a diff, and is not asked |
| what the run recorded was read whole | past 100 artifacts, or with a `tested-tree-` name that holds no tree, the part not read may name another one |

Any doubt — a condition unmet, `gh` absent, an API that did not answer — is `false`: a full run.
The command exits 0 on every answer.

```yaml
jobs:
  tested:
    runs-on: ubuntu-latest
    permissions: { contents: read, actions: read, pull-requests: read }
    outputs:
      tested: ${{ steps.tested.outputs.tested }}
    steps:
      # Only a push asks. Never a release commit: what publishes is a run of everything.
      - if: github.event_name == 'push' && !startsWith(github.event.head_commit.message, 'release')
        uses: actions/checkout@v4
      - if: github.event_name == 'push' && !startsWith(github.event.head_commit.message, 'release')
        uses: oven-sh/setup-bun@v2
      - if: github.event_name == 'push' && !startsWith(github.event.head_commit.message, 'release')
        run: bun install --frozen-lockfile
      - id: tested
        if: github.event_name == 'push' && !startsWith(github.event.head_commit.message, 'release')
        env: { GH_TOKEN: '${{ github.token }}' }
        run: |
          bunx x ci tested --repo "$GITHUB_REPOSITORY" --json > tested.json
          echo "tested=$(jq -r .data.tested tested.json)" >> "$GITHUB_OUTPUT"

  part:
    needs: tested
    if: ${{ !cancelled() && needs.tested.outputs.tested != 'true' }}
    # … the matrix above, unchanged

  check:
    needs: [tested, part]
    if: ${{ !cancelled() && needs.tested.outputs.tested != 'true' }}
    # … unchanged, and after the merge the tree this run tested (`As of 33.4`):
    steps:
      - id: tree
        if: github.event_name != 'push'
        # A pull request's run may skip jobs by its diff, so it names the base's tree too. `HEAD^1`
        # needs `fetch-depth: 2` on this job's checkout.
        run: |
          tree="$(git rev-parse 'HEAD^{tree}')"
          if [ "$GITHUB_EVENT_NAME" = pull_request ]; then tree="$tree-on-$(git rev-parse 'HEAD^1^{tree}')"; fi
          echo "$tree" > tested-tree.txt
          echo "tree=$tree" >> "$GITHUB_OUTPUT"
      - if: github.event_name != 'push'
        uses: actions/upload-artifact@v4
        with:
          name: tested-tree-${{ steps.tree.outputs.tree }}
          path: tested-tree.txt
          overwrite: true
          # Past the 30 days in which a run can be re-run: a re-run of one failed job makes the run
          # a fresh green one, and without the artifact it is read by its head's tree.
          retention-days: 31
```

Each reused job carries that **one** `if` and nothing else, so a skip has exactly one cause:
`tested` said true. `!cancelled()` is load-bearing: a bare `needs.…` condition implies
`success()`, and a red or timed-out `tested` would skip every job instead of running them. A
reader of a skipped check (a deploy, a required status) can then accept the skip only beside a
green `tested` check. On a
pull request every step of `tested` is skipped and nothing below it is. The cost: one near-empty
job's runner acquisition ahead of every other job, a few seconds.

## Width and memory, per job

Each job sizes its own test width the same way the laptop does (`x verify` prints it before its
first step, e.g. `unit: 4 workers = min(cpu 4, mem 7.3 GB / 1.3 GB per worker)`; `ran 2 at once
(peak), planned 3` when the machine held it narrower): `min(cpu, memory)`, `As of 2026-11-29`. On
a CI runner (its provider's own variable, such as `GITHUB_ACTIONS`; `mode=ci`) that is every core,
and the runner's WHOLE memory limit (the lower of cgroup `memory.high` and `memory.max`, else RAM) less 704 MiB over 1.25 GiB a
worker, 1.75 GiB isolated (a runner keeps no measured peaks: the ledger is off there). On a 16 GB
`ubuntu-latest` that is 4 workers. This repository's `ci.yml` also sets
`ULTIMATE_TEST_MEMORY_BUDGET=7g`, its own override rather than the default. That variable or
`ULTIMATE_TEST_MAX_WORKERS=4` overrides the default; `--workers` wins over both. The [machine ledger](Many-Agents) has nothing to share on a one-job VM and is off under `CI`.

`memoryBudget()` reads the finite cgroup limit when below host RAM and otherwise uses host
RAM. Test overrides may narrow the spendable bytes, not raise the physical limit. `poolWidths()`
sizes one admitted lane. Its pool widths are ceilings, not four simultaneous reservations.
`POOL_UNIT_BYTES` in `packages/cli/src/concurrency-budget.ts` defines the non-test unit costs,
including the tracked app's whole build and verify tree. The startup report gives available bytes,
lane ceilings and a worker plan for each selected parallel suite before the first step runs.

**An overlap also has to fit the limit at its measured peak**, `As of 2026-12-23`. The lanes above
share the run's budget, a courtesy to the machine; past the LIMIT (the lower of cgroup `memory.high` and
`memory.max`, else RAM) the kernel stalls the run or kills it. A step runs beside `live` only while the gate's parent, the serial suite and every
admitted step's peak sum to no more than it. A step that does not fit runs in its turn.

| Peak (`packages/cli/src/heavy-weights.ts`) | MiB | What |
|---|---|---|
| `REPO_E2E_PEAK_MB` | 7,680 | `e2e` at this repository's root, whole process tree |
| `MANIFEST_PEAK_MB` | 4,864 | the `manifest` step, one `tsc` over every test source |
| `LINT_PEAK_MB` | 2,624 | `biome check .` at this repository's root, 2,564 as measured (`As of 2026-12-25`) |
| `EXERCISE_PEAK_MB` | 1,024 | an app's `exercise` beside its serial suites |
| `GATE_PARENT_PEAK_MB` | 1,024 | the gate's own process |

**`typecheck` narrows to the limit too**, less 704 MiB for the parent (`typecheckWidthFlags`): two
builders (4,288 MiB), one (3,264), one with one checker (2,368, the floor: a smaller limit still gets
it). At a 4 GB cap that is `--builders 1`, where two were OOM-killed. The startup report prints the
line the step runs: `typecheck: tsc -b --builders 2 --pretty false`. A scaffolded app has no project
references and compiles as one `-p` program, so there is no width to narrow.

The reported **17,057 MiB** is the maximum across 34 manual-mode fleet runs, not an average
or a local baseline. It does not identify which workers contributed to that reading.

`bun run verify` reports sampled process-tree RSS on stderr in MiB with a UTC timestamp. The
interval is one second. Active steps are labels, not memory measurements. The RSS partition
counts each worker process once, plus the gate parent and unclassified descendants. It is not
the sum of independent pool maxima.

## Matched local profile

The change is on `main` (commit `91fe4b0a8`, PR #1646, an ancestor of HEAD `f2ad1dca5`). The
before revision is `fb37ecdcd`, its parent; both trees are local. The gate sizes concurrent work
from the effective cgroup cap (`memory-limit.ts:30`, `test-workers.ts:225`), reports the plan before
step 1 (`verify-memory.ts:99`), and samples whole-tree RSS (`process-tree.ts:159`).

| Reading | Value | Conditions |
|---|---|---|
| Fleet maximum | 17,057 MiB | Max over 34 manual-mode runs of the deployed gate; no worker attribution, not a local baseline |
| Unmatched local diagnostic sample | 7775.17578125 MiB at `2026-12-03T23:44:02.582Z` | 4 CPUs; `e2e` and `live` active; workers 6889.09375 MiB, parent 886.08203125 MiB, unclassified 0 MiB; revision, cgroup cap, services and cache state not recorded |
| Diagnostic run outcome | exit 1, seven steps skipped | lint red; not a gate verdict, so its peak is diagnostic only |
| Diagnostic peak minus 10,240 MiB target | -2464.82421875 MiB | Signed difference only; this unmatched sample does not establish that the target was met |
| After matched gate run | not established | No green, matched pair exists; see below |

A matched pair needs the complete gate on both revisions with identical setup: a cold `.x` cache,
CPU allowance, cgroup cap, selections and the services from
`docker/docker-compose.test.yml`/`docker/test-services.env`. The revision under test is built by
the repo's own setup; two source trees alone are not enough. `As of 2026-12`.

An archive pair was attempted on this box: both revisions were exported, installed, and run with
8 CPUs, the services up and `ULTIMATE_TEST_MEMORY_BUDGET=10g`. Neither run was a gate run:
unbuilt workspace `.d.ts` files and cross-linked package types produced thousands of TS errors, so
both sides failed typecheck before the remaining steps. Those peaks (about 5.6 GB before and
2.5 GB after, one step each) are not comparable and are not evidence of the gate's peak.

The sizing limits are pinned by CLI tests: `memoryLimit()` reads the effective cgroup cap,
`shareBytes()` caps non-CI sizing at 10 GiB without an effective cgroup cap and 16 GiB with one;
CI uses the whole memory limit. The startup lines report
the memory source, usable budget and each suite's planned width before work starts. To close the
measurement, run `bun run setup` on each revision in turn on the same box, then the complete gate
(no `--only`, no `--workers` override) with the same CPU allowance and cgroup cap. Record each
stderr tail: the timestamped `peak memory … MiB` line, its simultaneous phases and pools, exit
status and skip count. Publish the pair only when the candidate exits 0 with no skips, then report
both peaks, confirm the after peak is below 16,384 MiB, and give after peak minus 10,240 MiB with
its sign. The 16 GiB ceiling and 10 GiB target are profiling thresholds for whole-tree RSS, not
enforced RSS bounds. The sizing limits do not establish a measured gate result.

## Skipping the build's duplicate preflight

`x build` runs the six static steps before it builds (typecheck, lint, boundaries, filesize,
package-shape, errors) so a bare build never ships an artifact from a tree that does not typecheck.
In a gate that runs those steps anyway, `--no-preflight` skips them — `x verify`'s `budgets` step does
when it builds, and so does the `built` job above, whose build first leaves `budgets` fresh stats and
no second build. The default stays safe.
