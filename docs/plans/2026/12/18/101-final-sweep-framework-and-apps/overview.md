# Final sweep: absorb what downstream apps rebuilt, then move every app to latest

## Goal
Close the friction 15 production apps hit (forks, gate wrappers, copied slices, runtime incidents),
fix the framework's own red rows (flakes, `next` lane, upgrade tooling), release, then upgrade every
downstream app to that release and delete its workarounds. Every change on `main` is additive
(window opens 2027-03-09, `wiki/Stability.md:5`); breaks park on `next`.

## Context
- Bun-only, Postgres with no ORM, Solid 2 (`solid-js` 2.0.5, since 32.0.0), SCSS modules + tokens, tiers 0–5 (`scripts/lib/tiers.ts`).
- Primitives: nothing new. OIDC sign-in is an `action` + `route` factory set in `auth`; limiter spend is `jobs` mechanism; codemods, guard allow-lists, deploy emit are CLI over existing config. No ninth.
- Evidence base, as of 2026-12-18, `main` `91de9ea38` (32.0.1): 15 downstream repos in two orgs import `@ultimat3/*` — 9 on 32.0.0, 4 on 31.x (31.49.0 ×2, 31.51.0, 31.63.2), 2 infra consoles. Discover them, never hard-code: `pc-ws list` then `grep -l '@ultimat3/' <repo>/{,*/,*/*/}package.json`. Plans name no downstream repo; slices 12–14 describe each by shape.
- Runtime evidence came from one of the two clusters (48h of logs, read-only); the other was unreachable (slice 15 re-pulls it).
- Reference patterns: superseded-workaround table `packages/cli/src/superseded.ts:37`; codemod with frozen fixture `packages/cli/src/codemods/compose-dev-name.ts` + `compose-dev-name-frozen-fixture.ts`; helm parity test `packages/cli/src/scaffold-helm-parity.test.ts`; boot warning code `packages/entity/src/all-truncated.ts`; guard config parse `packages/cli/src/guards-built-in.ts:31`.

## Tiers touched
| Package | Tier | Why it must change |
|---|---|---|
| `core` | 0 | module-scope `node:path` reads block browser-only hosts (`version.ts:11`, `app-dir.ts:8`) |
| `db` | 1 | worker pool `max: 8` ignores job concurrency (`pool-profile.ts:78`) → `X_DB_POOL_EXHAUSTED` in production |
| `cache` | 1 | lone `CLOUDFLARE_API_TOKEN` refuses boot (`purge-env.ts:70`) |
| `i18n` | 1 | no browser translator (`app-catalogs.ts:7` at module scope) |
| `auth` | 2 | 5 apps carry 772–1373 LOC of near-identical OIDC sign-in |
| `jobs` | 3 | limiter spendable only via `job({ limiter })` (`limiter.ts:57`); no standard webhook signature schemes; memory-only ledger |
| `realtime` | 3 | every NATS client named `ultimate` (`nats-transport.ts:301`); one error line per disconnect |
| `ai` | 4 | per-run agent overrides (tool subset, model, bounds, cost) |
| `ui` | 4 | un-namespaced `shimmer` mixin collides with app mixins (`tokens/_effects.scss:66`) |
| `testing` | 5 | preload: per-test timeout, test-storage cleanup |
| `cli` | 5 | budgets need a prior build; suite deadline fixed at 480 s; guards severity-only → forks; `x upgrade` source codemods; OpenAPI path merge drops methods (`app-openapi.ts:40`); deploy emit; retire preStop |

Lowest tier first. No new sideways/upward edge.

## Sweeps
**Owner ruling (2026-12-18):** up to **10 agents per sweep**, a mix of Opus and Fable; Fable takes the design-heavy slices (marked ★). PR cap widened to ~250 files; above 150 files the review is `feature.md` §Splitting (3): two area-split `bug-hunter` passes, `concurrency-auditor`, `security-auditor`. The executor asks nothing: decisions below are final; each sweep merges on `bun run verify` + CI + reviews green.

