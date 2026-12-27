# Roadmap

Twelve milestones. Each one ends in a **working demo app plus green `x verify`** — never a package that only compiles.

Status markers are load-bearing, not decoration: `x verify`'s `roadmap` step (`scripts/roadmap.ts`)
reads this table and fails the build if a row loses its marker, or if a milestone marked ✅ is
missing the packages/files its own **Ships** column names. `As of 2026-08`.

| Status | Meaning |
|---|---|
| ✅ | shipped — packages exist, tests pass, enforced by `x verify`'s `roadmap` step |
| 🚧 | in progress — some artifacts exist, the milestone is not yet closed |

| # | Status | Milestone | Ships | Done when |
|---|---|---|---|---|
| 0 | ✅ | **Skeleton + error contract** | `packages/core` (`UltimateError`, ALS context, config loader), `schema` (Standard Schema over a dependency-free builtin provider, exposed as `t`), root tooling, `scripts/boundaries.ts`, `x verify` shell | `x verify` runs and passes on an empty repo; a thrown `X_*` error renders identically in terminal and `--json`; boundary violations fail the build |
| 1 | ✅ | **HTTP + entity + policy** | `http` over `Bun.serve`, `entity` over a hand-written `postgresDriver()`, `policy`, typed env validated at boot | demo: a hello app with one entity, one protected route, one denial; `X_ENV_MISSING` fires in <100ms on a missing key |
| 2 | ✅ | **`action` + `query` + typed client** | `action`, `query`, generated HTTP routes, OpenAPI, typed client, contract tests | demo: CRUD driven by the typed client, and `x verify` includes contract diff. **"No hand-written fetch" was never true in a BROWSER and this row claimed it until 2026-08-23** — `rpc()` pulled `@ultimat3/action` into the chunk, so `cli/src/templates/resource-form-island.ts` emitted a plain `fetch` into every `x g resource` output and both tracked apps did the same. `As of 2026-10` neither does: the template sends through `clientTransport`, and `scripts/browser-transport.ts` refuses a raw `fetch` in an island (`X_BROWSER_TRANSPORT_BYPASS`). **The stated cost was wrong in both directions and is now measured**: 42,584 B, not 36 kB — and **65% of it was two string constants**, because `client.ts` imported `BUILD_ID_HEADER`/`IDEMPOTENCY_HEADER` from `./http`, dragging `@ultimat3/http`, `@ultimat3/cache`, `@ultimat3/policy` and the invoke runtime along for `'x-ultimate-build'`. Fixed 2026-08-23: `rpc` is **14,760 B** and `queryClient` **12,757 B**, with the flight pipeline tree-shaken out unless a caller opts in. An island still posts to the path the server minted — 14.8 kB is not free against a 20 kB budget — but the gap is now a budget decision, not a structural one (#333) |
| 3 | ✅ | **Rendering + router + `site`/`app` split** | SolidJS integration (Solid 2 since 32.0.0, pinned `2.0.5`), own router, four render modes, `stream` default, surfaces + hard `site/` → `app/` boundary | demo: landing page in `site/` at **0kb JS** and a streaming dashboard in `app/`; a deliberate cross-surface import fails the build |
| 4 | ✅ | **SEO + images + budgets** | typed `meta`, `ld.*` helpers, sitemap/robots from the route table, RSS by `buildFeed()`, image pipeline, per-route budgets in `x verify` | demo landing page scores 100 SEO with **CLS 0**; deleting a description is a build error; a budget regression names the import chain |
| 5 | ✅ | **Jobs + tasks + mail + storage + scheduler** | outbox enqueue, `step.run` / `step.sleep` / `step.waitForEvent`, `pg` driver, `task` cron with leader election, mail, `Bun.s3` storage | demo: signup → onboarding job with a 3-day sleep, verified with the frozen clock; a failing step retries **only that step**; job tests in `x verify` |
| 6 | ✅ | **Realtime tier 1–2** | channels, live `query`, `replicator` role, incremental matcher, NATS fanout, `sync` role | demo: a collaborative list updating live across two clients — proven `As of 2026-10` by the reference app's e2e suite in a real browser — `examples/dummy/apps/web/e2e/two-tabs.e2e.test.ts` drives two tabs of one origin over one `/_x/sync` socket — and by the **client harness**. Neither tracked app pins a red step (`expectedRed` is `{}` in `scripts/lib/gated-apps.ts`). The **50k-socket forced-restart benchmark** moved out of this row — see *Open at 1.0.0* below ([`03-realtime.md`](./03-realtime.md)) |
| 7 | ✅ | **Caching, four tiers, one tag graph** | request memo, in-process LRU, Redis tier, CDN headers + purge, `invalidates` fanout, ISR regeneration | demo: publish an ISR-backed post and observe memo/LRU/Redis/page/CDN all invalidate from one `invalidates: [tag.post]`. An untagged cached query is **not** a gate failure: `X_CACHE_UNTAGGED_QUERY` is reserved `As of 2026-08` and no `.ts` file raises it, so review catches it, not `x verify` ([`05-caching.md`](./05-caching.md)) |
| 8 | ✅ | **PWA + offline + version skew** | generated `sw.js`, precache derivation, manifest/icons/splash from one source icon, required offline fallback, immutable build ID, N-deploy retention (`assets.retain`), `AppUpdateAvailable` | **BUILT AND PROVEN IN A BROWSER, the six-deploy claim included, `As of 2026-11`.** `x dev`, the container and the static export emit `manifest.webmanifest`, `sw.js` and `x-sw-register.js` ([#390](https://github.com/developerz-ai/ultimate/issues/390), [#362](https://github.com/developerz-ai/ultimate/issues/362) — `packages/cli/src/pwa-artifacts.ts`, `packages/cli/src/sw-artifacts.ts`). `packages/cli/e2e/service-worker.e2e.test.ts` drives a real Chrome: the worker installs, activates, takes control, serves a precached document offline and falls back to the offline document for a runtime route with nothing cached. The deploy half is demonstrated too: `packages/cli/e2e/six-deploys.e2e.test.ts` opens a tab on build 0 with an `interaction` island not yet booted, deploys six times — each round edits the island's source, so every build has a new chunk hash, and `update()` is the harness's own, handed a restart under a new `BUILD_ID` — then clicks: build 0's island boots, its chunk answers 200 from the `assets.retain` window over a local disk, the page logged no 404 and its service worker posted `AppUpdateAvailable` for each of the six builds. The same run without `assets.retain` meets a 404 and a dead island, so the test can fail. What was missing was retention, not a harness: `update()` refuses only when nothing hands it a deploy. This row read ✅ until 2026-08-27 on a library nothing called, and 🚧 from then until the test above landed. `x status` shipped `As of 2026-11-15` and reads back the server half — the build each live worker runs and each `--url` origin's `/readyz`; the build each open tab runs is the sync node's, read in `x dev`'s `/_x` live panel ([`12-build-deploy.md`](./12-build-deploy.md)) |
| 9 | ✅ | **AI-first surface** | MCP dev server, `x.manifest.json`, every action as an MCP tool, `llm` gateway, versioned prompts + evals, pgvector hybrid search, branch databases (`x db branch`; `x branch`, a whole branch environment, is not planned `As of 2026-11-16` — [Known gaps](../../wiki/Known-Gaps.md#open-by-decision)) | demo: an agent drives the demo app end-to-end through MCP only — migrate in a branch DB, run tests, publish a post — with **identical authz** to the UI; evals run in `x verify` |
| 10 | ✅ | **Admin + generators + `x new`** | generated admin dashboard (with its own MCP surface), all `x g` generators, `create-ultimate`, `/_x` dev dashboard complete | `bunx create-ultimate myapp && cd myapp && bun run setup && bun run dev` is <60s with **no Docker and no env editing** — measured `As of 2026-09-11`, 6,802ms for `bun run setup`'s six steps on a warm Bun cache, 12.0s when the install is cold. **Four commands, not three**: `x new` installs nothing, so `x dev` straight after `cd` stops on `X_BUILD_FAILED` naming `bun install`. **`x new`'s output clears the whole gate on the FIRST pass**, `budgets` included, when it is reached through `bun run check` — which was `x build --target static` and then `x verify`, and the build is what writes the `.x/build-stats.json` the `budgets` step weighs. `As of 30.0` the build runs inside `budgets` and the gate is `x verify` alone ([`21-cli-verify-and-stop`](../plans/2026/11/02/101-absorb-reinvented-patterns/21-cli-verify-and-stop.md)). That is how CI asserts it, `As of 2026-09`: `scaffold-smoke` runs the app's own `bun run setup && bun run check` **once, with no waiver and no fix-follow** ([`scripts/scaffold-gate.ts`](../../scripts/scaffold-gate.ts)) — one pass is all a box gets, so a gate that repaired the tree it was measuring could not tell you whether the first run was green. **`lint` is clean on the first run**, zero diagnostics across every source file the scaffold writes, measured `As of 2026-09-11`. It used to depend on the app's name: the templates emitted `@<app>/…` before `@ultimat3/…`, so `x new zebra` started with 4 `organizeImports` findings where `x new alpha` started with 0, until `sortedImports` closed the import-order half ([Known gaps](../../wiki/Known-Gaps.md)). **It is an unmodified green gate** `As of 2026-09`, which it was not before: the allowance that let `budgets` stay red is gone, because a scaffolded app now builds before it verifies and the allowance had nothing left to excuse. `budgets` is asserted **green**, never merely not-red — a skip would mean that static build bought nothing and nobody would see it. The wider claim — **every** `x g` generator's output gating the same way — is covered too `As of 2026-08-22`: the job runs `scripts/scaffold-first-run.ts`, which projects the run from the CLI's own `GENERATORS` registry rather than a sample, then the gate above over the result |
| 11 | ✅ | **Deploy + docs + 1.0** | `x build --target docker\|binary\|static`, `packages/cli/src/serve.ts`, the scaffolded `apps/web/server.ts` + `prerender.ts` + Dockerfile + `docker-compose.prod.yml`, dev/prod compose, Helm with per-role HPAs, graceful drain everywhere | the demo app runs on one Compose box **and** a K8s cluster from one image; on **Kubernetes**, a rolling restart drops no HTTP request and cuts no running job — measured by `.github/workflows/ci.yml`'s `deploy-proof` job (`docker/deploy-proof/run.sh`), which fails on one non-2xx, and `As of 2026-11` on a job held across the roll that ran more than once, ran past a v1 worker that did not retire, or a v2 that did not claim after the migration the roll applies. **HTTP, not sockets**: the proof runs without `sync`; a socket's recovery is measured by the forced-restart bench below, not by a roll. Compose is the single-node rung and makes no such claim ([`17-scale-ladder.md`](17-scale-ladder.md)): one published port has one binder, so a restart there is a restart |

Milestones 12–14 — desktop, mobile, OTA — are **not planned**, `As of 2026-11-16`: designed, never started, and moved to [Known gaps](../../wiki/Known-Gaps.md#open-by-decision) with the extension point an app uses instead — see [Not planned](#not-planned-milestones-12-to-14) below.

## Open at 1.0.0

1.0.0 shipped the 28 packages, the docs and the three build targets; the packages number 31 `As of 2026-10`. What this table once claimed and cannot yet prove is named here rather than marked ✅ — a status marker nobody can check is the thing the `roadmap` step exists to prevent.

Nothing in this table is open `As of 2026-09-24`; the rows below record what closed.

**Closed since**: the two-platform deploy proof (milestone 11). `.github/workflows/ci.yml`'s `deploy-proof` job (`docker/deploy-proof/run.sh`) scaffolds an app on this tree's packages, installs it into kind with `x deploy --method helm`, and upgrades it under mixed GET/POST load, failing on one non-2xx. **Green on `main`**, `As of 2026-09-24`: run 35937459222 on `c283c112`, **0 of 9,028 requests failed** (2,364 answered by the old build, 6,664 by the new). Compose is the single-node rung and makes no invisible-restart claim ([`17-scale-ladder.md`](17-scale-ladder.md)). The proof runs without `sync`, which ships off by default: it needs NATS, a replicator and `wal_level=logical` in kind, so its claim is HTTP and jobs, never sockets. `As of 2026-11` v1 and v2 differ by a migration (one nullable column, `x db gen`), and a job that holds for 90 s — past the 25 s drain budget — is enqueued just before the upgrade: the proof refuses unless it ran exactly once, on the v1 worker the roll retired (`jobs.worker.retiring` with the job in flight, then `jobs.worker.retired`), and a job enqueued after it is claimed by v2 writing the new column. `RETIRE_SECONDS=0 bash docker/deploy-proof/run.sh` turns the retire off, and that run must refuse.

**Closed since**: a scaffolded app now has a deployable artifact. [`packages/cli/src/serve.ts`](../../packages/cli/src/serve.ts) boots a role with no dev watcher and no `/_x`, `ROLE=migrate` applies migrations through the db ledger and exits — the release phase a PaaS asks for — and `x new` writes `apps/web/server.ts`, `apps/web/prerender.ts`, `docker/Dockerfile`, its `.dockerignore` and `docker/docker-compose.prod.yml` ([`templates/scaffold-app.ts`](../../packages/cli/src/templates/scaffold-app.ts), [`templates/scaffold-container.ts`](../../packages/cli/src/templates/scaffold-container.ts)). That was the missing half of "one command produces something you can run"; it is **not** the two-platform proof, which is a measurement on real infrastructure and remains open.

Four known gaps sat inside what did ship — the compose host port paired with `replicas` > 1, the shared cache tier's Lua `DEL` of keys it never declared in `KEYS`, `x build --target binary`, and `resolveEnvironment()` declared in two packages. **All four are closed** `As of 2026-08`. [`CHANGELOG.md`](../../CHANGELOG.md) records what each fix proves, under the release that closed it.

The deploy proof is a measurement, not code. It does not block an app built on 1.0.0; it blocks the claim above being repeated as fact.

**A docs site, built by Ultimate, reverses the 2026-08-23 decision below**, `As of 2026-11-06`
(plan 101, [`42-adopt-docs-site`](../plans/2026/11/02/101-absorb-reinvented-patterns/42-adopt-docs-site.md)).
The reason: every GitHub wiki page answers `x-robots-tag: none`, so search engines skip the whole
manual. `wiki/` stays the ONE source — the GitHub wiki and `dummy/docs-site` are both projections of
it, and the site is a third tracked app gated by its own `x verify` at 0 KB of script. A per-code
page needs no anchor in the table: the site's reader splits `wiki/Error-Codes.md` into one page per
row at `/errors/<code>`, and `wiki/Upgrading.md` into one per major at `/upgrading/<major>`.
`ERROR_DOCS_URL` moves to `<site>/errors/<code>` only after the site has served for two weeks, in a
scheduled major.

The decision it reverses, as written: milestone 11 no longer named a docs site or per-code docs
pages, `As of 2026-08-23`. Both were dropped when `wiki/` became the only public documentation
surface ([`19-cutting-a-major.md`](../architecture/19-cutting-a-major.md)). The error-code
documentation surface was [`wiki/Error-Codes.md`](../../wiki/Error-Codes.md), which the gate's
`errors` step requires a row in for every declared code — still true, and now also the source of
every code's page.

### Closed: the 50k-socket forced-restart benchmark

Measured `As of 2026-08` by [`scripts/bench/restart-bench.ts`](../../scripts/bench/restart-bench.ts); the run's own report and transcript are committed under [`scripts/bench/results/`](../../scripts/bench/results/), and every number below is read off [`50k-restart.json`](../../scripts/bench/results/50k-restart.json).

**What was measured: one `sync` node, over `InProcessTransport`, `SIGKILL`ed with no drain.** 50,000 real WebSocket clients, no `reconnect` frame ever sent, so recovery is each client's own `backoffDelay` alone. This is **per-node capacity**. It is not a NATS result and not a multi-node result — cross-node fanout was not in the path ([`17-scale-ladder.md`](./17-scale-ladder.md)).

| Measure | Count | p50 | p90 | p99 | max |
|---|---|---|---|---|---|
| Reconnect | 50,000 of 50,000 | 53.4s | 101.6s | 128.7s | 145.7s |
| First patch on the reconnected socket | **49,981 of 50,000** | 54.0s | 105.5s | 127.8s | 145.7s |

Every client reconnected. **19 never received a channel patch before the window closed**, so the first-patch percentiles are over 49,981 clients, not 50,000 — "all 50,000 recovered" overstates the file.

That second row was labelled "time-to-consistent" until 2026-08 and never measured consistency: the harness recorded `lastSeenSeq` and read it nowhere, so a patch the node dropped was invisible to it. It times reconnect *and* resubscribe *and* one delivery — reachability. The timings are unchanged and still stand; only the name was wrong. Delivery is measured separately, `As of 2026-08`: 10,000 clients, a probe every 200ms, **1,666,882 patches received, 0 observed sequence gaps** (a lower bound — a hole is only visible between two frames one connection received) — the only run with delivery accounting, and it is not evidence about 50,000.

**What a channel's recovery costs is admission control**: first delivery trails reconnect by ~0.6s at p50, and the shipped `AcceptBudget` default lets 500 sockets a second in, so 50k take at least 100s. Measured: p90 of the first patch 105.5s, the last socket back after 145.7s, and 19 of 50,000 without a patch inside the window. 156,851 connect attempts were shed at the door, the reason a forced restart is not a self-inflicted thundering herd. **DB load was not measured**, nor was the matcher: the bench server has no database and no live query ([`15-risks.md`](./15-risks.md)).

Raising the ceiling would measure a different framework, so mitigation 6 in [`03-realtime.md`](./03-realtime.md) — adopting another protocol if our matcher were the bottleneck — is not triggered by this result.

## One demo app, twelve stages

The same application grows through every milestone. A regression in M3 surfaces while building M9, because it is the same app.

| After | The demo app is |
|---|---|
| 0–1 | one entity, one protected route, a typed error, a validated env |
| 2 | full CRUD over the typed client; OpenAPI published |
| 3–4 | a blog: 0kb-JS marketing pages + streaming authed dashboard, 100 SEO, CLS 0 |
| 5 | signup triggers a durable onboarding flow with a 3-day sleep and a nightly digest task |
| 6 | the post list updates live across two browsers; presence indicators on the editor |
| 7 | published posts invalidate memo/LRU/Redis/ISR/CDN from one declaration |
| 8 | installable (**done**); works offline (**done and browser-proven**, `As of 2026-08` — `packages/cli/e2e/service-worker.e2e.test.ts`); survives six deploys with a tab left open (**done and browser-proven**, `As of 2026-11` — `packages/cli/e2e/six-deploys.e2e.test.ts`, with `assets.retain`) |
| 9 | an agent publishes a post through MCP with the same authz as the UI |
| 10 | reproducible from `bunx create-ultimate` in under 60 seconds |
| 11 | running on Compose and on K8s from one image; rolling restarts invisible on K8s (`deploy-proof`) |

## Milestone anatomy

Every milestone, without exception:

| Element | Requirement |
|---|---|
| Packages | complete public types, implemented happy path, typed throws for named errors |
| Tests | >=2 regression-catching tests per package, plus the milestone's own test type |
| Demo | the shared demo app advanced visibly; a screenshot or a terminal transcript |
| `x verify` | green, with the milestone's new checks added to the gate |
| Errors | every new failure mode has an `X_*` code, a `fix:`, and a docs stub |
| Docs | the relevant `docs/idea/` doc updated where reality diverged from the plan |

A milestone is not done because the code exists. It is done when the gate covers it.

## Sequencing rule

**Ship 0–5 before touching realtime.**

A framework with excellent DX, durable jobs, and enforced SEO is already shippable and already better than the alternatives for most apps. Milestones 0–5 are a product: entities, actions, a typed client, four render modes, a 0kb static path, and a job system with durable steps. Someone can build and sell a real application on that.

A half-built sync engine is worth nothing. It cannot be shipped partially, it cannot be demoed honestly, and it consumes the attention that everything else needs — and it is ~70% of total effort ([`15-risks.md`](./15-risks.md)). Starting there is how this project would die with 40 packages and no users.

| Rule | Consequence |
|---|---|
| Milestones are strictly ordered; no parallel starts | one demo app grows through all twelve, so regressions surface immediately |
| Every milestone ends green | `x verify` never carries known failures forward |
| Realtime was gated on a measured benchmark (M6) — waived at 1.0.0, **met after** | M6 shipped on API surface and tests alone. The 50k-socket forced-restart number has since been measured and published (*Open at 1.0.0* above), so **per-node** realtime capacity is quoted as a result rather than a target. Multi-node capacity is still a target |
| Tier 3 local-first shipped in 21.0.0, opt-in | An entity declares `persist: true` (`packages/entity/src/entity.ts`) and its records outlive a reload: the page's durable store is IndexedDB (`packages/realtime/src/local-store-idb.ts`, memory with one `X_LOCAL_STORE_UNAVAILABLE` warning where IndexedDB is blocked), written by `packages/realtime/src/record-persister.ts`, and writes the network refused wait in the page's outbox and replay in order over HTTP (`page-outbox.ts`). There is no OPFS store and no `local-store.ts` any more; this row described both until 2026-09-23 |
| Scope cuts come off the back, never the middle | dropping M11's Helm chart is acceptable; dropping M4's budgets is not |
| A milestone that grows past its demo gets split | a milestone with no demo is a milestone with no definition of done |

## v1 boundary

| In v1 | Deferred |
|---|---|
| Milestones 0–11 | tier 3 local-first — the **durable** backing only; the in-memory half shipped, see the rule table above |
| Realtime tiers 1–2 | plugin API |
| `pg` job driver (redis/nats behind the interface) | multi-region replication |
| Postgres + pgvector | mobile/desktop app targets — designed, then **not planned**, see below |
| One admin dashboard | theming marketplace, template gallery |
| Docker / binary / static targets | vendor-specific deploy adapters (never, per [axiom 7](./00-thesis.md)) |

## Not planned: milestones 12 to 14

Mobile and desktop left the deferred column for a **design**, [`16-app-targets.md`](./16-app-targets.md), and never left the design. **Not planned, `As of 2026-11-16`**: finished means the list of intended work is empty, not that every idea was built ([`finished.md`](../history/finished.md)). Nothing below exists in code — no package, no `x build` target, no gate step — and no ✅ / 🚧 marker is true of these rows, so the `roadmap` step reads none of them.

Each is a row of [Known gaps](../../wiki/Known-Gaps.md#open-by-decision), "Open by decision", naming the extension point an app builds on instead. `x branch`, a whole branch environment, went with them.

| # | Milestone | The design proposed | State |
|---|---|---|---|
| 12 | **Desktop** | `x build --target desktop` over Tauri: the same `app/` bundle in a window, keychain session, updater wiring | not planned |
| 13 | **Shared core + mobile runtime** | `@ultimat3/tokens` at tier 1 and `@ultimat3/native` at tier 4, React Native as the second view layer, `route.targets`, `screen.tsx`, two new gate steps | not planned |
| 14 | **OTA + native code** | the Expo Updates protocol served by the app's own `storage`, `x ota publish/rollback/status`, a runtime-version fingerprint that refuses a mismatched bundle | not planned |

The design's three load-bearing decisions stand, so a future plan that takes it up does not re-litigate them:

| Decision | Consequence |
|---|---|
| **A screen is a `route`**, not a ninth primitive | the eight-primitive rule survives a second view layer; a native capability the server must trust is an `action`, as it already was |
| **Tokens move down to tier 1**, `ui` re-exports them verbatim | a tier-4 native runtime cannot import sideways into tier-4 `ui`; the move is additive, so no major |
| **No native component kit** | Mirroring the UI catalog means maintaining a native counterpart for every component, including every future addition, forever. Tokens and a runtime, not a kit |
