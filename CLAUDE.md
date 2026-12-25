# CLAUDE.md

Guidance for any coding agent in this repository. `AGENTS.md` is a symlink to this file: one source.

## Ultimate

A full-stack, **Bun-only**, opinionated web framework: Rails' philosophy on Bun + Postgres +
SolidJS, where **the primary developer is an AI agent**. The promise: **reduce the number of
problems the author has to worry about** — every decision the framework makes is one an agent does
not have to.

This repo is the framework: the `@ultimat3/*` packages, the `x` CLI, the docs, the wiki and three
tracked apps, each gated on its own `expectedRed` table.

**Status:** released, every package in lockstep. Semver covers the primitive shapes, the `x` CLI,
the tier table and the `X_*` codes; from v31 one major per 90 days (`X_RELEASE_MAJOR_WINDOW`),
breaks wait on `next` (`X_BREAKING_ON_MAIN`): [`wiki/Stability.md`](wiki/Stability.md).

**This page states no version number, on purpose.** Every release fact is a command: what is
stamped, on npm, attested, tagged, released:
[`PUBLISHING.md`](PUBLISHING.md#facts-as-commands).

## Design axioms (override any instinct that conflicts)

1. **One way to do each thing.** Ambiguity is the tax agents pay. Never add a second path.
2. **Define once, project everywhere.** One `action` → HTTP + OpenAPI + typed client + job handle + MCP tool + tests.
3. **Enforced, not documented.** A convention that isn't a build error doesn't exist.
4. **Errors are instructions.** Stable code + cause + exact fix command + `--json`.
5. **One command means shippable.** `x verify` is the contract.
6. **Static path never pays for the app path.** Separate bundle graphs, hard boundaries.
7. **Deploy anywhere = containers only.** Zero platform primitives in the framework.
8. **Ultimate ships mechanism; your app ships convention.** Mechanisms and *structural* conventions
   ship; *business* conventions never do, an app wraps a primitive for its own
   ([why](docs/idea/19-mechanism-not-convention.md)).
9. **Useful, then efficient.** Working function first. Never cut or stub a feature, or leave it `X_NOT_IMPLEMENTED`, to hold
   a budget: raise it by the measured amount, number and reason in the same diff
   (`bun run budget-raises`). Bytes that buy no function are still a defect. Axiom 6 is not traded.

## Finding code: ulsp

Ask the `ulsp` MCP server before a grep and read loop: `explore` for where something is and how it works, `relations` for who calls it. Before you change a symbol run `impact`, and fix the cause its callers share. Grep stays right for strings, comments and config.

## Commands

Run everything from the repo root. Release rehearsal, coverage, the app gate, a new package, schema
dumps and lockfile ranges: [`CONTRIBUTING.md`](CONTRIBUTING.md#-less-often).

| Task | Command |
|---|---|
| install | `bun install` |
| fresh clone to running | `bun run setup` — idempotent; safe to re-run after every pull |
| **the gate** | `bun run verify` — `x verify` at the repo root. Green = shippable; its steps: `VERIFY_STEP_NAMES`, `packages/cli/src/verify-step.ts`. Many cores for minutes: CI runs it on every push |
| **the gate, on your machine** | `bun run verify:fast` — the steps that need no database, browser or test run; CI's runners gate the suites |
| typecheck · lint | `bun run typecheck` (queues; one compiler per checkout) · `bun run lint`, fix: `bun run lint:fix` |
| test (all) | `bun run test` — every framework suite, opt-in ones included |
| test (one file) | `bun test ./packages/core/src/errors.test.ts [-t '<name>']` — **always a path, and `./`**: a bare `-t` loads every file, a bare `packages/<pkg>` is a substring filter, also running `examples/dummy/packages/<pkg>` under the wrong config |
| test services | `docker compose -f docker/docker-compose.test.yml up -d --wait`, then `set -a; . docker/test-services.env; set +a` — in RAM; unset, live suites skip |
| before reporting | `bun run preflight [<paths>]` — cheap ratchets, touched units' coverage, serve-graph on a moved src file: one verdict |
| before merging a PR | `bun run scripts/pr-ready.ts <n>` — head-commit + required checks, each bot's approval on the head, open threads, mergeable, what a person wrote last named with `--read <id>`: one verdict (`--required` is not it) |
| a new error code | `/add-error-code`, or `bun run new-error-code -h` — registration, wiki row and HTTP status in one command |
| the CLI, in-repo | `bun run x -- <args>`; an app command takes `--cwd examples/dummy` (at the root: `X_NOT_IN_APP`) |
| dev MCP server | `bun run x -- mcp serve --cwd examples/dummy` — routes, schema, policies, tests, logs, read-only SQL: ask it before grepping |
| **every guard** | [`docs/architecture/guards.md`](docs/architecture/guards.md), generated from their headers |

## Layout

```
packages/       the framework — one package per responsibility, tiered (see below)
examples/dummy/ the reference app: every primitive, once, idiomatically
dummy/social-media-clone/  the deployed demo app: its image published from green main
dummy/docs-site/  the wiki as a static site
docs/idea/      what and why — the design spec; README.md is its index, as in every docs/ folder
docs/architecture/  how it's built — internals
docs/ops/       running an app for real — PaaS → Compose → K8s, secrets, observability, runbooks
docs/history/   why things are the way they are — decision records moved out of this file
docs/plans/     dated execution plans; status.yml per plan
wiki/           the reference manual, the one documentation source (GitHub wiki + `dummy/docs-site`)
scripts/ docker/  setup, verify, guards, manifest, release, bench; Dockerfile, compose, helm
framework.manifest.json  GENERATED: every package, tier, X_* code and its file. `bun run manifest`; never hand-edited
```

## Package tiers — imports may only go DOWN

A package may import from strictly lower tiers. Never sideways within a tier, never upward.
Enforced by `bun run boundaries`. [`scripts/lib/tiers.ts`](scripts/lib/tiers.ts) is the executable
copy of this table, and they must agree.

| Tier | Packages |
|---|---|
| 0 | `core`, `schema` |
| 1 | `i18n`, `money`, `time`, `cache`, `seo`, `db`, `storage`, `flags` |
| 2 | `entity`, `policy`, `http`, `auth` |
| 3 | `action`, `query`, `jobs`, `realtime` |
| 4 | `render`, `pwa`, `mcp`, `ai`, `manifest`, `mail`, `ui`, `notify`, `scraping` |
| 5 | `admin`, `testing`, `cli`, `effects` |

Declared sideways edges, one line each ([record](docs/history/tier-decisions.md)):

- `core → schema` — the reverse stays forbidden: `t` is in every bundle graph.
- `realtime → query` — a live query is a query.
- `cli → admin` — the dev dashboard is the admin package's.
- `cli → testing` — already a runtime dependency of the CLI.
- `create-ultimate → cli` — tier 6, and its only permitted import.

A package above the tier its imports allow needs a `FLOOR_ABOVE` row (`X_TIER_FLOOR_UNDECLARED`).
One that fits no tier is a design to fix, never a wider table.

## The eight primitives

`entity` · `policy` · `action` · `mutator` · `query` · `job` · `route` · `task`

Everything in the framework is one of these. **A feature that fits none doesn't ship.** No ninth. Canonical shapes: [`docs/idea/02-primitives.md`](docs/idea/02-primitives.md).
A new capability arrives as a **factory over an existing primitive**, never a new kind of thing:
`llm()` returns an `action`, `backfill()` returns a `job` ([why](docs/history/primitive-factories.md)).
Both lists: `PRIMITIVE_KINDS` and `PRIMITIVE_FACTORIES` in `packages/core/src/registrar.ts`.

## Non-negotiables

- **Bun only.** No Node-specific APIs unless via `node:` and unavoidable, with a `why:` comment (`bun run node-imports`).
- **No new dependencies** without a strong reason stated in the PR — the bar is [`docs/idea/18-build-vs-wrap.md`](docs/idea/18-build-vs-wrap.md).
- **No `any`.** Biome fails the build. Use `unknown` + a schema parse.
- **Never throw a bare `Error`.** Subclass `UltimateError` with a code, a cause, and an executable `fix:`. Codes are `X_SCREAMING_SNAKE` and stable forever once shipped. In tests too: `expect.unreachable` states a test's verdict (`scripts/test-bare-error.ts`); a `new Error` handed to the code under test is input, not a verdict.
- **One file, one job.** Target < 200 LOC, hard ceiling ~500: split before it.
- **Named exports only.** No default exports. `src/index.ts` re-exports the public API explicitly — no blind `export *`.
- **`import type` / `export type`** for type-only imports (`verbatimModuleSyntax` is on).
- **Tests next to source** as `<file>.test.ts`. A test that can't fail isn't a test.
- **`--json` on every CLI command and every error.**
- **No hardcoded user-facing strings.** Everything through `t()`.
- **No raw colours.** Semantic tokens only, in every component and stylesheet.
- **No date formatted without an explicit IANA `timeZone`.** No ambient default, anywhere.
- **No float money.** `Money = { readonly minor: number; readonly currency: string }`, always both — one declaration in `@ultimat3/schema`, never restated and never a `bigint`.

## Conventions

- File names `kebab-case.ts`. Biome owns the format.
- A 1–4 line header comment per file stating its single responsibility. Comments explain **why**, never what.
- Every package carries `README.md` (public API) + `CLAUDE.md` (boundary, deps, commands), with `AGENTS.md` a link to it. This file stays ≤ 12,000 bytes and a package's ≤ 24 KB or its pin (`bun run scripts/claude-md-size.ts`): history goes to `docs/history/`.
- Route files: `page.tsx` on `site/`/`app/`; `api/` holds none. `site/` never imports `app/`. i18n catalogs: `packages/i18n/catalogs/*` in an app. Both in full: [`00-conventions.md`](docs/architecture/00-conventions.md#files-and-modules).
- Docs style: lead with the rule, fragments over sentences, tables for any ≥3-row structure, no meta-framing, no trailing summary. Date load-bearing claims `As of 2026-07`.

## Where things live

| Need | Go to |
|---|---|
| the coding contract in full | [`docs/architecture/00-conventions.md`](docs/architecture/00-conventions.md) |
| **adding a feature, step by step** | [`docs/architecture/15-adding-a-feature.md`](docs/architecture/15-adding-a-feature.md) |
| which rung of the scale ladder a claim belongs to | [`docs/idea/17-scale-ladder.md`](docs/idea/17-scale-ladder.md) |
| every error code | [`wiki/Error-Codes.md`](wiki/Error-Codes.md) |
| every CLI flag | [`wiki/CLI-Reference.md`](wiki/CLI-Reference.md) |
| tables, with no ORM | `entity()` declares; `postgresDriver()` (`packages/entity/src/pg-driver.ts`) is hand-written SQL |
| realtime capacity, measured | [`bench/results`](scripts/bench/results/README.md) |

## CI

Free runners only (public repo), under 5 min, one runner per unit; never a lint/typecheck job
beside the gate, whose parts `verify` merges. Each job's question is the comment above it in
`ci.yml`; all jobs and other workflows: [`ci-split.md`](docs/history/ci-split.md#the-jobs-one-line-each).

## How to work

Act as an independent senior engineer: do the full job. Don't ask what the code, the
docs or a sensible default answers: decide, then state the decision. Fix, test, document, run the
gate. Find the root cause; fix what you find along the way. Ask only before an irreversible or
outward-facing act the owner hasn't already asked for.

## Note

No git worktrees in this checkout: a team of subagents shares it, on disjoint file sets. (Another
repo the owner may be editing on a non-`main` checkout: work in a git worktree there.)

**Many agents, one machine:** a worker runs its own files, the coordinator the gate, once; heavy runs queue in one memory ledger (`x heavy status`, [guide](wiki/Many-Agents.md)).

**Only the top-level agent spawns subagents.** A subagent works and reports back; it never
delegates ([why](docs/history/feature-workflow.md)). Too large a scope is said in the report;
the top-level agent widens the split.
