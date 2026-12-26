# Contributing

Ultimate has **one blessed path per job**. A contribution that adds a second way to do something
that already works will be declined — that ambiguity is the tax agents pay.

A fix lands on `main`: no older major takes one ([Stability](wiki/Stability.md)). Who reviews and
merges, and what the maintainer bot may decide: [GOVERNANCE.md](GOVERNANCE.md). Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## 🚀 Setup

```sh
bun run setup    # bun version check, install, .env.development.local
bun run verify   # the gate: 21 steps, one command. Green = shippable
```

Requirements: **Bun >= 1.5.0** (`engines.bun` in `package.json`). Nothing else. No Node, no Docker,
no database — `x dev` runs embedded Postgres (PGlite), in-process events, and S3 to a local
directory. Without Chrome or Chromium the browser tests of the `e2e` step skip here; CI runs them.

| Command | Does |
|---|---|
| `bun run setup` | fresh clone to running |
| `bun run x -- <args>` | run the `x` CLI from source: `bun run x -- errors explain X_DB_DRIFT --json`. The gate at this root is `bun run verify`: `x verify` here answers `X_NOT_IN_APP` |
| `bun run verify` | the CI gate, locally |
| `bun run test` | every package's tests, opt-in suites included; `examples/` is gated by its own `x verify` |
| `bunx tsc --noEmit -p packages/<pkg>/tsconfig.json` | one package's types, when `tsc -b` stops in another project; the package's `tsconfig.json` excludes its tests, so `bun run scripts/test-typecheck-gate.ts` checks those |
| `bun run help <word>` | which script is for what, by a word or an `X_` code; bare, the ones used most. Every guard, with what it refuses: [`docs/architecture/guards.md`](docs/architecture/guards.md) |
| `docker compose -f docker/docker-compose.test.yml up -d --wait` | the test services: Postgres (pgvector, its standby, and one with `wal_level=logical` over TLS), pgbouncer, Redis, NATS, an S3 gateway and a mail catcher — all in RAM, no fsync, no logs. `down` leaves nothing |
| `set -a; . docker/test-services.env; set +a` | points the suites at them (`TEST_*_URL`). Without it every live suite skips; with it `bun run verify` runs what CI runs |

## 🧰 Less often

| Task | Command |
|---|---|
| rehearse a release on real apps | `heavy bun run release:rehearse --app <dir>` — clones, upgrades to this tree, reports what is newly red |
| coverage, per unit | `bun run coverage` — 30 packages, `create-ultimate` and `scripts/` · `bun run coverage:package <pkg>` |
| **the app gate** | `bun run scripts/reference-app-gate.ts` — builds the three apps (`x build --target static`), then verifies. `--app <dir>` gates one |
| new framework package | `bun run scripts/new-package.ts <name> --tier <n>` |
| both tracked apps' schema dumps | `bun run schema-dumps` regenerates `packages/db/schema/` in each · `--check` only reports |
| stale `@ultimat3/*` ranges in `bun.lock` | `bun run lockfile` reports, `bun run lockfile:fix` edits |

## ✅ The gate

**`bun run verify`: green means shippable.** CI runs the same 21 steps in parts and folds them into
the required `verify` check. The other required check is the developerz.ai review. Jobs beside the
gate (scaffolds, containers, Windows, macOS, coverage): [`ci.yml`](.github/workflows/ci.yml).

It **is** `x verify`, run at the repo root: one step list, defined once in
`VERIFY_STEP_NAMES` in `packages/cli/src/verify-step.ts`, so a contributor and a user see the same steps. A step that has
nothing to check here is reported as skipped (`-`), never as passed.

| Step | Fails on |
|---|---|
| `typecheck` | any type error; `any` is banned, and a cast is not a fix |
| `lint` | Biome: formatting, `any`, unused, default exports |
| `boundaries` | a tier violation (see below) or an app surface violation |
| `filesize` | a file over 500 lines |
| `package-shape` | a package missing `README.md`, `CLAUDE.md`, `tsconfig.json`, `src/index.ts` |
| `errors` | an empty/advice-only `fix:`, a shipped code missing from `wiki/Error-Codes.md`, or a documented code no source declares |
| `unit` | any failing test that is not one of the typed suites below; a flake is a failure |
| `contract` `live` `job` `e2e` `eval` | any failing `*.<type>.test.ts` suite (or any test under `e2e/`) |
| `exercise` | an action, query or job that fails when run once on generated rows |
| `drift` | an app schema that no migration recorded |
| `contract-diff` | a breaking change to a published action without a version bump |
| `budgets` | per-route JS bytes or LCP over the declared limit, and a route that reads a live hook with no island to receive the rows (`X_LIVE_ROUTE_NO_ISLAND`) |
| `seo` `i18n` `policy` | a page with no title or description; a missing or unreachable catalog key; an action or query with no policy, or a permission no role grants |
| `manifest` | the manifest differs from what the code produces, or cannot be generated |
| `roadmap` | a milestone status marker out of sync, or a shipped milestone naming no verifiable artifact |

`--only <steps>` runs a part and prints `NOT A GATE RUN`; there is no `--skip`. "Green" has to mean the same
thing for everyone (axiom 5).

## 📦 Import tiers (a build error, not a preference)

A package may import from a **strictly lower** tier. Never sideways within its own tier unless the
edge is listed in `scripts/lib/tiers.ts`, never upward.

