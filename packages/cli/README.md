# @ultimat3/cli

The `x` binary. One char during dev, one command per job, `--json` on every one of them.

`bun add @ultimat3/cli` · guide: [CLI Reference](https://github.com/developerz-ai/ultimate/wiki/CLI-Reference)

```sh
bunx create-ultimate myapp && cd myapp && bun run setup
bun run verify   # x verify, the gate: green means shippable
```

## What it owns

Every command in the registry (`registry.ts`), `As of 2026-12`; `x help <command>` prints its flags:

| Command | Does | Notes |
|---|---|---|
| `x new <name>` | scaffolds the monorepo | interactive-free; auth, seeded DB, example route. `--shape api\|blog\|dashboard\|saas\|agent\|realtime\|content\|offline` starts from an app shape instead ([Shapes](https://github.com/developerz-ai/ultimate/wiki/Shapes)) |
| `x dev` | every role in one process | embedded Postgres/events/storage, `/_x` mounted |
| `x stop` | ends this checkout's `x dev`: the pid `.x/dev.lock` names, nothing else | returns once the next `x dev` can boot; `X_DEV_STOP_TIMEOUT` past `--timeout` |
| `x retire [--wait] [--pid 1] [--timeout 3600s]` | what a container's `preStop` runs: the retire signal to the pid, then the wait for it to drain and exit | `X_RETIRE_TIMEOUT` past the bound ([flags](../../wiki/CLI-Reference-Ship.md#x-retire)) |
| `x build --target docker\|binary\|static` | one artifact | `ROLE` selects behaviour at start |
| `x build --target prebuilt` | the store a container boots from: island chunks, compiled stylesheets | a `RUN` line in the image build, never run by hand |
| `x verify` | **the gate** | 21 named steps, each with pass/fail + duration; `budgets` runs `x build --target static` first when its stats are missing or older than the source |
| `x verify plan [--parts n]` | the gate as CI parts | `data.matrix` is a GitHub `strategy.matrix` of `x verify --only … [--shard i/n]` parts; `x new`'s workflow reads it with `fromJSON`, and `x verify merge` folds the parts back |
| `x exercise [<name>] [--seed n\|random] [--shard i/n]` | every action, query, job and route `load` run once on generated rows, no test written | a scratch database; `.x/exercise.json`; an `unreached` primitive is `X_CONTRACT_EXERCISE_UNREACHED` with the override to paste into `apps/web/exercise.ts` — the gate's `exercise` step. `x.verify.json` `exercise: { unprovenMax, statementsMax }` turns unproven proofs and over-ceiling calls red; absent, warning lines. Route loads land in `routes` beside `records`, their loops and seq scans as warning lines; a load's own typed-client reads are answered in process, and `defineExercise(…, { routes })` gives a page its params, query, actor or `empty` reason. A sent push is a `push` effect. `--shard i/n` runs one of n disjoint slices into `.x/exercise.<i>-of-<n>.json` |
| `x drill [<name>] [--list] [--budget-ms n]` | the app's roles as real processes on real services, each fault played through a proxy or a signal, judged on framework contracts only | a scratch database per drill; load = anonymous site pages plus every action an anonymous POST reaches (`data.skippedWrites` names the rest and why); `X_DRILL_FAILED` per property that did not hold, `X_DRILL_SERVICE_MISSING` before anything starts. Not a gate step — CI's `fault-drills` job runs three on `examples/dummy` |
| `x g <primitive> <name>` | scaffolds a primitive **with a passing test** | never a TODO stub |
| `x db gen\|migrate\|rollback\|reset\|seed\|branch\|backfill\|diagnostics\|recount\|status` | everything DB | `rollback [--steps n]` (default 1) runs the `-- down` half of the most recently applied migration(s) and leaves the files on disk; `gen` refuses an applied migration edited since (`X_MIGRATION_CONFLICT`) before it writes — checked against the embedded ledger only (asked of a live `x dev` when one holds it): an external `DATABASE_URL` is never dialled, so there `x db migrate`'s own audit is the refusal, and an embedded ledger it cannot read is a warning line naming why, never a refusal; `branch` = copy-on-write clone + preview URL; `backfill` dry-runs unless `--write`. The schema browser is `/_x`'s db panel (`x dev`); `studio` left the registry ([Known gaps](../../wiki/Known-Gaps.md#open-by-decision)) |
| `x mcp serve\|tools\|lock` | `@ultimat3/mcp`'s 24 dev tools, over stdio or HTTP · list them · pin a remote server's tools | one catalog, one scope set, both transports; `lock <name> --check` fails on drift (`X_MCP_REMOTE_TOOL_CHANGED`) |
| `x upgrade [--plan] [--only <step>]` | one major per run: exact pins, the Bun floor, `bun install`, the codemods, the gate; `--plan` writes nothing and lists each breaking entry as `codemod` or `manual` with the app files that spell its names; an `AGENTS.md` byte-identical to `CLAUDE.md` becomes a symlink to it, a different one is reported in `data.agentsMd` and left | the `--json` report names the wiki section, the guards that differ and what the gate still says ([fields](../../wiki/CLI-Reference-Tools.md#x-upgrade)); `bunx @ultimat3/cli@latest upgrade` in an app that predates it; pins with no `app.config.ts` still hop, and `data.proof` says what checked them |
| `x doctor` | environment, ports, drift, PWA prerequisites, `APP_URL` | every finding carries a fix command; probes the port `x dev` binds ([which one](../../wiki/CLI-Reference-Tools.md#x-doctor)); the framework's deploy secrets only where the machine names `staging`/`production` |
| `x deploy` | container deploy plan | compose, helm or kustomize; zero platform primitives. `--method kustomize` writes a base and an overlay and runs nothing. Compose reads `.env.production` first (`X_DEPLOY_ENV_MISSING`). Helm carries `drain.*`, `drain.workerRetireMs` as `roles.worker.retireSeconds`, and `jobs.maxInFlight` as the worker's `targetAverageValue` |
| `x deploy verify` | production serves this build, holds it, and a worker of it claims every queue | samples `/readyz` through the load balancer, grades `x_job_workers` when `DATABASE_URL` is set; no platform API |
| `x manifest` / `x routes` | generated facts | `x.manifest.json`, `openapi.json`, route table |
| `x actions` / `x queries` / `x entities` | the declaration registries | `list` and `show <name>`, straight off the registries |
| `x tasks list\|show` | cron tasks | timezone and next run, off `registeredTasks()` |
| `x tasks run <name>` | fire a task now | its jobs onto the app's queue (`TaskHandle.enqueue()`); under `ULTIMATE_ENV=production` only with `--production` or `ULTIMATE_TASK_RUN=<name>`, else `X_TASK_RUN_PRODUCTION` |
| `x jobs list\|show\|retry\|cancel\|delete\|promote\|resolve-step\|pause\|resume` | the queue | depth, dead letters, step traces, `retry --from-step`, `cancel --reason`; `list --json` pages as `rows`/`nextCursor`/`hasMore`; `resolve-step --ran\|--not-ran` settles an `X_STEP_OUTCOME_UNKNOWN` |
| `x test [type]` | one of the six test types, or all | same type rule as the gate; `--filter`, `--sample N` |
| `x env check\|example\|init` · `x env --contract [--role <role>]` | the typed environment `envSchema` declares; `--contract` prints every variable, whether it is required, who reads it and whether it is secret; `init --production` writes `.env.production` for a compose deploy, secrets generated, never printed | and the `.env.example` rendered from it, plus the framework's deploy-required secrets (`ULTIMATE_CURSOR_SECRET`, `STORAGE_SIGNING_SECRET` unless `S3_ENDPOINT` is set), which `check` asks for wherever the boot refuses them — outside `development`/`test`. With no `ULTIMATE_ENV`/`NODE_ENV` named, a developer's shell is checked as `development` (as `x dev` runs there) and `CI` as production (the boot fails closed); a deploy's answer is `ULTIMATE_ENV=production x env check` |
| `x auth seal-mfa` | one-shot auth maintenance | seals every `x_users.mfa_secret` still in the clear; idempotent, `{ sealed, alreadySealed, skipped }` |
| `x vapid show\|create` | the Web Push key pair: which one this app signs with, or mint and seal one | the private half never printed |
| `x secrets show\|init\|edit\|set\|rotate` | the committed encrypted secrets | decrypted into the `envSchema` variables of the same names |
| `x policy list\|explain <subject>` | which clause decided a permission, and why | five packages print `x policy explain` as a denial's `fix:` |
| `x i18n check\|add\|sync\|split` | catalogs: gaps, a new locale, key sync, one file per namespace | all three of i18n's own error fixes name it |
| `x mail preview <id> [--locale] [--out]` | a mail's declared `preview`, rendered in every locale | nothing sent |
| `x errors explain <CODE>` / `list` | the error table, programmatically | refuses an unregistered code instead of inventing one. An app's own `defineError()` code answers inside the app from the registry alone: title, HTTP status (`null`: off-socket) and the declaring `file:line` — no `cause`/`fix`, which only a throw has (`As of 2026-11-19`) |
| `x repro <id> [--write] [--verify]` / `--list` / `--from` | a dead job or a captured 5xx as a red test in `repro/` | `--verify` answers `{ reproduced, code, fingerprint }`; a mismatch is `X_REPRO_NOT_REPRODUCED`, never a crash |
| `x repro <id> --bundle` | the failure as one redacted `repro/bundle-<id>.json` for an issue | secrets masked, env values / hostnames / paths replaced; `bunx create-ultimate repro <file>` opens it |
| `x docs "<question>"` | the framework docs and the wiki, offline | answered from the installed packages and the `wiki/` this tarball ships (`prepack`: `scripts/pack-cli-wiki.ts`), never the network; `x docs Upgrading#<anchor>` prints one whole section |
| `x graph [--from a --to b]` / `x impact <file\|primitive\|entity>` | the app as one typed graph (`@ultimat3/manifest`'s `buildGraph` over the loaded app, its module graph and `.x/exercise.json`) · what an edit reaches | every edge `declared`, `import` or `observed`; a miss is `X_GRAPH_NODE_UNKNOWN` with the nearest three; `x affected` in an app root adds `data.tests` by import closure ([details](../../wiki/CLI-Reference-Tools.md#x-graph--x-impact)) |
| `x affected [--base <ref>] [--dirty] [--paths]` | the workspaces a diff touches, and every one that depends on them | what a scoped CI run tests |
| `x client vendor <name>` / `x client customer --out <dir>` | one OpenAPI compiler (`openapi-compile.ts`), two emitters: a vendor's document into `apps/web/clients/<name>/` (`outbound()` + `t`), or the app's published document into a client with no framework import | every generated file is stamped with its source and body hash; `drift` raises `X_CLIENT_STALE` / `X_CLIENT_EDITED` ([flags](../../wiki/CLI-Reference-Tools.md#x-client)) |
| `x fix boundary <file>` | the minimal cut for a crossed surface boundary | prints the plan and the `git mv`; never rewrites a file |
| `x ci [runs]` / `x ci tested` | CI triage through `gh`; `tested`: may this push reuse a green PR run of the same tree | `tested` exits 0 on every answer, `data.tested`; any doubt is `false`, a full run ([conditions](../../wiki/CLI-Reference-Tools.md#x-pr--x-ci)) |
| `x pr review\|resolve\|reply` | a pull request's reviews, comments and inline threads | the bots that did not review are named ([details](../../wiki/CLI-Reference-Tools.md#x-pr--x-ci)) |
| `x merge-driver install\|run` | merges what parallel branches each added to a registry file | git runs it; `setup` installs it |
| `x token create\|list\|revoke` | MCP / API tokens in `x_api_keys` | `create --scopes a,b` prints the plaintext once and stores its hash; `list --owner <id>` carries no secret; no `grant`: a wider set is a new key ([details](../../wiki/CLI-Reference-Tools.md#x-token)) |
| `x config show [--section <key>]` | the resolved `app.config.ts` | defaults merged by `defineConfig`; credential keys, `secret()` values and URL passwords redacted |
| `x logs tail [--lines n] [--role <role>]` | the end of `.x/dev.log` or a role log | the `logs.tail` MCP tool's file and reader |
| `x cache graph\|bust <tag>\|clear` | the tag graph off the manifest; a bust through the app's own tiers and bus | an in-process bus is said in the summary; a failed tier is `X_CACHE_DRIVER_UNAVAILABLE` |
| `x explain <query> [--input <json>] [--org <id>]` | one query's statements, planned on the dev database | the `exercise` step's oracle (`sweepPlans`): an unindexed read is `X_QUERY_UNINDEXED` with the `indexes:` entry as its fix |
| `x profile <route> [--runs n] [--top n]` | a CPU profile of rendering one route in-process, its hottest functions first | the app booted, no server |
| `x shot <path>` · `x shot --island <name>` | a photograph of one route or one island in a declared state | both themes, seven widths with `--matrix`; `--against <png>` diffs |
| `x design research <url>` | a reference site measured: shots, palette, type, spacing, motion, a `defineTheme()` proposal | writes a report, never app code |
| `x kit` | writes the managed agent kit under `.claude/` | `app-*` files and `"off"` entries are never touched |
| `x heavy status\|run -- <command>` | the machine's shared memory ledger, and any command run inside it | [Many agents](../../wiki/Many-Agents.md) |
| `x clean [--dry-run] [--services]` | removes what test runs leave behind: templates, on disk and on the running test Postgres, `.x/cache`, stale probe databases | `--services` stops this checkout's test stack too |
| `x status [--url <origin>] [--samples n]` | the build each live worker runs, and what each origin's `/readyz` answers | a read, exit 0; `data.unrecorded` names the roles no fleet-wide record covers ([details](../../wiki/CLI-Reference-Ship.md#x-status)) |
| `x help [<command>]` / `x version` | the usage of one command or all of them; the installed CLI's version | read off the same declarations the parser reads; `--help` and `--version` are the same two |

`x help` and `x version` are the other two. Nothing is planned: `PLANNED_COMMANDS` and
`PLANNED_SUBCOMMANDS` (`cmd-planned.ts`) are empty, so a name that is not here is
`X_CLI_UNKNOWN_COMMAND`, never `X_NOT_IMPLEMENTED`.

## `x build`: who a weighed page renders as

`x build --target static` renders every budgeted `app/` route it cannot publish only to weigh it,
then discards the document. That render runs as core's `measurementActor()`: the actor
`defineMeasurementActor()` declares in `app.config.ts`, else a **service actor holding `*` with no
`orgId` and no roles**. A page whose policy names a role, or whose `load` reads a tenant-scoped
entity, is refused under the default, and the `budgets` step reports it as `X_BUDGET_UNMEASURED`
with the actor, the refusal's code and cause (`X_FORBIDDEN`, `X_UNAUTHENTICATED`,
`X_TENANCY_ACTOR_ORG_REQUIRED`), and the edit that weighs it:

```ts
// app.config.ts — the one file every build imports; never used for a published site/ artifact
import { defineMeasurementActor, userActor } from '@ultimat3/core';

/** The org your dev seed creates. */
const DEMO_ORG_ID = '00000000-0000-4000-8000-000000000001';

defineMeasurementActor(() => userActor({ id: 'measure', orgId: DEMO_ORG_ID, roles: ['dev'] }));
```

Pick the org your dev seed creates and the most-privileged role your gated pages require: the
weigh measures the page a holder of that role is served. Any other refusal (a missing database, a
`TypeError` in `load`) keeps the generic `fix:` — the `unmeasured` list of
`x build --target static --json` — with the code already in the cause.

## `x build --target static`: images and cards as files

While the export renders, `@ultimat3/seo`'s static seam is installed (`static-capture.ts`). Every
`responsiveImage()` candidate an exported document names is written to `/_img/<hash>-<w>.<ext>`
(`static-images.ts`; the hash is of the source bytes, width, format and encoder — framework and Bun
version — so an upgrade that may re-encode renames the file rather than reuse an `immutable` URL) — a `src` the export lacks is `X_IMAGE_SOURCE_UNREADABLE`, an `avif` is
`X_IMAGE_UNSUPPORTED`. Every `og.capture` card is photographed from its exported page at 1200 x 630
into `/_og/<path>.png` over the CLI's own CDP driver (`static-cards.ts`); no such page is
`X_SEO_CARD_ROUTE_UNKNOWN`, no browser `X_SEO_CARD_BROWSER_MISSING`. `--no-capture` stamps the same
tags and takes no picture: `x verify`'s build and the reference-app gate pass it. `As of 2026-11`.

## Which `x` runs

**The app's own.** `x` is a workspace dependency, and `bunx x` / the `package.json` scripts resolve
`node_modules/.bin/x`. A **globally** installed `x` — `bun link` of a checkout, `bun add -g` — is
a second copy of every `@ultimat3/*` package, and a second copy of `@ultimat3/entity` is a second,
**empty** registry: the app's entities register into the instance under its `node_modules`, and
only the CLI under that same `node_modules` can see them. Measured 2026-09-05, in an app run with a
linked checkout's `x`: `x entities list` answered `0 entities`, `x policy list` answered
`0 permission(s), 0 role(s)`, and `x manifest` wrote a manifest with **zero entities and zero
actions** — exit 0, green — which `x db gen` then read as "drop every table".

So a global `x` inside an app **hands over** to `node_modules/@ultimat3/cli/src/bin.ts` when that
is a different file (`local-cli.ts`), prints one line on stderr saying so, and exits with the
child's code; fd 1 is the child's alone, so a `--json` consumer sees one document. A workspace
symlink resolves to the same file and is not handed over (both tracked apps, and every scaffold
CI installs), and a compiled `x` keeps itself — its own path is not one `realpath` can resolve.
**`x upgrade` is the one exception:** an app's CLI strictly older than the invoked one keeps the
invoked one, so `bunx @ultimat3/cli@latest upgrade` works in an app whose own CLI has no such
command. It opens no second registry: it loads no app, and its gate is the installed CLI's.
`ULTIMATE_KEEP_GLOBAL_CLI=1` keeps the CLI that was invoked, for the one deliberate case: running a
checkout's `x` against an app pinned to an older release to see what the next one would say.

**A printed command runs where it is pasted.** `x …` in a `fix:` or a hint is spelled for the reader
as it is printed (`cli-runner.ts`): `bunx x …` where an install at or above their directory links
this CLI, and anywhere else `bun <full path>/bin.ts …`, because without that link `bunx x` is an
unrelated npm package. A wrapper that sets `ULTIMATE_CLI_COMMAND` is named instead of both.

## The output contract

Every command returns one `CommandResult`; the human renderer and the JSON renderer are
projections of it, so `--json` can never drift from the terminal.

```
X_DB_DRIFT: schema differs from migrations
  cause: table "posts" has column "publish_at" not present in any migration
  fix:   x db gen "add publish_at"
```

```sh
x verify --json
# {"ok":false,"command":"verify","summary":"1 of 21 steps failed","steps":[...]}
```

## `x verify` steps

`typecheck lint boundaries filesize package-shape errors unit contract live job exercise e2e eval
drift contract-diff budgets seo i18n policy manifest roadmap`

21 steps, in cost order, defined once as `VERIFY_STEP_NAMES` (`verify-step.ts`) — the summary
count above is projected from that list, and the framework repo's own gate (`bun run verify`)
runs exactly it. A step with nothing to check here reports as skipped, never as
passed. Never bails early: an agent fixing three things needs all three findings from one run.

`--only <step>` runs one step, for an iteration loop — it prints `NOT A GATE RUN` in the human
summary **and** in `--json` (`data.notAGateRun`), and it writes no floor file. **The gate is this
command with no flag**, which is what "one command means shippable" means. There is no `--skip`:
a knob that removes a step from a run that still calls itself the gate is the one thing this
command must not offer. The exit code is non-zero if any step fails.

A committed `x.verify.json` is the floor, `As of 2026-08`: it names the steps this repo has already
proved it can run, and a step it names that reports nothing is `X_VERIFY_SUITE_VANISHED` rather
than a skip.
"Nothing" is both ways a suite disappears — no files at all, and every test in the files it found
skipping itself, which is read back out of `bun test`'s own summary. `x new` writes one.

The same file states the app's **coverage floor**: `"coverage": { "lines": 95, "funcs": 95 }`,
held by the `unit` step over every `.ts`/`.tsx` under `apps/` and `packages/`, a file no unit test
loads counted at 0%. No `coverage` is `X_COVERAGE_FLOOR_UNSTATED` (the finding carries the line to
add, with the measured numbers), under it is `X_COVERAGE_BELOW_FLOOR` naming the ten files losing
the most lines, and a floor under 95 the tree has left 1.5 points behind is
`X_COVERAGE_FLOOR_STALE` — the floor only rises. An `exclude` entry names code a unit test cannot
execute and carries its `why`; `x doctor` prints them. A `--shard` slice hands its facts to
`x verify merge`, which judges the fold. `x new` writes 95 / 95.

A step has a **deadline** — 8 minutes for the six suites, 5 for every other step,
`"stepTimeoutMs": { "<step>": ms }` in `x.verify.json` to change one. Past it the step fails by
name with `X_VERIFY_STEP_TIMEOUT` and every process it started is killed. Each finished step is
one line on stderr — under `--json` a JSON one (`{"step":"lint","ok":true,"ms":21987}`), otherwise
`✓ lint 22.0s`, and a red step names its narrowest re-run (`✗ unit 3.1s → x test unit --filter …
--json`, `As of 31.22`); stdout stays the single document.

An app extends the gate with its own conventions, never with its own step: a file in `guards/`
exports a `guard` whose `check(root, sources)` returns `Finding[]`, and the `boundaries` step runs
every one of them. `sources` is the run's ONE read of the app (`GuardSources`): `files(glob)` is
walked and read once however many guards ask, and `compiled(path)` is a stylesheet as the build
compiles it. Nothing registers a guard — the directory is the registration — and what a guard returns
is held to the same error contract shipped source is (`X_GUARD_INVALID`, `X_GUARD_FAILED`,
`X_GUARD_FINDING_INVALID`). A guard that exports `severity: 'warning'` is **report-only** (`As of
31.22`): its findings ride the step as `warnings` — in `--json` and on the step line, never a
failure — so a rule ships to every app before the apps are clean of it; a finding that breaks the
contract fails either way. `repo-await-in-loop` ships that way. `x g guard <name>` scaffolds the
app's own with its test.

The shipped guards (`SHIPPED_GUARD_NAMES`, 39 `As of 2026-12`) run **built in**, from the installed CLI,
never from a copy (`guards-built-in.ts`, `As of 2026-11`): `x new` writes only
`guards/shipped.json`, `{ "severity": { "<guard>": "error" | "warning" | "off" } }`, and its
presence is the opt-in. Absent (a legacy app), a shipped guard the app holds a copy of runs that
copy and one it does not reports only; a copy is one `X_GUARD_VENDORED` warning, on `boundaries`
and in `x doctor`, fix `x upgrade` — whose `vendored-guards` codemod deletes each identical copy and
keeps an edit as a row or as `guards/app-<name>.ts`. A built-in is held by `guardBaseline` under
its name like any guard.

An exception to a shipped guard is an `allow` row in the same file, never a fork
(`guards-built-in-allow.ts`, `As of 2026-12`):

```json
{
  "severity": { "runtime-pin": "warning" },
  "allow": {
    "motion-adapter": [
      { "glob": "packages/renderer/src/scene.ts", "why": "the WebGPU game renderer", "match": "three/webgpu" }
    ]
  }
}
```

| Key | Rule |
|---|---|
| `glob` | required; app-root-relative path glob. A finding whose `at` file is inside it is dropped |
| `why` | required; the reason the rule does not apply there |
| `match` | optional; narrows the row to findings whose named source line holds this text as a whole token (an import specifier) — never the cause |

Dropped findings are counted, never listed (`allowed: n` on the `boundaries` step in `--json`, never `data.allowed`). A row with no `glob`, no
`why`, an unknown key or a name that is no shipped guard is `X_GUARD_ALLOW_INVALID`; a `glob`
matching no file in the app is `X_GUARD_ALLOW_STALE`. Both are red. Rows apply to shipped guards
only — an app's own guard is the app's to edit. `x upgrade`'s `guard-fork-converge` codemod turns a
`guards/app-<shipped>.ts` fork that differs only by path or specifier exclusions into rows, and
reports and keeps any other fork.

## Layout

| File | Responsibility |
|---|---|
| `bin.ts` | argv, stdout, exit code — nothing else |
| `write-line.ts` | the synchronous fd-1 write both published entry points use (`create-ultimate`'s too) |
| `dispatch.ts` | parse → run → render → exit; the only I/O boundary |
| `parse.ts` | flags, subcommands, `--json`, `--help`, suggestions |
| `flag-number.ts` | the one integer-flag reader — `--port`, `--workers`, `--shard` |
| `shell-quote.ts` | the one POSIX quoter for a value pasted into a `fix:` or a reproduce line |
| `stop-run-start.ts` | the one `x stop --json && x <command> && x dev` fix line (`stopRunStartFix`); `stop-run-start.test.ts` refuses a hand-built one |
| `db-dev-wire.ts` | the `/_x/db` paths and the `--steps` rule, import-free, read by the dev routes and the `x db` clients; `db-dev-wire.test.ts` refuses a restated literal |
| `output.ts` | one data shape, two renderers, the 3-line error format |
| `registry.ts` | the one command list |
| `generate-kinds.ts` | which generators exist, and how a command line names one |
| `guards.ts` | the app's own conventions: `guards/` discovered, run, and held to the error contract |
| `guard-sources.ts` | one walk, one read and one Sass compile per file per gate run, shared by every guard |
| `guards-built-in.ts` | the shipped guards, run from the installed CLI: `guards/shipped.json`, the plan, the module under `.x/cache/guards/` |
| `guards-built-in-allow.ts` | `guards/shipped.json`'s `allow` rows: parse, the stale-glob check, the one filter every shipped guard's findings pass |
| `codemods/vendored-guards.ts` | `x upgrade`'s migration off vendored copies: identical deleted, an edit kept as config or an app guard |
| `cmd-*.ts` | one command group each |
| `templates/` | scaffolding as typed string modules, not copied fixtures |
| `app-load.ts` | import an app's modules so the framework registries hold it |
| `app-mcp.ts` | the app's own MCP endpoint: `apps/<app>/mcp.ts` exports `mcp`, and both boots mount `POST` at each endpoint's own `defineAppMcp({ path })` through this one call |
| `app-runtime.ts` | the app's `RuntimeOverrides`: `apps/<app>/runtime.ts` exports `runtime`, read by `x dev` and by `runRole` when its caller passed none |
| `runtime-overrides.ts` / `runtime-ports.ts` / `runtime-port-bindings.ts` | one `RuntimeOverrides` field per `ADAPTER_PORTS` row (`PortValues`), and where the boot honours each: installed by ONE loop over the table (`boot` → `queue` → `services` phases), or read as a value where used — every row, as of 31.0 (a future row may stand `pending`, naming the package that owes an installer). A row core adds without a binding is a build error (`PortBindings` is a `Record` over `AdapterPortName`). `import type { RuntimeOverrides } from '@ultimat3/cli/serve'` types an app's `runtime.ts` |
| `verify-factories.ts` | the `unit` step's factory lint: `<app>/packages/db/factories.ts` exporting `factories` is linted in a child from the app root (`X_TEST_FACTORY_INVALID`, naming the factory and trait); no file, no lint |
| `local-cli.ts` | which `x` runs: a global CLI inside an app hands over to the app's own, because a second module instance is an empty registry |
| `measurement-actor.ts` | the actor a weigh-and-discard render runs as — every permission, never served |
| `runtime-live-feed.ts` | what feeds the sync node this process booted: the in-process row observer under the embedded database, the WAL decoder with a real one, nothing without the role — `live=` on the ready line |
| `app-manifest.ts` | `x.manifest.json`, projected by `@ultimat3/manifest` |
| `app-openapi.ts` | `openapi.json`, projected by `@ultimat3/action` |
| `app-boundaries.ts` | app import boundaries, over `@ultimat3/render`'s surface check |
| `package-boundaries.ts` | `boundaries`: a file under `packages/` importing `apps/` at runtime is `X_BOUNDARY_PACKAGE_TO_APP`; `packages/db/src/` may read an entity module |
| `app-transport.ts` / `browser-transport.ts` | one browser transport, on `boundaries` in every app: a raw `fetch(`, `new WebSocket(` or `new XMLHttpRequest(` in an island's closure is `X_BROWSER_TRANSPORT_BYPASS`; a server barrel there is `X_BROWSER_SERVER_BARREL` |
| `app-agents-md.ts` | `AGENTS.md` exists and stays short, over `@ultimat3/manifest`'s check |
| `serve.ts` | **what a container starts** — `runRole(options)`, the same boot `x dev` runs minus the watcher, `/_x` and `dev: true`. `x new`'s `apps/web/server.ts` is three lines that call it. `ROLE`, `PORT` and `HOST` are read from `env`; `role`, `port` and `hostname` on `ServeOptions` override each. `ROLE=worker` also retires on SIGUSR2 (`serve-retire.ts`, 25.0.0): stop claiming, finish every held job, abort nothing, drain, exit 0 — what the chart's opt-in `roles.worker.retireSeconds` `preStop` sends; core's `isRetiring()` is true from the signal on, and a SIGTERM mid-retire drains on `drain.workerDeadlineMs` when declared (`lifecycleForRole`); a no-op on Windows ([Deployment](../../wiki/Deployment.md#retiring-a-worker-before-sigterm)) |
| `supervise*.ts` | `ULTIMATE_PROCESSES`: how many processes one production container runs, and the supervisor that runs them on one port — see [Processes per container](#processes-per-container-ultimate_processes) |
| `prerender.ts` | `x build --target static`: which `site/` routes qualify, and where the bytes land |
| `metrics-endpoint.ts` | the `METRICS_PATH` scrape listener every role opens, on `METRICS_PORT`; opening it starts the `process_*` series, labelled by `startMetricsEndpoint({ role })` |
| `runtime-liveness.ts` | `/healthz` on `METRICS_PORT`: core's liveness plus every running loop's heartbeat (`@ultimat3/jobs`' `staleLoops`) — 503 on a wedged worker, scheduler or replicator loop; the loop's name only in the `ultimate.liveness.loop-stale` log line |
| `role-load.ts` / `document-graph.ts` / `serve-web.ts` | what each container role imports: `web`, `sync` and `replicator` every app module; `worker` and `scheduler` the API index plus every module that reaches no component or stylesheet |
| `otlp-export.ts` | the exporters `OTEL_EXPORTER_OTLP_ENDPOINT` switches on, and their drain hooks |
| `dev-*.ts` | what `x dev` boots: services, runtime, routes, hooks, roles, the `/_x` mount |
| `island-bundle.ts` | every `*.island.tsx` built as its own entry point, content-hashed |
| `island-routes.ts` | the one route those chunks are served from, in dev and in the container |
| `retained-assets.ts` / `-sweep.ts` / `-read.ts` / `-layout.ts` / `-boot.ts` | `assets.retain`: the web boot publishes this build's hashed files to `x-build-assets/<app>/<environment>/` on a shared disk before `/readyz` (30 s deadline), sweeps to the newest `builds` without touching a concurrent publish, and `withRetainedAssets(routes, reader)` answers an asset route's 404 for any URL a retained manifest names — an open tab keeps its stylesheet and islands across a deploy |
| `client-errors-script.ts` / `client-errors-routes.ts` | `clientErrors.enabled`: `/x-client-errors.js` on every `app/` document (`DocumentOptions.appHead`, never `site/`), and `POST /_client-errors` — same-origin proven, 32 KiB, closed shape, the app's rate-limit store, an island id grouped on only when this build serves it — into `reportError(…, { source: 'browser' })` as `X_CLIENT_ERROR`. Both boots mount it beside `/_storage`; a static export warns ([Observability](../../wiki/Observability.md#browser-failures)) |
| `client-vitals-script.ts` / `client-vitals-route.ts` / `prerender-vitals.ts` | `clientErrors.vitals`: `/x-client-vitals.js` on documents of each listed surface (`app` by default; `DocumentOptions.appHead` / `siteHead`, composed with the error script by `clientScriptHeads`), and `POST /_client-vitals` — same origin, 4 KiB, 60 a minute per address, every outcome `204` — into `web_vital_seconds{route, metric}` / `web_vital_cls{route}` by route PATTERN. Both boots mount it; the build charges it to each listed route's `budget.js` as served ([Observability](../../wiki/Observability.md#real-user-timings)) |
| `mcp-host.ts` | the shell-side half of `@ultimat3/mcp`'s dev server — db, tests, logs, verify |
| `verify-step.ts` | the step shape, the step names, the host-check hook |
| `verify-tests.ts` | one `bun test` invocation per test type |
| `workspace-checks.ts` | file-size ceiling and package contract files |
| `drift.ts` `budgets.ts` | the checks `x verify` composes |
| `budgets-freshness.ts` `verify-budgets-build.ts` | whether `budgets` may read the stats on disk, and the build it runs when not |
| `cmd-stop.ts` | `x stop`: SIGTERM to the lock's pid, the wait, the Windows lock clear; a lock whose pid the kernel reused is cleared with nothing signalled |

The CLI describes an app by **loading** it, never by parsing it: `action()`, `entity()`,
`job()` and `defineRoute()` register themselves, and `x manifest`, `x routes` and `x verify`
read the same tables the running server reads. There is no second definition of a primitive,
no second OpenAPI builder and no second surface-boundary walk anywhere in this package.

## Generated file layout

`x g` writes into the feature slice:

```
apps/web/app/<feature>/{entity,repo,service,policy,errors,ui}.ts
apps/web/app/<feature>/{actions,queries,live,jobs,tasks}/<name>.ts
apps/web/{site,app}/<path>/page.tsx
apps/web/{site,app}/<path>/<name>.island.tsx     # x g island <name> --at <dir>
apps/admin/app/admin/pages/<name>.tsx            # x g admin:page <name> --permission p
guards/<name>.ts                                 # x g guard <name>
apps/web/app/auth/{sign-in,actions,…}            # x g sign-in --password | --oidc <provider>
apps/web/runtime.ts                              #   …and the boot guard it calls (x new writes the
                                                 #   port-commented one; replaced only while untouched)
docker/helm/templates/{servicemonitor,alert-rules}.yaml   # x g chart-alerts [--print]
docker/helm/{dashboards/ultimate-app.json,templates/dashboard-configmap.yaml}   # x g chart-dashboard [--print]
```

Every emitted source has a `<file>.test.ts` beside it that passes on the first run.

`x g chart-alerts` takes no `<name>` either — `docker/helm/Chart.yaml` names the chart — and writes
only the monitoring templates and `values.yaml` blocks an older app chart lacks
(`generate-chart-alerts.ts`); `x doctor` lists them (`doctor-chart-alerts.ts`). `--print` is the
same rule table as plain Prometheus rule groups, for a loader outside Kubernetes. `x g
chart-dashboard` is the same backfill for the Grafana dashboard JSON, its ConfigMap and the
`dashboard:` values block; its `--print` is the JSON, for a Grafana outside Kubernetes.

`x g sign-in` takes no `<name>` — an app has one sign-in — and exactly one of `--password` or
`--oidc <provider>` (`generate-sign-in-mode.ts`). It writes through `writeFiles` like every
generator (a second run is `X_GENERATE_CONFLICT`), then edits `app.config.ts`
(`generate-sign-in-config.ts`) and, for OIDC, swaps `x new`'s authenticator only while it is
byte-for-byte `x new`'s (`generate-sign-in.ts`). `generate-sign-in.contract.test.ts` compiles,
lints and runs what both shapes leave; `e2e/sign-in.e2e.test.ts` signs in to a production boot.
Both shapes ship the second leg, `As of 2026-11`: `--oidc` hands `oauthLogin` `mfaPath:
'/auth/sign-in/second-factor'` and writes that page, `actions/confirm-session.ts` and a
`sign-in-challenge.ts` that reads auth's `__Host-x_mfa` cookie through `readMfaChallenge`.
One challenge cookie for both shapes, `As of 2026-11-19`: `--password` holds its challenge in the
same cookie through auth's `mfaChallengeOf` / `mfaChallengeCookie` (`templates/sign-in-challenge.ts`
writes both shapes' module); no generated file names a cookie. An app generated before keeps its own
`x_mfa_challenge` code — that file is the app's, and nothing in the framework reads it.

## Processes per container (`ULTIMATE_PROCESSES`)

`runRole` decides once, in the process the platform started (`As of 2026-11-19`). Above one, that
process supervises: it never boots the app, and N children of the same entry point serve one port
through `reusePort` (`sharedPortOption`, `@ultimat3/core`). Production and staging only: `x dev`,
`bun test` and every other environment run one process, and a count asked for there is ignored
with one `ultimate processes ignored` info line.

| Value | Count |
|---|---|
| unset, blank, `auto` | the minimum of the clamps below |
| a positive whole number | that number, checked: refused for the conditions marked *refused* |
| anything else | `X_PROCESSES_INVALID` |

| Clamp (auto) | Value | An explicit count |
|---|---|---|
| `cpu` | cgroup v2 `cpu.max` quota / period (v1 CFS quota beside it), floored, at least 1, at most `navigator.hardwareConcurrency`. **No quota declared (`max`) is 1** | not read |
| `memory` | (`memory.max` − 32 MiB) / 256 MiB, floored; none when unlimited | a warning above it, never a refusal |
| `pool` | `DATABASE_POOL_MAX`, else the role's profile: the children split it, never multiply it | refused, `X_PROCESSES_OVER_POOL` |
| `role` | 1 for `scheduler`, `replicator`, `migrate` | refused, `X_PROCESSES_ROLE_SINGLETON` |
| `shared-state` | 1 for: `lru` in `cache.tiers` with neither `NATS_URL` nor `REDIS_URL`/`VALKEY_URL`; a `runtime.ts` rate-limit or idempotency store whose scope is not `'shared'`; no `DATABASE_URL`; `sync` without `NATS_URL` (or a supplied transport) | refused, `X_PROCESSES_UNSHARED_STATE` |
| `image` | 1 when the image holds no prebuilt store (`x build --target prebuilt`) | not read |
| `platform` | 1 off Linux, where Bun ignores `reusePort` | refused, `X_PROCESSES_UNBALANCED` |

A child whose boot is refused for a reason a restart meets again (`FATAL_BOOT_CODES` in
`supervise-child.ts`: a missing or malformed variable, `X_CONFIG_INVALID`, a key that does not
match, an unresolved import, every `X_PROCESSES_*` refusal — among them an idempotency store an app
module swaps in after boot, seen only by a child) logs `ultimate child refused to boot` with its own
code and fix and tells the supervisor, which stops (exit 1) rather than restart into the same
refusal. A database, bus or migration still on its way is restarted with backoff.

Every boot logs one line: `ultimate processes` with `role`, `count`, `requested`, `binding` (the
clamp that set it: `environment`, `platform`, `role`, `cpu`, `memory`, `pool`, `shared-state`,
`image` or `requested`) and each clamp's number.

| Supervisor | Rule |
|---|---|
| Children | `[process.execPath, ...process.argv.slice(1)]`, `ipc` with `serialization: 'json'`, env `ULTIMATE_CHILD=<i>/<N>`, `ROLE`, and `DATABASE_POOL_MAX` = `childShare(pool, i, N)` |
| `METRICS_PORT` | the supervisor's: `/healthz` (alive, not in a crash loop), `/readyz` (200 only when every child not draining said `ready`), `/metrics` (each child's loopback scrape, `child="<i>"` added, HELP/TYPE once per family). A child's own listener is `127.0.0.1:0`; its role port opens no boot probe |
| Signals | handlers installed before the first spawn; SIGTERM and SIGINT forwarded to every child; SIGUSR2 to a worker container's children only |
| Drain | a child's bound (`readinessGraceMs + drainDeadlineMs`, as it reports it) starts at its `draining` ack, + 2 s, then SIGKILL; one outer ceiling, the longest bound + 6 s from the signal |
| Exit | 0 when every child exited 0; 70 when one exited 70 or was killed at a bound; 1 for any other failure, a child's refusal, or `X_PROCESS_CRASH_LOOP` |
| Restart | never while stopping; backoff 1, 2, 4… s capped at 30 s, reset after 60 s up; 5 unexpected exits of one child in 5 minutes drain the rest and exit 1 (`X_PROCESS_CRASH_LOOP`); 3 failed `/healthz` polls 5 s apart restart a child by drain |
| A child | sends `ready` (`metricsUrl`, `budgetMs`), `draining` (`budgetMs`), `gone` (`code`), `fatal` (`code`); drains on a signal or a `drain` message; leaves on IPC `disconnect` or when its ppid differs from the one it started with |

## Beside a running `x dev` (embedded database)

PGlite takes one process at a time and has no lock of its own: a second one's writes were replaced by
the first one's next, silently. So whoever opens `.x/pgdata` holds `flock(2)` on `.x/pgdata.lock`
(`As of 2026-12`, not on Windows), and every other one waits, `x dev` included: up to 30 s, then
`X_DB_LOCK_TIMEOUT` names the pid and the command. A killed holder holds nothing. Beside a live `x dev`:

| Command | Beside a live `x dev` holding `.x/pgdata` |
|---|---|
| `x db migrate` | applied BY the dev server (`POST /_x/db/migrate`: loopback Host and peer, same-origin — the command sends `Sec-Fetch-Site: same-origin`, so an app's CSRF check lets it through); the report, drift and schema dump are the same. `x dev`'s own `x db gen "…" && x db migrate` fix works as printed. A holder that is still booting (its lock claimed inside the last 120 s, or a new child) is waited for, up to 120 s, on a refused connection only |
| `x db migrate`, app with `database.rowSecurity` | applied by the dev server too: it holds its one session exclusively, runs the pass as `x_migrator`, and serves as `x_app` again before any other statement runs (`dev-db-migrator-hold.ts`). A session that cannot become `x_app` again stops serving: `X_DB_ROW_SECURITY_BYPASSED`, fix `x stop --json && x dev` |
| `x db rollback [--steps n]` | run BY the dev server (`POST /_x/db/rollback`, the same doors); with `database.rowSecurity` under the same hold as `x_migrator` |
| `x db gen` | reads the ledger's checksums from the dev server (`POST /_x/db/ledger`) for its edited-migration check; one that does not answer is a printed line, never a refusal |
| `x db seed`, `x db backfill --write`, `x jobs retry\|cancel\|delete\|promote\|resolve-step\|pause\|resume`, `x auth seal-mfa` | `X_DEV_ALREADY_RUNNING`; the fix stops the holder, runs the command and starts `x dev` again |
| `x db reset\|status\|diagnostics\|recount` | `X_DEV_ALREADY_RUNNING`, as before |
| `x jobs list`, `x tasks list`, `x status`, the dev MCP server's reads | answered by the dev server (`As of 2026-12`) |
| `x token`, `x cache clear`, `x explain`, any other that would open it | `X_DEV_ALREADY_RUNNING`, where it is opened |

With an external `DATABASE_URL` none of this applies: Postgres takes any number of writers.

`x dev` is not green while its database is behind the files (`As of 2026-11-19`): a migration on
disk the ledger lacks is `X_APP_MIGRATIONS_UNAPPLIED` (fix `x db migrate`) on the banner and `/_x`,
an applied one edited since is `X_MIGRATION_CONFLICT`. A migrate or rollback applied through the
dev server ends in a generation, so the finding clears with no save. A schema finding appearing
or clearing never restarts the dev server: the process that answered the 500 answers the 200.

## `x db rollback`

| | |
|---|---|
| What runs | `@ultimat3/db`'s `rollback()`: the migrate lock, one transaction per `down`, most recently **applied** first (not highest id). `--json`: `data` = `{ reverted, steps, files }` |
| Afterwards | the files are still on disk, so each is pending: `x db migrate` re-applies it; delete the `.sql`, `.snapshot.json` and `.hash` to drop the change |
| No `-- down` half | `X_MIGRATION_IRREVERSIBLE`, nothing reversed — a ledger row is never deleted over SQL that was not undone. An empty down UNDER the marker is a reversal that needs no statement, and is reversed |
| A change `x db gen` wrote as two migrations (`<id>`, `<id>_concurrently`) | one step reverses the second half only, and the output says the first is still applied; `--steps 2` reverses both |
| File gone | `X_MIGRATION_CONFLICT`; on the embedded dev database its fix is `x stop --json && x db reset` |
| Outside `development`/`test` | refused `X_MIGRATION_ROLLBACK_DESTRUCTIVE` until `ROLLBACK_ALLOW_DESTRUCTIVE` names **every** migration it would reverse — the migrate role's own override, checked under the lock against the exact rows. An unreadable `ULTIMATE_ENV` counts as production |

`x jobs pause|resume <queue>` refuses a queue the app does not serve (`X_CLI_BAD_FLAG`, the nearest
name in the fix); `resume` of a queue that IS paused always passes, to clear a retired one.

## Errors

`X_CLI_UNKNOWN_COMMAND` `X_CLI_BAD_FLAG` `X_VERIFY_FAILED` `X_NOT_IN_APP` `X_BUN_VERSION`
`X_NOT_IMPLEMENTED` `X_GUARD_INVALID` `X_GUARD_FAILED` `X_GUARD_FINDING_INVALID`

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `BadFlagError` | `X_CLI_BAD_FLAG` | `src/errors.ts` |
| `BuildEntryMissingError` | `X_BUILD_ENTRY_MISSING` | `src/cmd-build.ts` |
| `BunVersionError` | `X_BUN_VERSION` | `src/errors.ts` |
| `CatalogExistsError` | `X_GENERATE_CONFLICT` | `src/errors.ts` |
| `CdpBrowserMissingError` | `X_CDP_BROWSER_MISSING` | `src/cdp-errors.ts` |
| `CdpCallFailedError` | `X_CDP_CALL_FAILED` | `src/cdp-errors.ts` |
| `CdpLaunchFailedError` | `X_CDP_LAUNCH_FAILED` | `src/cdp-errors.ts` |
| `CdpTimeoutError` | `X_CDP_TIMEOUT` | `src/cdp-errors.ts` |
| `DeclarationUnknownError` | `X_DECLARATION_UNKNOWN` | `src/errors.ts` |
| `E2eAppFailedError` | `X_E2E_APP_FAILED` | `src/e2e-errors.ts` |
| `E2eEvaluateCapturedError` | `X_E2E_EVALUATE_CAPTURED` | `src/e2e-errors.ts` |
| `E2eEvaluateThrewError` | `X_E2E_EVALUATE_THREW` | `src/e2e-errors.ts` |
| `E2eEvaluateUnsupportedError` | `X_E2E_EVALUATE_UNSUPPORTED` | `src/e2e-errors.ts` |
| `E2eLocatorAmbiguousError` | `X_E2E_LOCATOR_AMBIGUOUS` | `src/e2e-errors.ts` |
| `E2eLocatorEmptyError` | `X_E2E_LOCATOR_EMPTY` | `src/e2e-errors.ts` |
| `E2eServiceWorkerAbsentError` | `X_E2E_SERVICE_WORKER_ABSENT` | `src/e2e-errors.ts` |
| `ErrorCodeUnknownError` | `X_ERROR_CODE_UNKNOWN` | `src/errors.ts` |
| `FixTargetUnknownError` | `X_FIX_TARGET_UNKNOWN` | `src/errors.ts` |
| `FrameworkSchemaFailedError` | `X_FRAMEWORK_SCHEMA_FAILED` | `src/schema-errors.ts` |
| `JobUnknownError` | `X_JOB_UNKNOWN` | `src/errors.ts` |
| `MissingPositionalError` | `X_CLI_BAD_FLAG` | `src/errors.ts` |
| `MissingSubcommandError` | `X_CLI_BAD_FLAG` | `src/errors.ts` |
| `NoTestFilesError` | `X_TEST_NO_FILES` | `src/errors.ts` |
| `NotInAppError` | `X_NOT_IN_APP` | `src/errors.ts` |
| `PortInvalidError` | `X_PORT_INVALID` | `src/errors.ts` |
| `QuerySubscribesUnknownError` | `X_QUERY_SUBSCRIBES_UNKNOWN` | `src/db-subscribes.ts` |
| `RoleUnknownError` | `X_ROLE_UNKNOWN` | `src/errors.ts` |
| `UnknownCommandError` | `X_CLI_UNKNOWN_COMMAND` | `src/errors.ts` |
| `VerifyFailedError` | `X_VERIFY_FAILED` | `src/errors.ts` |
