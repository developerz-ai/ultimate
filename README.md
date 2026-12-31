<h1 align="center">
  <img src="assets/logo.svg" alt="" width="88" height="88" /><br />
  Ultimate
</h1>

<p align="center"><strong>A full-stack web framework for apps an AI agent writes. Declare an action once: it is the HTTP route, the typed client, the job handle, the MCP tool and the contract test.</strong></p>

<div align="center">

[![CI](https://github.com/developerz-ai/ultimate/actions/workflows/ci.yml/badge.svg)](https://github.com/developerz-ai/ultimate/actions/workflows/ci.yml)
[![Version](https://img.shields.io/npm/v/%40ultimat3%2Fcore?label=version&color=blue)](https://www.npmjs.com/package/@ultimat3/core)
[![Bun version floor](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdeveloperz-ai%2Fultimate%2Fmain%2Fpackage.json&query=%24.engines.bun&label=bun&color=black)](https://bun.com)
[![npm provenance](https://img.shields.io/badge/npm-provenance%20%28SLSA%29-blue)](https://www.npmjs.com/package/@ultimat3/core#provenance)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/developerz-ai/ultimate/badge)](https://scorecard.dev/viewer/?uri=github.com/developerz-ai/ultimate)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Maintained by developerz.ai](https://img.shields.io/badge/maintained%20by-developerz.ai-blue)](https://developerz.ai)

</div>

```sh
bunx create-ultimate myapp && cd myapp && bun run setup && bun run dev
```

Needs Bun >= 1.5.0 and git: no Docker, no account, no env file. From an empty cache to a page on `localhost:3000`: 24 s, one run on an 8-core laptop with little else running, `As of 2026-12-24`; 63 to 80 s on the same laptop fully loaded ([step by step](wiki/Getting-Started.md), [medians and the script that takes them](wiki/Compared.md#measured-and-how-to-reproduce-it)). The gate also needs a [browser](wiki/Installation.md#the-browser-the-gate-drives).

**Status.** Young: first on npm 2026-08-11, 33 majors by 2026-12-25 (`npm view @ultimat3/core time --json`). From now on at most one major every 90 days, sooner only for a security fix that cannot be made without a break; fixes, security fixes included, ship on the latest major only ([Stability](wiki/Stability.md)). No outside security audit ([SECURITY.md](SECURITY.md)). An AI maintains it day to day ([how](#ai-maintained)).

[Getting started](wiki/Getting-Started.md) ·
[Docs](https://ultimate.developerz.ai) ·
[Live demo](https://social-media.ultimate.demo.developerz.ai) ·
[How it compares](wiki/Compared.md) ·
[When not to use it](#when-not-to-use-it) ·
[Check every claim](#check-every-claim) ·
[Known gaps](wiki/Known-Gaps.md)

## What one action gives you

A real action from the reference app, quoted by [`scripts/readme-sample.ts`](scripts/readme-sample.ts), which fails the gate when the two differ:

<!-- readme-sample: examples/dummy/apps/web/app/runs/actions/cancel-run.ts -->
```ts
import { action, t } from '@ultimat3/action';
import { canRunAct } from '../policy';

export const cancelRun = action({
  input: t.object({ orgId: t.uuid, runId: t.uuid }),
  output: t.object({ runId: t.uuid }),
  policy: canRunAct,
  row: ({ input, ctx }) => ctx.runs.runOwner(input.runId),
  idempotent: true,
  mcp: { expose: true, description: 'Cancel a run that is queued or in flight' },
  async handle({ input, ctx }) {
    await ctx.runs.cancel(input.runId);
    return { runId: input.runId };
  },
});
```

`POST /api/runs/cancel`, its OpenAPI operation, `browserClient.cancelRun(...)` in the browser, the `cancelRun` MCP tool and the raw action-job projection `cancelRun.job()` all come from those lines, and the same `canRunAct` decides every one. A typo in a caller is a compile error.

`cancelRun.job()` is not queueable: `registerJobs` rejects it as a job export with `X_ACTION_JOB_UNBRIDGED`. The generic bridge is `agentJob(action, { name, tenant, retry })` from `@ultimat3/ai`. But `agentJob(cancelRun, { name, tenant, retry })` alone runs as the anonymous worker, not the requester, so `canRunAct` refuses it.

The `cancelRun` input above carries `orgId` and `runId`, not a requester ID. For a user-backed cancellation, wrap an action whose input also includes a requester member ID and whose handler delegates to `cancelRun`. Set that ID on the server from the authenticated requester, never from a client field. Pass an `actor` resolver to `agentJob()` that reloads the member within the job's tenant on every attempt, so `cancelRun` checks their current permissions. Register the wrapper action as `cancelRunForRequester` alongside the returned job in the app's `defineApi({ actions: { cancelRun, cancelRunForRequester }, jobs: { cancelRunLater } })`: the bridge needs the wrapper's registered name for its `.job()` projection. Or declare a `job()` from `@ultimat3/jobs`, register it in `jobs`, and do the same lookup in `run`. Then call `await cancelRunLater.enqueue(input)` on the server with the requester ID included. See [queueing an action](wiki/Actions.md#six-generated-artifacts).

**In the box.** Rails' philosophy on Bun, Postgres and SolidJS: jobs, realtime, auth, mail, storage, admin and MCP, one `policy` guarding every way in, and one command, `x verify`, that says whether the app can ship.

> **If you are a coding agent, start with [`llms.txt`](llms.txt)**: every doc, wiki page and package README as one link map.

## Why pick it

| Pick it when | Because |
|---|---|
| an agent writes most of your code | one way per task, `--json` everywhere, and every error carries a stable code, a cause and a `fix:` command |
| you want authz written once | the same `policy` guards HTTP, live queries, jobs, MCP tools and admin |
| you want the boring parts decided | jobs, realtime, auth, mail, storage, i18n, SEO, admin and MCP ship in the box, each gated |
| the app may grow | the same app code from one PaaS process to Kubernetes, and [the places that does not hold yet](docs/idea/17-scale-ladder.md#where-the-invariant-breaks-today) are named |

**Who uses it.**
<!-- generated: production-apps — bun run scripts/production-apps.ts --write -->
9 apps outside this repository build on Ultimate, small to medium in size; at least 1 of them serves production traffic. Owner-reported, `As of 2026-11`: adopters are never named (`scripts/private-names.ts` refuses a name in the tree), so no command here re-derives this line.
<!-- end generated -->

## When not to use it

| Do not pick it when | Why |
|---|---|
| you need Node.js or Deno | Bun only, by design |
| your database is not Postgres | Postgres only |
| your UI is React, Vue or Svelte | SolidJS only |
| you deploy to Vercel functions, Lambda or Workers | containers only: zero platform primitives |
| you want plugins | there is no plugin API: an app wraps a primitive instead |
| you need socket capacity measured across nodes | delivery, ordering and resume across nodes are [tested](wiki/Realtime.md#across-nodes-over-a-real-bus), and fan-out is measured on 3 nodes with in-process sockets ([p99 23.26 ms to 10,000 subscribers](scripts/bench/results/README.md)); real sockets are measured on one node only |
| your policy requires a third-party security audit | there has been none; the posture and the open gaps are in [SECURITY.md](SECURITY.md) |
| you need a vendor with a team behind it | one maintainer organisation; who decides what, and what happens if it stops: [GOVERNANCE.md](GOVERNANCE.md) |

The first five are the maintainer's committed `non_goals` ([`.dz/maintainer/maintainer.yml`](.dz/maintainer/maintainer.yml)); a request against one is declined with the axiom quoted. Every stack it gets compared to, "pick it instead when" first: [Compared](wiki/Compared.md).

## Check every claim

A number written into a file goes stale on the next commit; the command does not. Run the right-hand column.

| Claim | Check it yourself |
|---|---|
| every package is on npm at one version, with a provenance attestation | `npm view @ultimat3/core version` · `bun run scripts/registry-audit.ts --json` |
| with a browser installed, a fresh scaffold is green on its first gate run: checked on every change that is not prose only | the `scaffold-smoke` job in [`ci.yml`](.github/workflows/ci.yml) |
| `x new` writes 194 files (164 with `--no-example`) and asks 0 questions | `bun run scripts/generator-counts.ts --json` |
| a rolling upgrade on Kubernetes drops no request: 0 of 9,274, `As of 2026-12-25` | the `deploy-proof` job in [`ci.yml`](.github/workflows/ci.yml), `docker/deploy-proof/run.sh` |
| realtime recovery on one node, from a forced restart | [`scripts/bench/results/README.md`](scripts/bench/results/README.md), held to the committed JSON by [`scripts/bench-claims.ts`](scripts/bench-claims.ts) |
| every `X_*` code, its owner and its fix | `bun run x -- errors explain <CODE> --json` |

<!-- generated: readme-facts — bun run scripts/readme-facts.ts --write -->
| Fact | Today | Re-derive it |
|---|---|---|
| packages, versioned and published in lockstep | 32 | `bun run scripts/list-workspaces.ts --json` |
| steps in the gate, `x verify` | 21 | `bun run verify --json` |
| coverage, per package and `create-ultimate` | ≥ 95% lines and functions; `cli/` pinned at 95% / 94.3%; `scripts/` pinned at 86% / 91% | `bun run coverage` |
| test files beside their source | 6,000+ | `git ls-files '*.test.ts' '*.test.tsx' \| grep -cE '^(packages\|scripts)/'` |
| `X_*` codes, each with a cause and a `fix:` | 1,400+ | `jq '.errorCodes \| length' framework.manifest.json` |
<!-- end generated -->

**What those numbers do not say:** that a green gate guarantees feature completeness. It asserts what its steps check, no more ([`scripts/lib/gated-apps.ts`](scripts/lib/gated-apps.ts)).

## Errors are instructions

Not a mock-up: what an app's terminal prints, built in [`packages/db/src/drift-findings.ts`](packages/db/src/drift-findings.ts). `scripts/readme-facts.test.ts` fails when the two differ.

```
X_DB_DRIFT: schema differs from migrations
  cause: table "posts" has column "publish_at" not present in any migration
  fix:   bunx x db gen "add publish_at"   # declare publish_at on its entity first, or this writes nothing; no entity should hold it: restore the edited migration, then bunx x db reset
```

A `fix:` naming no command, call or file fails the gate's `errors` step. A shipped code never changes meaning. → [Every code](wiki/Error-Codes.md)

## The eight primitives

`entity` · `policy` · `action` · `mutator` · `query` · `job` · `route` · `task`. A feature that fits none of them does not ship, and a new capability is a factory over one (`llm()` returns an action, `backfill()` a job). → [The eight primitives](wiki/The-Eight-Primitives.md) · [the spec](docs/idea/02-primitives.md)

Packages are tiered and **imports only go down**, a build error otherwise: [`scripts/lib/tiers.ts`](scripts/lib/tiers.ts), `bun run boundaries`. Every package and its job: the [package map](docs/architecture/01-package-map.md).

## The live demo

[A social network](https://social-media.ultimate.demo.developerz.ai), its image published from `main` after a green CI run that changed what the image ships. The data is fabricated and every row is decided by a policy. Not in it: `likes` and `comments` have no write path, and no island subscribes to its live query or its channels. Source: [`dummy/social-media-clone/`](dummy/social-media-clone/).

![The live demo's public feed: a social network built on Ultimate, every post visible or not by one policy](assets/demo-feed.png)

## Navigate

| You want | Go |
|---|---|
| the reference manual | [ultimate.developerz.ai](https://ultimate.developerz.ai), searchable · the same pages in [wiki/](wiki/Home.md) |
| an API or a blog instead of the default dashboard | `--shape api` or `--shape blog`, same gate: [Shapes](wiki/Shapes.md) |
| whether it fits a project this size, and how much code you do not write | [docs/idea/21-the-range.md](docs/idea/21-the-range.md) |
| idiomatic usage, every primitive once | [examples/dummy/](examples/dummy/README.md) |
| your own cache, mail or storage driver | [Adapters](wiki/Adapters.md) |
| why a decision was made · how it is built · running it | [docs/idea/](docs/idea/README.md) · [docs/architecture/](docs/architecture/README.md) · [docs/ops/](docs/ops/README.md) |
| what changed · what a major breaks, and the edit it takes · how it is released | [CHANGELOG.md](CHANGELOG.md) · [wiki/Upgrading.md](wiki/Upgrading.md) · [PUBLISHING.md](PUBLISHING.md) |

## AI-maintained

Ultimate is maintained by [developerz.ai](https://developerz.ai), and an AI does the daily work: it triages issues, reviews pull requests, drives its own to green and cuts releases, under a committed policy ([`.dz/maintainer/maintainer.yml`](.dz/maintainer/maintainer.yml)). Who decides what, and what happens if either stops: [GOVERNANCE.md](GOVERNANCE.md).

## Contributing

`bun install && bun run verify` (the gate; green = shippable), then [CONTRIBUTING.md](CONTRIBUTING.md) and [adding a feature](docs/architecture/15-adding-a-feature.md). Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

MIT © [developerz.ai](https://developerz.ai)