| Sweep | Slices | Agents → exclusive paths | Est. files | Tier band |
|---|---|---|---|---|
| 0 | 01 | coordinator only | ~25 | — |
| 1 | 02, 03 | A `db/src/pool-*`, `core/src/config-jobs*` · B `realtime/src/nats-*`, `core/src/telemetry-loop*` · C `cache/src/purge-env*`, `core/src/{version,app-dir,cache-eviction,secret-source,secrets-store}*`, `i18n/src/{app-catalogs,browser-*}*` · D `jobs/src/limiter*`, `jobs/src/webhook-*` · E★ `auth/src/oidc-*`, `auth/src/index.ts`, `auth/README.md` · F `cli/src/templates/sign-in-oidc*`, `cli/src/cmd-g-auth*` · G `examples/dummy/**` | ~110 | 0–3 |
| 2 | 04, 05, 08 | H `cli/src/{verify-*,budgets-*,cmd-verify*,app-openapi*}` · I `testing/src/preload*`, `testing/src/storage-*`, `cli/src/cmd-g-job*` · J★ `cli/src/guards-{built-in,vendored}*`, `cli/src/codemods/guard-*` · K `cli/src/templates/guard-<promoted>*`, `guards-shipped-names.ts`, `scaffold-guards.ts` · L `ai/src/agent*`, `ai/src/run-*` · M `ui/src/tokens/**`, `cli/src/prerender*` · N `examples/dummy/**`, `dummy/**` | ~170 | 4–5 |
| 3 | 06, 07 | O★ `cli/src/codemods/{filtered-write-*,all-bounded-*,solid-web-*,on-mount-*}` · P `cli/src/{upgrade-plan*,cmd-upgrade*,messages-upgrade*}`, `cli/src/codemods/{compose-dev-*,dependabot-*}`, `cli/src/kit/managed*` · Q `cli/src/superseded*`, `doctor-superseded*` · R `scripts/upgrade-fixture*`, `.github/workflows/upgrade-fixture.yml`, `examples/upgrade-from-31/**` · S★ `cli/src/{cmd-deploy-kustomize*,scaffold-kustomize*,deploy-probes*}` · T `cli/src/{cmd-retire*,cmd-env*}` · U `docs/ops/**`, `docker/README.md` | ~200 | 5 |
| 4 | 09, 10 | V flakes (files named by `flake-hunt` runs) · W 500-LOC splits `realtime/**` · X 500-LOC splits `cli/**`, `jobs/**`, `auth/src/errors*` · Y `.github/workflows/ci.yml`, `scripts/test-shard*` · Z docs `packages/*/{README,CLAUDE}.md`, `wiki/**` | ~150 | 0–5 |
| — | 11 | coordinator: release the minor | ~5 | — |
| 5 | 12, 13, 14 | one agent per downstream repo, ≤ 10 at once, each in **its own repo** (worktree if not on `main`), one PR there | per repo | — |
| 6 | 15 | coordinator: acceptance | ~5 | — |

