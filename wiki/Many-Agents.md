# Working with many agents

**A parallel worker runs its own files. The coordinator runs the whole gate, once, at the end.** Every other rule on this page exists so that this one holds when several agents, in several checkouts and repositories, share one machine. `As of 2026-11-18`.

| Who | Runs | Never runs |
|---|---|---|
| a worker with a file set | `bun test ./its/file.test.ts`, `x test --filter <path>` over up to 3 files, `biome check <its paths>`; any check under a minute in [the short line](#the-short-line) | `x verify`, `bun run verify`, a whole `x test`, `bun run coverage` |
| the coordinator | `bun run verify` (or `x verify`) once, after the workers land | a second gate beside the first |
| a read-only agent (research, explore) | one command at a time, output bounded with `head` | any build, test, typecheck or index run |

**Read-only fan-out has its own limit.** Those agents write nothing, so they take no file set, but each is a whole session no ledger can see: its memory is outside the machine's accounting. Start a handful, not one per question.

## The machine ledger

One ledger per machine and user, at `/tmp/ultimate-heavy-<uid>`, shared by every checkout and every Ultimate app on the machine. It admits, under a cgroup cap (the smallest `memory.max` above this process, v2 or v1's `memory.limit_in_bytes`), **the cap less a measured 2.5 GiB margin** — the cap is the run's own; on a host with no cap, **half of its RAM**. Each heavy run reserves its measured peak first, in arrival order, and waits when it does not fit. From 8,320 MB of capacity a slice of it is [a line of its own for short runs](#the-short-line).

| Enters the ledger | Reserves |
|---|---|
| `tsc -b` of a monorepo (`x verify`'s `typecheck`, `bun run typecheck` at this repository's root) | 4,288 MB at `--builders 2` (`TSC_BUILDERS`; 8,167 MB at the default width), plus this checkout's one-compiler lock |
| `tsc -p .` of an app (`x verify --only typecheck`) | 2,432 MB, plus the same lock |
| `biome check .` (`x verify --only lint`) | 2,624 MB |
| every batch of `bun test` workers (`x test`, `x verify`'s suites) | 704 MB + the suite's measured p95 worker peak per worker, at any width — automatic or `--workers N` (1,280 MB, 1,792 MB isolated, until measured; one record per batch under `worker-peaks/` in the ledger's directory, per project and suite) |
| an e2e lane (`x test e2e`, `x verify --only e2e`) | 3,072 MB |
| one coverage unit (`bun run coverage`), one heavy `bun run preflight` step | 704 MB + 1,280 MB per worker |
| anything under `x heavy run` | `--mb`, default a monorepo typecheck |
| anything under `x heavy run --short` | one to three places of 832 MB in the short line: `--mb`, default one |

**What does not enter it, stated:** a bare `bun test ./path`; `x test` selecting 3 files or fewer; an app's own `bun run typecheck` and `bun run lint` scripts (raw `tsc` and `biome`: a scaffolded agent brief says `bunx x verify --only typecheck` instead); `x build`, including the one `budgets` runs; the `drift`, `exercise` and `contract-diff` steps; `x dev`; the test services in Docker; the agent sessions themselves. Those are why a host offers only half its memory, and a cgroup cap keeps its margin.

Every entry is an `flock(2)`, and a holder hands the locked descriptor to the command it starts, so the kernel frees a reservation only when the holder **and** that command are gone. Kill a wrapper with `kill -9` and its reservation lasts until the command it started exits; a killed waiter leaves the queue at once. A killed `x verify` and a killed short run are the exceptions: a watcher ends everything they started, so the reservation goes with it (`As of 2026-12`, not on Windows). Descendants keep it only by inheritance: a shell's background job does, and a process started through `Bun.spawn` or `node:child_process` does not, because both close the descriptor. So a daemon a shell left running keeps the reservation until it stops (`x heavy status` names the run), and workers a killed `bun` command leaves behind are unaccounted. `As of 2026-11-18`, Bun 1.4.4.

```sh
x heavy status            # who runs, who waits, load, memory
x heavy status --json
x heavy run --label suite --mb 4096 -- bun run test   # any command, in any repository
x heavy run --max-wait 300 -- bun run test            # give up after 5 minutes in the queue
x heavy run --short -- bunx tsc -p packages/api --noEmit   # under 60 seconds: not behind a gate, where there is a short line
```

**A waiter needs nothing from you: leave it running, it starts by itself.** It prints one line on stderr saying its position, who holds the memory and that, and again only when that changes, so `--json` output stays one document. Killing a waiter loses its place, so a harness with a short command timeout should run the command in the background. To bound the wait, `x heavy run --max-wait <seconds>` stops with `X_HEAVY_WAIT_EXPIRED` and exit 75, without starting the command; `0` is one attempt.

A run suspended with Ctrl-Z while it waits is passed by the others, and is first again once it goes on (`As of 2026-12`, on Linux). A suspended `--short` run is ended 83 seconds after its start, where there is [a short line](#the-short-line): elsewhere it is a run of the main line. A suspended run of the main line keeps its reservation, because its memory is still in use: continue it or end it.

`x heavy status` names each reservation's processes. After `kill -9` of a wrapper it reads `wrapper pid N exited, command pid M`: M is what still holds the memory, and `--json` carries the same as `wrapperAlive` and `childPids`.

`x heavy run` passes the exit code through and forwards stop signals. A process started inside a reservation inherits it (`ULTIMATE_HEAVY_HOLD`) and never queues behind its own parent. Time spent queued does not count against an `x verify` step's deadline.

## The short line

**A check of seconds goes in with `--short`, and does not wait behind a gate where the machine has a short line.** `x heavy run --short -- <command…>` stands in a line of its own, first come, first served. Two exceptions: a machine below 8,320 MB of capacity has one line for everything, and an older Ultimate on the same machine may hold the memory of both. The capacity is split once, so neither line can take from the other: the head of the main line always has the whole of its share, however many short runs there are. A run bigger than the main line's share starts when nothing else runs, and no new short run starts while it waits for short runs alone. `As of 2026-12-26`.

| Rule | Detail |
|---|---|
| The limit | 60 seconds of running time; the wait is not counted. Then the command and everything it started are stopped (SIGTERM, two seconds, SIGKILL), its memory is free again, and the run ends with `X_HEAVY_NOT_SHORT` and exit 124. The `fix:` is the same line without `--short` |
| What it leaves running | a command that ends in time keeps its own exit code; what it left in the background has one second to end by itself and is then stopped too. Start a server or a daemon without `--short` |
| At a terminal | the command keeps it: it may ask for a password or open `/dev/tty` |
| The slice | 2,496 MB, three places of 832 MB. A run takes one place, or as many as `--mb` needs: `--mb 2496` is the whole line, more is refused |
| Where there is one | from 8,320 MB of capacity, which leaves the main line 5,824 MB: four test workers. With 31 GB of RAM and no cgroup cap the main line keeps 13,549 of 16,045 MB. A 16 GB host has one line, and `--short` is then an ordinary run with no limit |
| Inside another run | `--short` within a run that has a reservation already uses that one, with no limit of its own. Within a short run another `--short` is refused with `X_HEAVY_NOT_SHORT` |
| Inside it | a command that itself reserves in the main line (`bun run typecheck`, `x verify`'s `typecheck` and `lint`, `x test` of more than 3 files) is refused at once with `X_HEAVY_NOT_SHORT`: it would hold a place while it waits. What skips the ledger runs |
| A busy CPU | does not hold it back: at most three short runs start on a saturated machine ([what that costs](#cpu-pressure)) |

Measured in this repository, 8 cores, 31 GB, ten agents at work:

| Check | Peak | Time | Places |
|---|---|---|---|
| `tsc -p` of one package | 143–277 MB | 1–3 s | 1 |
| `bun test` of 1, 3 and 6 files | 88, 231 and 529 MB | 2–11 s | 1 |
| `bun run boundaries` | 683 MB | 7–10 s | 1 |
| `tsc -p .` in `examples/dummy`, from cold | 1,858–2,383 MB | 34–42 s | 3: `--mb 2496` |
| `biome check` of any part of the tree: it reads all of it | 2,227 MB | 16–44 s | 3: `--mb 2496` |

`x heavy status` shows both lines and how long the oldest waiter of each has stood there: `data.main.oldestWaitMs`, `data.short.oldestWaitMs`. The figures at the top of `data` are the whole ledger. An older Ultimate on the same machine knows only the main line: it counts a short run as any other and waits for it, and it may fill the whole capacity, so a short run then waits until it fits beside what that one holds. What it asks for beyond the main line's share gets in only while enough of the short line is free.

## Merging two features

**Two branches that each ran `x g resource` merge with no hand edit.** `bun run setup` installs the drivers (`x merge-driver install`); `.gitattributes` says which file takes which. `As of 2026-11-19`.

| Files | On a merge | After it |
|---|---|---|
| `apps/web/api/index.ts`, `apps/web/exercise.ts`, `apps/web/shared/roles.ts`, `packages/db/src/client.ts` | what both sides **added** is kept, sorted, so either merge direction writes the same bytes | nothing |
| `packages/i18n/catalogs/*.json` | three-way by key; each string as its side spelled it, so a `\u00a0` stays one | nothing |
| `x.manifest.json`, `openapi.json` | our copy is kept | `bunx x manifest`, then commit |

```sh
git merge feature-b
bunx x manifest
bunx x verify
```

**What stays a conflict, on purpose:**

| Both branches | Why a person decides |
|---|---|
| changed or removed one existing line | `merge=union` would keep both, so a revoked grant in `roles.ts` would come back |
| declared one key, or one import name, differently | either could be the right one |
| gave one catalog key two wordings | which text ships is a decision |

`X_MERGE_UNRESOLVED` lists what is left: `git diff --name-only --diff-filter=U`. Resolve each, `git add` it, finish the merge.

- **Why one entry per line.** Registries are written that way (`x new`, and the `merge-drivers` codemod on `x upgrade`), because a list on one line is one line both sides changed. Keep the comment inside the list: it is what stops Biome joining the list back up.
- **Where the drivers do not run.** A hosted merge button and a clone that never ran setup use git's plain text merge, so the same files conflict there and nothing is lost. Merge locally. `x doctor` warns `X_MERGE_DRIVER_UNSET` on such a clone.
- **Migrations: `bunx x db gen --merge-fork`.** Two branches that each ran `x db gen` fork the chain: the newest snapshot lacks the other branch's table. `x db gen`, `x db migrate` and the gate's `drift` step refuse it as `X_MIGRATION_FORKED`, before any `record …` migration is suggested. `--merge-fork` corrects the newest `.snapshot.json` only: no SQL changes and nothing is deleted, so it is safe after either migration was applied. Two creates of one table are the exception: run `bunx x db status --json` on every database first, and remove a migration only if `data.pending` lists it on all of them ([Migrations](Migrations-And-Backfills)).
- **One `x db gen` at a time per checkout.** A second run waits on the checkout's `db-gen` lock instead of diffing the same sidecar and writing a second `create table`. With several agents in one checkout, one run's migration can still record another agent's new entity: the success line names the migration and its tables, and "no migration needed" names the migration that already records them.

## CPU pressure

Memory alone does not bound a machine: at 14.3 of 15.9 GB reserved, an 8-core box sat at load 74 with 69 runnable tasks and `cpu some avg10` at 95.8 (`As of 2026-11-18`). So the queue's head also waits while the CPU is saturated **and** another heavy run is admitted:

| Signal | Waits at |
|---|---|
| PSI `cpu some avg10` (`/proc/pressure/cpu`) | 80% |
| without PSI: runnable tasks per core | 2 |

First come, first served still holds: only the head is judged. With nothing admitted one run always starts, whatever the pressure and wherever it comes from, and a head held back by CPU alone goes anyway after 5 minutes, so a long holder cannot starve the queue. The wait line then reads `waits for CPU … CPU pressure 96% (new runs wait at 80%)`; `x heavy status` prints the reading as `cpu:`, and `--json` carries `data.machine.cpu` and `data.cpuGate`. Off on a CI runner, inside a test run, and with `ULTIMATE_HEAVY_CPU=0`. A short run is not held back either, and a full short line has its price: on 8 cores at 74–89% pressure one four-thread run of 23 CPU-seconds took 17.6 s alone and 24.7 s beside three streams of short runs with no pause between them, about 0.4 s for each of the 14 to 17 (`As of 2026-12-25`, medians of six, turn about). The figures and the reasoning: `packages/cli/src/heavy-pressure.ts`.

## Cores

Locally a run takes **at most 4 cores**, fewer when other sessions' runnable tasks already fill the machine, and never below 2 on a box with 2 or more cores (a 1-core box gets its one core) — that floor is the CPU-pressure cap's. The test planner keeps one core for its parent first and plans at least one worker, so a 2-core cgroup quota plans one. Test workers are capped per batch, so a run narrows and widens as the machine changes; `tsc` and `biome` get the cap as `GOMAXPROCS` and `RAYON_NUM_THREADS`. `--workers N` is taken as written. A CI runner takes every core. A run held below its plan says `ran 2 at once (peak), planned 4`; `x test --json` carries it as `data.peakWorkers`.

## Neighbouring dev servers

`x dev` on a taken port refuses with `X_PORT_IN_USE`, naming the holder's pid and directory, and its fix names a pair of ports that is free when asked. `x doctor` reports a port held from **another checkout** as a warning, because nothing is wrong with this environment. A port held from this checkout, or by a process the OS will not name, stays a finding.

## Test service stacks

The `live` step prints one line on stderr for the stack it got:

| Line | Meaning |
|---|---|
| `services: started <project>` | this run started containers, and leaves them running for the next |
| `services: reused <project>` | they were already up, from this checkout |
| `services: shared <project> with <dir>` | another checkout of this app started them (same first commit, or same `origin`), or `ULTIMATE_TEST_SERVICES_SHARED=1` says the share is intended |

The compose project is the `name:` in `docker/docker-compose.test.yml`. An app `x new` wrote before 31.49.0 states `<app>-test`, so two different apps with one name land on the same stack; from 31.49.0 `x new` writes `<app>-test-<hash of the scaffold directory>` and picks the ports from both, so they do not (`As of 2026-11-19`). A shared name is refused: the step reports `X_TEST_SERVICES_UNAVAILABLE` naming the other directory — a stack that is stopped is said to be stopped, its fix `docker compose -p <project> down --volumes` — compose is not run, and the live suites run without the stack (red when the floor holds `live` and nothing ran). Checkouts git cannot tie together count as different apps. For good: give the app its own `name:` and ports, in the compose file and `docker/test-services.env`.

`x clean --services` stops this checkout's stack, keeps one another living checkout started, and lists every other test stack on the machine with its stop command, marking those whose checkout is gone. It stops nothing else.

On a shared box where another run already owns the fixed ports, `bun run setup` writes a unique-project compose override (`docker/.local-gate.override.yml`) and shifted `TEST_*` values (`docker/gate-services.env`), then prints the compose `up -d --wait` command for that unique project with the override, and the unchanged `bun run verify` command, to run in sequence. Both files are per-box and gitignored. Setup never starts, stops, recreates or reconfigures another project's containers, and never uses its data. `bun run verify` keeps its unchanged command: it reads the generated env and refuses a missing override or a port another project now holds. An idle box gets no generated files, no extra commands, and the same live hint and dependency list as before (`As of 2026-12`).

## Switches

| Variable | Effect |
|---|---|
| `ULTIMATE_HEAVY_MEMORY=8g` | what the ledger admits; `0` turns it off |
| `ULTIMATE_HEAVY_CORES=6` | the local core ceiling |
| `ULTIMATE_HEAVY_CPU=0` | no waiting on CPU pressure; memory still applies |
| `ULTIMATE_HEAVY_DIR=<path>` | another ledger; also opts a test run in |
| `ULTIMATE_CLI_COMMAND=./tools/x` | what a printed command calls the CLI, for a wrapper that has its own name |
| `ULTIMATE_TEST_SLOTS=0` | test workers skip the ledger |
| `ULTIMATE_TEST_SERVICES_SHARED=1` | another app's test stack under this app's project name is shared on purpose |

Admission is off on a CI runner — its provider's own variable, such as `GITHUB_ACTIONS=true`; a plain `CI=true` does not count, since a shared box may export it (`CI_RUNNER_ENV`) — inside `bun test` (a fixture's `x test` must not queue behind real work), and on **Windows**, which has no `flock`: the core cap still applies there and `x heavy status` says why admission is off. A ledger that cannot work is reported as `X_HEAVY_LEDGER_UNAVAILABLE` and the command goes ahead; it never fails a run.

## Re-measuring a weight

Each figure sits in [`packages/cli/src/heavy-weights.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/cli/src/heavy-weights.ts) beside its command. Re-read one on a clean snapshot:

```sh
GOMAXPROCS=4 bun run scripts/heavy-peak.ts -- node_modules/.bin/tsc -b --pretty false
```