| Tier | Packages | May import |
|---|---|---|
| 0 | `core` `schema` | — |
| 1 | `i18n` `money` `time` `cache` `seo` `db` `storage` `flags` | 0 |
| 2 | `entity` `policy` `http` `auth` | 0–1 |
| 3 | `action` `query` `jobs` `realtime` | 0–2 |
| 4 | `render` `pwa` `mcp` `ai` `manifest` `mail` `ui` `notify` `scraping` | 0–3 |
| 5 | `admin` `testing` `cli` `effects` | 0–4 |

```sh
bun run scripts/boundaries.ts --json
```

Declared sideways edges live in one table with a reason each. Adding one is a design decision that
needs a reviewer, not a convenience.

## 🧱 Code rules

| Rule | Detail |
|---|---|
| One file, one job | target < 200 lines, hard ceiling 500 |
| Public API | `src/index.ts`, explicit re-exports; no `export *` unless purely types |
| Errors | `src/errors.ts`, subclass `UltimateError`. **Never `throw new Error`** |
| Every error | stable `X_*` code + cause + **runnable fix command** + docs URL |
| No `any` | `unknown` plus a schema parse |
| Exports | named only, no defaults |
| Imports | `import type` / `export type` for types (`verbatimModuleSyntax`) |
| Files | `kebab-case.ts`; tests beside the source as `<file>.test.ts` |
| Comments | a 1–4 line header stating the module's single responsibility, explaining WHY |
| Strings | zero hardcoded user-facing text — everything through `t()` |
| Colour | semantic tokens only, never a raw hex, anywhere |
| Money | `{ minor: number; currency: string }`, never a float |
| Time | store UTC, format with an explicit IANA `timeZone` |
| `--json` | every command, every script, every error |

Style: single quotes, semicolons, 2-space indent, 100-column lines, trailing commas. Biome owns
all of it — do not argue with the formatter, run `bunx @biomejs/biome check --write .`.

A new error code is one command, which writes the registration, its `wiki/Error-Codes.md` row and
its HTTP status decision together (tier ≤ 4 takes exactly one of `--status`/`--off-socket`, tier 5
neither). Shipped codes never change:

```sh
bun run new-error-code X_FOO_BAR --package <pkg> --title '…' --cause '…' --fix '…' (--status <n> | --off-socket)
```

Docs style: lead with the rule, fragments over sentences, tables for any structure of three rows
or more, no meta-framing, no trailing summary. Date a load-bearing claim: `As of 2026-11`.

## 🧪 Tests

Every package ships at least **two tests that would catch a real regression**. `expect(true)` is
not a test.

| Rule | Why |
|---|---|
| Never mock the database — clone it | a mocked query cannot catch a wrong query |
| Never read the wall clock — advance the frozen one | a test that depends on `Date.now()` fails at midnight |
| Never reach the network unmocked | the sealed network fails it by design, with the mock line |
| No `retry:` anywhere | a flake is fixed or deleted the day it flakes |
| Name tests through the type helpers | `unitTest`, `jobTest`, … so `x verify` can filter them |

```ts
import { expect } from 'bun:test';
import { unitTest } from '@ultimat3/testing';

unitTest('rejects a cross-org actor', async () => {
  await expect(canPostWrite).toDenyPolicy({ actor: outsider, input: { orgId: org } });
});
```

## ➕ Adding a framework package

```sh
bun run scripts/new-package.ts seo --tier 1 --description "Metadata, sitemaps, robots"
```

It scaffolds the seven contract files, an `UltimateError` subclass, and two passing tests. Then:

1. Add the package to the tier table in `scripts/lib/tiers.ts` (the generator places it, you
   confirm the tier is the lowest one its real imports allow).
2. Write `README.md` (what it owns, its public API, why it exists) and `CLAUDE.md` (boundary, deps,
   commands, at most 24 KB: `bun run scripts/claude-md-size.ts`).
3. Add it to the publish-order table in `PUBLISHING.md`. `.github/workflows/release.yml` needs no
   edit: its publish list is derived from `scripts/list-workspaces.ts`. Lockstep versioning means it
   releases with everything else — after its one-time bootstrap publish, which
   `bun run scripts/registry-audit.ts --json` names when it is owed.
4. `bun run scripts/verify.ts`.

## ✍️ Commits and PRs

Conventional commits, imperative mood, lower case:

```
feat(query): live queries reject an unbounded select
fix(cli): the gate exits non-zero when a step throws
docs(jobs): step names are identifiers, not labels
chore(deps): bump biome to 2.4.16
```

Types: `feat` `fix` `perf` `refactor` `docs` `test` `chore` `ci`. A `!` after the scope marks a
breaking change, which for this repo means a major, a `BREAKING —` changelog line and a section in
`wiki/Upgrading.md` ([cutting a major](docs/architecture/19-cutting-a-major.md)).

Branch from `main`, keep the PR to one change, add a note when a user
sees it (a file of its own in `docs/changelog/unreleased/`, named like your branch with `-` for each `/`: a heading such as
`### Fixed` and its bullets), fill in the checklist in the PR template — including
the error-code table for any new `X_*` code.

## 🧭 Where things live

| Path | Holds |
|---|---|
| `packages/*/src` | the framework, one responsibility per file |
| `scripts/` | repo automation in Bun TS; `scripts/lib/` is the reusable half |
| `docker/` | one image, N roles, plus the Helm chart |
| `docs/idea/` | the design documents the code is accountable to |
| `.github/` | CI, the OIDC release workflow, issue and PR templates |