## Plan files (execute in order)
1. [`01-lanes-and-backlog.md`](01-lanes-and-backlog.md) — `next` lane, open PRs/issues, flake-hunt tracking.
2. [`02-runtime-tiers-0-3.md`](02-runtime-tiers-0-3.md) — pool reserve, NATS identity + reconnect noise, purge env, browser-safe core/i18n, limiter spend, webhook schemes.
3. [`03-auth-oidc.md`](03-auth-oidc.md) — OIDC sign-in as mechanism; template shrinks to wiring.
4. [`04-gate-one-command.md`](04-gate-one-command.md) — `x verify` needs no wrapper: auto-build, scaled deadline, app step set, preload, OpenAPI merge.
5. [`05-guards-extend.md`](05-guards-extend.md) — per-guard `allow` instead of forks; convergence codemod; promote structural guards.
6. [`06-upgrade-tooling.md`](06-upgrade-tooling.md) — `x upgrade --plan --json`, source codemods, data-safe dev rename, superseded scan, N-1 fixture in CI.
7. [`07-deploy-and-ops.md`](07-deploy-and-ops.md) — kustomize emit from the chart's source, `x retire --wait`, env contract, probe check, docs/ops fixes.
8. [`08-ai-and-ui.md`](08-ai-and-ui.md) — agent per-run overrides; Sass member clash as one code.
9. [`09-quality-ratchets.md`](09-quality-ratchets.md) — flake bar, 500-LOC splits, CI < 5 min.
10. [`10-docs.md`](10-docs.md) — thin/stale package docs, wiki pages for every new mechanism.
11. [`11-release.md`](11-release.md) — cut the minor.
12. [`12-downstream-patch-hop.md`](12-downstream-patch-hop.md) — the 32.0.0 apps → latest, delete workarounds.
13. [`13-downstream-major-hop.md`](13-downstream-major-hop.md) — the 31.x apps and the vendoring library → latest.
14. [`14-downstream-infra.md`](14-downstream-infra.md) — two infra repos: consoles + hand-written manifests.
15. [`15-acceptance.md`](15-acceptance.md) — re-measure: logs, gates, forks count, finished tracker.

## Done when
- `bun run verify` green on `main`; `bun run scripts/reference-app-gate.ts` green; `bun run scripts/finished.ts --check` 10/10 (flake row green).
- `npm view @ultimat3/core version` = the slice-11 release; every downstream repo pins it, its CI green on `main`.
- Downstream: 0 `"off"` rows in any `guards/shipped.json` backed by an `app-*` fork of a shipped guard; 0 gate wrappers whose only job is build-before-verify or suite sharding; 0 `patchedDependencies` on `@ultimat3/*`.
- Runtime (48 h, both clusters): 0 `X_DB_POOL_EXHAUSTED` in worker roles; NATS connections carry app/role/host; disconnect lines summarised.

## Risks / open questions
- **Claims the code disproves** (do not plan them):
  - "Errors have no machine-readable retry" — `ErrorRetry` is on every `UltimateError` and in `--json` since 2026-10-01 (`packages/core/src/error-retry.ts:14`). Downstream prose encodings become a superseded-scan row (06).
  - "No keyed critical section" — `lockKey`/`holdKey` exist (`packages/entity/src/pg-lock.ts:1-3`). Hand-rolled advisory locks become a superseded-scan row + a wiki example (06, 10).
  - "No upgrade command" — `x upgrade` exists (`packages/cli/src/cmd-upgrade.ts`); the gap is source codemods (~6 of 661 breaking entries) and multi-major hops.
  - "No limiter" — `limiter()` exists (`packages/jobs/src/limiter.ts:57`); the gap is spending it outside `job({ limiter })`.
  - "Webhook verification missing" — `X_WEBHOOK_SIGNATURE_INVALID`/`_STALE` exist; verify is left to the app (`packages/jobs/src/webhook-receiver.ts:3-8`). Gap: standard schemes.
- **Worker pool default change** (02): deriving `max` from concurrency raises connections per worker by the reserve; the changelog states it, the `max_connections` comparison in `packages/cli/src/doctor-processes.ts` must use the derived default, not the old 8.
- **Dev compose rename data loss** (06): `compose-dev-name` silently moves a running dev stack to empty volumes. Highest-priority upgrade fix; must land before slice 12 runs `x upgrade` on 8 apps.
- **Sass prefixing is a break** — 08 ships detection now; the `t.fx-*` rename parks on `next` (`scripts/lib/next-breaks-list.ts`).
- **NATS drop root cause unconfirmed** — 5,000 outages/48 h on one app only (others on the same server: 0). 02 adds the loop-lag signal to confirm; the app-side fix (if a blocked loop) is in 12.
- **Vendoring library pinned at 31.49.0** — its upstream provider must re-release first (13 orders it).
- **One org's cluster not reached**; needs the SSH key + kubeconfig variables its infra repo names (15).
- **Guard promotions** (05): promote only structural guards; three candidates (`slop-wording`, `ui-tells`, `third-party-marks`) are business convention — stay app-side (axiom 8).
