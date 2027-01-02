// The web role's serve-graph module count, each raise stated with its number and reason. Split
// from `serve-graph-ceilings-fixture.ts` at the file ceiling; `serve-graph.test.ts` holds a build
// to it. A raise names the modules, often by pointing at the other two ledgers' entries.

/**
 * measured: 888 — the 796 `SERVING_ROLE_CEILING` measured (`serve-graph-serving-ceiling-fixture.ts`)
 * plus the 92 `serve-web.ts` adds (41 CLI, 36 MCP, 15 PWA).
 * raised 975 → 980, measured 980 (2026-10-05, plan 101 sweep 1c): the same five modules named on
 * `SERVING_ROLE_CEILING`, which every role carries.
 * raised 980 → 982, measured 982 (2026-10-05, plan 101 sweep 2): the same two modules named on
 * `SERVING_ROLE_CEILING` for sweep 2.
 * raised 982 → 984, measured 984 (2026-10-05, plan 101 sweep 7): `core/src/metrics.ts` hit the
 * 500-line ceiling and split by responsibility into `metric-errors.ts`, `metric-registry.ts` and
 * `metric-series.ts` (+3), and `storage/src/driver-s3-absent.ts` left `driver-s3.ts` (+1); the
 * action and query `deprecation.ts` copies collapsed into one `core/src/deprecation.ts` (−1 net).
 * raised 984 → 987, measured 987 (2026-10-05, plan 101 sweep 8b, native Windows): the two modules
 * named on `SERVING_ROLE_CEILING` for sweep 8b, and `cli/src/island-package-dedupe.ts` — the island
 * build resolves every `@ultimat3/*` import to the app's one copy, which a Windows `file:` install
 * without symlinks had bundled twice (+15 KB on `/posts`).
 * raised 987 → 992, measured 992 (2026-10-05, plan 101 sweep 8c): the five modules named on
 * `SERVING_ROLE_CEILING` for sweep 8c.
 * raised 992 → 994, measured 994 (2026-10-05, plan 101 sweep 9): `render/src/island-hold.ts` (named on
 * `SERVING_ROLE_CEILING`, #506) and `cli/src/island-runtime.ts` (#505: the page runtime built once
 * per page instead of inlined into every realtime island; split out so `island-bundle.ts` stays
 * under the ceiling).
 * raised 994 → 998, measured 998 (2026-10-05, plan 101 sweep 9b): `cli/src/theme-brand.ts` (the one
 * reader of an app's `apps/web/shared/theme.ts` brand, inlined with its CSP hash), and the island
 * build's duplicate-module guard — `island-duplicates.ts` (detection), `island-duplicate-refusal.ts`
 * (refuse a framework duplicate, warn on a third-party one) and `island-entry-missing.ts` (the
 * refusals moved out so `island-bundle.ts` stays under the 500-line ceiling).
 * raised 998 → 1004, measured 1004 (2026-10-06, plan 101 sweep 10a): the six modules named on
 * `SERVING_ROLE_CEILING` for sweep 10a.
 * raised 1004 → 1011, measured 1011 (2026-10-06, plan 101 sweep 10b): the seven modules named on
 * `SERVING_ROLE_CEILING` for sweep 10b.
 * raised 1011 → 1024, measured 1024 (2026-10-06, plan 101 sweep 10c): the five named on
 * `SERVING_ROLE_CEILING` for 10c, MCP human confirmation and its audit hook on the web role —
 * `mcp/src/confirmations.ts`, `confirmation-gate.ts`, `confirmation-store.ts`,
 * `confirmation-postgres.ts`, `confirmation-errors.ts`, `audit-hook.ts`, `confirmation-decide.ts` (an approval
 * must carry back the exact arguments `view` showed, compared by keyed digest) — and
 * `mcp/src/errors-transport.ts`, the transport error classes split out so `errors.ts` stays under
 * the 500-line ceiling once the eight confirmation codes are registered.
 * raised 1024 → 1026, measured 1026 (2026-10-06, plan 101 sweep 10d): the two modules named on
 * `SERVING_ROLE_CEILING` for 10d (`admin/src/mcp-scopes.ts` is behind the admin mount's lazy import).
 * raised 1026 → 1029, measured 1029 (2026-10-06, plan 101 sweep 11): the three modules named on
 * `SERVING_ROLE_CEILING` for 11.
 * raised 1029 → 1030, measured 1030 (2026-10-06, plan 101 sweep 11b): `realtime/src/nats-subscriptions.ts`,
 * named on `SERVING_ROLE_CEILING` for 11b.
 * raised 1030 → 1032, measured 1032 (2026-10-07, plan 101 sweep 12c): the two modules named on
 * `SERVING_ROLE_CEILING` for 12c.
 * raised 1032 → 1035, measured 1035 (2026-10-07, sweep 13a): the three modules named on
 * `MIGRATE_CEILING` for 13a — the web role reaches every module the serving roles do.
 * raised 1035 → 1036, measured 1036 (2026-10-07, sweep 13b): `jobs/src/errors-tenant.ts` — the terminal
 * `X_JOB_TENANT_MISMATCH` a webhook delivery or a queued agent refuses a wrong org with.
 * raised 1036 → 1037, measured 1037 (2026-10-07, sweep 14): `entity/src/transition-pins.ts` — the
 * columns a transition's policy read, pinned into its compare-and-set (#702).
 * raised 1037 → 1038, measured 1038 (2026-10-07, 26.0.0 app feedback): `core/src/log-tee.ts` — `addLogSink`,
 * the supported log tee, reached through `logger.ts` by every module that logs (retired in 31.0.0:
 * the tee is `subscribe('log.record', …)` on core's instrumentation bus).
 * raised 1038 → 1039, measured 1039 (2026-10-08, 26.1.0): the module named on
 * `SERVING_ROLE_CEILING` for route-presented modals.
 * raised 1039 → 1053, measured 1053 (2026-10-08, Web Push): the two modules named on
 * `SERVING_ROLE_CEILING`, and the twelve the `@ultimat3/pwa` barrel the web role already loads now
 * carries — RFC 8291 encryption and its receiving half, the RFC 8292 signer and its key pair, the
 * sender, the runtime, the two stores, the subscribe actions and the client's meta name
 * (`installedVapid()` feeds `sw.js`'s push handler and `<meta name="x-push-key">`).
 * raised 1053 → 1054, measured 1054 (2026-10-08, 26.1.0 browser entry): `pwa/src/skew.ts` —
 * `detectSkew` and `AppUpdateAvailable`, split from `version-skew.ts` so `@ultimat3/pwa/client`
 * carries them without the error table; the web role reaches it through the pwa barrel.
 * raised 1054 → 1055, measured 1055 (2026-10-08, 26.1.0): `pwa/src/push-hosts.ts` — the push
 * services the sender may dial, checked at subscribe and at send (an endpoint from a request body
 * resolves wherever its owner points it), reached through `push-send.ts`.
 * raised 1055 → 1056, measured 1056 (2026-10-09, 27.2.0): `storage/src/errors-promote.ts`, the
 * module named on `SERVING_ROLE_CEILING` for 27.2.0.
 * raised 1056 → 1058, measured 1058 (2026-10-09, #738): the two core modules named on `MIGRATE_CEILING`.
 * raised 1058 → 1060, measured 1060 (2026-10-09, #710): the two modules named on
 * `MIGRATE_CEILING` for #710.
 * raised 1060 → 1061, measured 1061 (2026-10-09, #710 row 9): `auth/src/login-identity.ts`, the
 * module named on `MIGRATE_CEILING`.
 * raised 1061 → 1062, measured 1062 (2026-10-10, channel events from app code): the module named
 * on `SERVING_ROLE_CEILING`, which every role carries.
 * raised 1062 → 1063, measured 1063 (2026-10-10, events-only islands are never held):
 * `cli/src/island-realtime-state.ts` — which realtime islands read the record store or the outbox
 * (held, #506) and which only follow a channel, read off the names each imports from the barrel.
 * raised 1063 → 1065, measured 1065 (2026-10-10, #752): the two entity modules named on
 * `MIGRATE_CEILING` for #752.
 * raised 1065 → 1066, measured 1066 (2026-10-10, the bus is not a boot dependency of a publisher):
 * `cli/src/runtime-bus.ts`, the module named on `SERVING_ROLE_CEILING`, which every role carries.
 * raised 1066 → 1067, measured 1067 (2026-10-10, PR #755 review): `realtime/src/nats-dial-wait.ts`,
 * the module named on `SERVING_ROLE_CEILING`.
 * raised 1067 → 1072, measured 1072 (2026-10-10, isr purge + keyed query): the five render
 * modules named on `SERVING_ROLE_CEILING`, which every role carries.
 * raised 1072 → 1073, measured 1073 (2026-10-11, PR #757 review): `cli/src/isr-query-guard.ts` —
 * the `query` a page is handed; outside production it says once when an `isr` page reads a
 * parameter its `revalidate.query` does not list (one stored document for every value of it).
 * raised 1073 → 1078, measured 1078 (2026-10-11, a channel recovers after a bus outage): the five
 * modules named on `SERVING_ROLE_CEILING` — the web role reaches every module the serving roles do.
 * raised 1078 → 1080, measured 1080 (2026-10-11, an isr page is one entry however its URL is
 * spelled): the module named on `MIGRATE_CEILING`, and `cli/src/runtime-address.ts` — the URL a
 * `static` or `isr` document is rendered at and kept under, the address the router matched.
 * raised 1080 → 1085, measured 1085 (2026-10-11, sitemap sections): the five modules named on
 * `SERVING_ROLE_CEILING` — the web role reaches every module the serving roles do.
 * raised 1085 → 1086, measured 1086 (2026-10-14, #773): the module named on `MIGRATE_CEILING`.
 * raised 1086 → 1087, measured 1087 (2026-10-17, a DB blip degrades the limiter): the module named
 * on `MIGRATE_CEILING`.
 * raised 1087 → 1091, measured 1091 (2026-10-17, #790): the four modules named on
 * `SERVING_ROLE_CEILING` for #790.
 * raised 1091 → 1094, measured 1094 (2026-10-18, F13 `surface: 'meta-split'`): `mcp/src/meta-split.ts`
 * (the three dispatchers and the effect boot check), `meta-split-call.ts` (their dispatch: wrong tool,
 * preview, `confirmed_by_user`) and `meta-host.ts` (the server half both meta doors call, moved out of
 * `meta-call.ts` so neither imports the other).
 * raised 1094 → 1095, measured 1095 (2026-10-20, an unknown predicate operator is refused): the one
 * module named on `MIGRATE_CEILING` for that change, `entity/src/operator.ts`.
 * raised 1095 → 1097, measured 1097 (2026-10-22, Bun idle timeout + `seo.robots.groups`): the
 * two modules named on `MIGRATE_CEILING` for that change.
 * raised 1097 → 1098, measured 1098 (2026-10-26, a filtered update judged as ONE batch): the one
 * module named on `MIGRATE_CEILING` for that change — the web role reaches every module the
 * serving roles do.
 * raised 1098 → 1100, measured 1100 (2026-10-28, `jobWorker({ maxInFlight })`): the two modules
 * named on `MIGRATE_CEILING` for that change.
 * raised 1100 → 1101, measured 1101 (2026-10-29, `navigation: { modal: true, prefetch: 'intent' }`):
 * the one module named on `SERVING_ROLE_CEILING` for that change.
 * raised 1101 → 1121 (2026-10-31): `indexes: [{ concurrently: true }]` (+6) and `query({ download })`
 * with ranged reads (+14) — the modules named on `SERVING_ROLE_CEILING` for each.
 * raised 1121 → 1149, measured 1149 (2026-11-02, plan 101 wave 1): the modules named on
 * `SERVING_ROLE_CEILING` for it and `cli/src/runtime-render-document.ts`, the document split out of
 * `runtime-render.ts` for the web role, less what earlier raises left as slack.
 * raised 1149 → 1179, measured 1179 (2026-11-03, plan 101 wave 2): the 29 named on
 * `SERVING_ROLE_CEILING` for it and `cli/src/stream-hole-scope.ts`, a `<Hole>`'s request scope.
 * raised 1179 → 1200, measured 1200 (2026-11-03, plan 101 wave 3): the 21 named on
 * `SERVING_ROLE_CEILING` for it; the web role adds no new module of its own.
 * raised 1200 → 1213, measured 1213 (2026-11-03, plan 101 wave 4a): `SERVING_ROLE_CEILING`'s 12,
 * and `cli/src/plain-routes.ts` — `runtime.routes` plus every declared `webhookReceiver()`'s, the
 * one list both boots mount and `x routes` prints.
 * raised 1213 → 1222, measured 1222 (2026-11-03, plan 101 wave 4b): `SERVING_ROLE_CEILING`'s 2;
 * browser error reporting, `cli/src/client-errors-{routes,script}.ts` (mounted when
 * `clientErrors.enabled`); and `assets.retain`, `cli/src/retained-assets{,-boot,-layout,-read,
 * -sweep}.ts` — the publish before `/readyz` and the reader every asset route's 404 asks. Measured
 * against a copy of HEAD with its own workspace links: no existing module newly reached.
 * raised 1222 → 1226, measured 1226 (2026-11-03, plan 101 wave 4c): `SERVING_ROLE_CEILING`'s 1,
 * and MCP's dual era — `mcp/src/protocol-era.ts` (the era per request, `server/discover`, the
 * mirrored-header check), plus `server-resources.ts` and `transport-http-answers.ts`, split out
 * of `server.ts` and `transport-http.ts` at their line ceilings. No existing module newly reached.
 * raised 1226 → 1232, measured 1232 (2026-11-05, plan 101 wave 5a): the same six as
 * `SERVING_ROLE_CEILING`'s row; the web role adds nothing of its own.
 * raised 1232 → 1236, measured 1236 (2026-11-05, plan 101 wave 5b): `SERVING_ROLE_CEILING`'s 3,
 * plus `cli/src/page-pins.ts`, which collects the pins a rendered document stamps.
 * raised 1236 → 1237, measured 1237 (2026-11-05, plan 101 wave 6a): `MIGRATE_CEILING`'s 1.
 * raised 1237 → 1296, measured 1296 (2026-11-06, plan 101 wave 7): `SERVING_ROLE_CEILING`'s 58,
 * plus `mcp/src/oauth-server.ts` (`mcpAuthorizationServer`), through the MCP barrel the web role
 * mounts.
 * raised 1296 → 1321, measured 1321 (2026-11-06, plan 101 wave 8): `SERVING_ROLE_CEILING`'s 23,
 * plus `cli/src/client-vitals-{route,script}.ts`, the page-vitals beacon and its script.
 * raised 1321 → 1390, measured 1390 (2026-11-06, plan 101 wave 9): `SERVING_ROLE_CEILING`'s 47,
 * plus `cli/src/{site-llms,zone-boot}.ts` and the MCP barrel's new modules the web role mounts —
 * `mcp/src/{job-tool,job-tool-errors,job-status-tool,recipes,recipes-tool,recipes-surface,
 * recipe-errors,recipe-links,recipe-markdown,recipe-replay,recipe-search,remote-client,
 * remote-errors,remote-listen,remote-lock,remote-oauth,remote-schema,remote-tools,remote-wire,
 * dev-graph-tool}.ts`. No existing module newly reached.
 * raised 1390 → 1392, measured 1392 (2026-11-06, plan 101 wave 9): `SERVING_ROLE_CEILING`'s 2.
 * raised 1392 → 1397, measured 1397 (2026-11-07, plan 101 wave 10): `SERVING_ROLE_CEILING`'s 2, plus
 * `cli/src/runtime-assets-site{,-cache}.ts` (a served `/assets` image's declared variants) and
 * `cli/src/site-llms-pages.ts` (`llms.txt`'s page reads). No existing module newly reached.
 * raised 1397 → 1398, measured 1398 (2026-11-07, plan 101 wave 10): `MIGRATE_CEILING`'s `core/src/hmac.ts`.
 * raised 1398 → 1434, measured 1434 (2026-11-07, #990–#999): `SERVING_ROLE_CEILING`'s 27, plus the
 * web role's MCP `mcp/src/{app-catalog,catalog-errors,confirmation-{approvers,evidence,quorum-errors},
 * runtime-schema,runtime-tool,server-catalog,tenant}.ts`.
 * raised 1434 → 1435, measured 1435 (2026-11-07, sweep 2): `db/src/drift-missing.ts`, split off drift-findings.
 * raised 1435 → 1436, measured 1436 (2026-11-07, fix/exercise-tenancy): `entity/src/read-only.ts`.
 * raised 1436 → 1441, measured 1441 (2026-11-07, sweep 3): the four above, `mcp/src/include-early.ts`.
 * raised 1441 → 1442, measured 1442 (2026-11-07, fix/exercise-fidelity): `MIGRATE_CEILING`'s 1.
 * raised 1442 → 1443, measured 1443 (2026-11-08, fix/followups): `MIGRATE_CEILING`'s 1.
 * raised 1443 → 1458, measured 1458 (2026-11-09, plan 101 v31 wave A): `SERVING_ROLE_CEILING`'s 15.
 * raised 1458 → 1476, measured 1476 (2026-11-09, plan 101 v31 wave B): `SERVING_ROLE_CEILING`'s 17
 * and `mcp/src/meta-catalog-render.ts` (the web role's MCP catalog, split). No existing module
 * newly reached.
 * raised 1476 → 1485, measured 1485 (2026-11-09, plan 101 v31 wave C, slice 20):
 * `SERVING_ROLE_CEILING`'s 9. No existing module newly reached.
 * raised 1485 → 1486, measured 1486 (2026-11-09, plan 101 v31 wave C gate fix):
 * `SERVING_ROLE_CEILING`'s 1, `core/src/instrument-stacks.ts`. No existing module newly reached.
 * raised 1486 → 1501, measured 1501 (2026-11-09, plan 101 v31 slice 21 W2): `SERVING_ROLE_CEILING`'s
 * 15 — the port bindings and the `./adapter` entries the installers come from. Nothing web-only.
 * raised 1501 → 1502, measured 1502 (2026-11-09, same slice): `cli/src/runtime-boot-ports.ts`.
 * raised 1502 → 1503, measured 1503 (2026-11-09, same slice): `core/src/sleep-clock.ts`.
 * raised 1503 → 1507, measured 1507 (2026-11-09, same wave): `SERVING_ROLE_CEILING`'s 4. Nothing web-only.
 * raised 1507 → 1508, measured 1508 (2026-11-09, wave E e-portsB): `mcp/src/confirmation-installed.ts`,
 * the `mcpConfirmationStore` port's slot `mcpConfirmations()` reads per use. Web-only, as `mcp/src` is.
 * raised 1508 → 1570, measured 1570 (2026-11-09, plan 101 v31 wave F, metafile diff against HEAD
 * de915544e): `SERVING_ROLE_CEILING`'s 61, plus `cli/src/route-islands-preload.ts` (web-only: a
 * modulepreload per rendered eager island's imports, with the shared island chunk).
 * raised 1570 → 1576, measured 1576 (2026-11-10, wave F review fixes): `SERVING_ROLE_CEILING`'s 6.
 * Nothing web-only.
 * raised 1576 → 1577, measured 1577 (2026-11-10, plan 101 v31 wave G): `SERVING_ROLE_CEILING`'s
 * net 1 (eight added, seven mail templates removed). Nothing web-only.
 * raised 1577 → 1578, measured 1578 (2026-11-10, wave G): `SERVING_ROLE_CEILING`'s 1,
 * `entity/src/memory-upsert.ts`. Nothing web-only.
 * raised 1578 → 1579, measured 1579 (2026-11-10, wave G, D5): `SERVING_ROLE_CEILING`'s 1,
 * `jobs/src/retry-jitter.ts`. Nothing web-only.
 * raised 1579 → 1580, measured 1580 (2026-11-10, wave G, g-search): `SERVING_ROLE_CEILING`'s 1,
 * `entity/src/search-mirror-batch.ts`. Nothing web-only.
 * raised 1580 → 1582, measured 1582 (2026-11-10, fix/adopter-round-2): `MIGRATE_CEILING`'s 2,
 * `auth/src/sign-in-callback-path.ts` and `auth/src/oauth-handshake-cookie.ts`. Nothing web-only.
 * raised 1582 → 1591, measured 1591 (2026-11-10, 31.3.0 gate fix): `MIGRATE_CEILING`'s 4, plus
 * five web-only — the source-addressed island build: `cli/src/island-groups.ts` (which islands
 * split together, read from `page.tsx` sources), `island-group-cache.ts` and
 * `island-cache-inputs.ts` (a group's output reused from `.x/cache/islands/` while every input
 * hashes the same; 0.42 s against 14.6–21 s on the bench app), `island-build-pool.ts` (the bounded
 * pool, stopped by its first failure) and `island-outputs.ts` (a build's outputs as the chunk table,
 * split out of `island-bundle.ts`). No existing module newly reached.
 * raised 1591 → 1593, measured 1593 (2026-11-11, plan 101 sweep 0): `SERVING_ROLE_CEILING`'s 1,
 * `realtime/src/live-repair.ts` (the registry's repair paths, split out of `live-query.ts` at its
 * size ceiling), plus `cli/src/asset-route-meta.ts` — the one place an asset route's `assets` tag
 * and rate-limit bucket are written, replacing seven inline metas that left every chunk on
 * `default` (429 from one address after 120). No existing module newly reached.
 * raised 1593 → 1594, measured 1594 (2026-11-11, plan 101 sweep 0): `SERVING_ROLE_CEILING`'s 1,
 * `query/src/parsed-input.ts` — the one capped parse path live window ids hash through.
 * raised 1594 → 1608, measured 1608 (2026-11-11, sweep 1 schema+core): `SERVING_ROLE_CEILING`'s
 * 14 (bounded memos, retry budget, log redaction, Sentry frames, the off-loop raster). Nothing
 * web-only.
 * raised 1608 → 1623, measured 1623 (2026-11-11, sweep 2 db+http): `SERVING_ROLE_CEILING`'s 15,
 * the db and http modules named on `MIGRATE_CEILING`. Nothing web-only.
 * raised 1623 → 1624, measured 1624 (2026-11-11, sweep 2 CodeQL fix): `SERVING_ROLE_CEILING`'s 1,
 * `db/src/pin-statement.ts` (linear pin statement reader, CodeQL ReDoS fix). Nothing web-only.
 * raised 1624 → 1636, measured 1636 (2026-11-11, sweep 5a): `SERVING_ROLE_CEILING`'s 12, the
 * modules named on `MIGRATE_CEILING`. Nothing web-only.
 * raised 1636 → 1658, measured 1658 (2026-11-12, sweep 5b): `SERVING_ROLE_CEILING`'s 22, the
 * modules named there. Nothing web-only.
 * raised 1658 → 1659, measured 1659 (2026-11-12, sweep 5b review fixes): `SERVING_ROLE_CEILING`'s
 * 1, `entity/src/driver-versioned-write.ts`. Nothing web-only.
 * raised 1659 → 1662, measured 1662 (2026-11-12, sweep 8 action+query): `SERVING_ROLE_CEILING`'s
 * 3, the modules named there. Nothing web-only.
 * raised 1662 → 1663, measured 1663 (2026-11-12, sweep 9a jobs idle cost):
 * `SERVING_ROLE_CEILING`'s 1, `jobs/src/counter-batch.ts`. Nothing web-only.
 * raised 1663 → 1674, measured 1674 (2026-11-12, sweep 9b jobs mechanisms):
 * `SERVING_ROLE_CEILING`'s 11, the modules named there. Nothing web-only.
 * raised 1674 → 1678, measured 1678 (2026-11-12, sweep 9b realtime): `SERVING_ROLE_CEILING`'s 4,
 * the realtime modules named there. Nothing web-only.
 * raised 1678 → 1684, measured 1684 (2026-11-12, sweep 11 render/islands/mcp/pwa):
 * `SERVING_ROLE_CEILING`'s 1 (`http/src/compress-precode.ts`) and five new web-only files —
 * cli `island-link-check.ts` (the post-build link smoke) and `island-vendor.ts` (`vendorSolid`),
 * mcp `query-page.ts` (the bounded list page) and `stdio-lines.ts` (the byte-counted line
 * splitter), pwa `precached-asset-source.ts` (assets served from the precache). Every one a new
 * file; no existing module newly reached.
 * raised 1684 → 1687, measured 1687 (2026-11-12, sweep 13b, the test's own walk):
 * `SERVING_ROLE_CEILING`'s 3 (`serve-boot-warnings.ts`, `serve-boot-phases.ts`, `messages-ops.ts`).
 * Nothing web-only moved.
 * raised 1687 → 1688, measured 1688 (2026-11-13, sweep 15): `SERVING_ROLE_CEILING`'s 1
 * (`core/src/map-bounded.ts`). why: the admin search's four-wide read. Nothing web-only: the
 * sweep's ui and admin changes import only modules the web role already evaluated.
 * raised 1688 → 1690, measured 1690 (2026-11-13, revoked-session security fix):
 * `SERVING_ROLE_CEILING`'s 2 (`core/src/session-refusal.ts`, `http/src/authenticated-actor.ts`).
 * why: the one session-refusal rule and the http stage that reads it. Nothing web-only.
 * raised 1690 → 1693, measured 1693 (2026-11-13, sweep 19b dev MCP tools): three new web-only
 * files `mcp/src/dev-server.ts` — already in this graph — now imports: `dev-agent-tools.ts`
 * (`docs.search`, `db.explain`, `requests.statements`, `verify.narrow`), `dev-schema-describe.ts`
 * (`schema.describe {entity}`) and `explain-sql.ts` (the EXPLAIN screen). No existing module newly
 * reached; nothing serving-only.
 * raised 1693 → 1696, measured 1696 (2026-11-14, plan 101b sweep 0, the test's own walk): the two
 * new jobs files on `MIGRATE_CEILING` and `cli/src/retained-assets-warned.ts` (the undeclared-retain
 * warning once per build, not per boot), reached through `retained-assets-boot.ts`. No existing
 * module newly reached.
 * raised 1696 → 1705, measured 1705 (2026-11-14, plan 101b sweep 1, metafile walk against
 * origin/main): the same new modules as `SERVING_ROLE_CEILING`; `jobs/src/failure-streak.ts` left.
 * raised 1705 → 1706, measured 1706 (2026-11-14, same sweep): `jobs/src/tick-streak.ts`, the one
 * `jobs.<loop>.tick-failed` / `-recovered` streak the scheduler, worker and relay share, split out
 * so `scheduler.ts` and `worker.ts` stay under the file ceiling.
 * raised 1706 → 1718, measured 1718 (2026-11-15, plan 101b sweep 2, metafile walk against origin/main):
 * the ten on `MIGRATE_CEILING`, plus `realtime/src/replicator-heartbeat.ts` (the replicator's loop
 * heartbeat) and `auth/src/member-invite.ts` (`defineMemberInvite` on the auth barrel).
 * raised 1718 → 1720, measured 1720 (2026-11-15, same sweep, review fixes): `jobs/src/limiter-frame.ts`
 * (on `MIGRATE_CEILING`) and `auth/src/member-invite-marks.ts` (the `joined`/`revoked` marks that
 * make a racing revoke win).
 * raised 1720 → 1726, measured 1726 (2026-11-15, plan 101b sweep 4, metafile walk against origin/main):
 * the two on `MIGRATE_CEILING` (`http/src/config-tls.ts`, `http/src/local-caller.ts`), plus
 * `cli/src/serve-env-tls.ts` (`TLS_CERT`/`TLS_KEY`, read before any service starts),
 * `render/src/route-path.ts` (file path → URL, split out of `registry.ts` at its 500-line ceiling)
 * and `cli/src/messages-{floor,status}.ts` (the strict floor's and `x status`'s catalog keys,
 * spread into `messages.ts`).
 * raised 1726 → 1727, measured 1727 (2026-11-15, plan 101b sweep 5): the one module the serving
 * role gained, `storage/src/storage-instrument-multipart.ts` (`SERVING_ROLE_CEILING`).
 * raised 1727 → 1732, measured 1732 (2026-11-15, plan 101b sweep 6): the five on
 * `SERVING_ROLE_CEILING`.
 * raised 1732 → 1733, measured 1733 (2026-11-16, plan 101b sweep 8b-2): the one on
 * `SERVING_ROLE_CEILING`, `core/src/trailing-slashes.ts`.
 * raised 1733 → 1734, measured 1734 (2026-11-16, plan 101b sweep 9): `cli/src/island-plugin-path.ts`,
 * the one spelling an island plugin hands `Bun.build` a file in — Bun 1.4.4 refuses a path holding
 * `..`, which a `file:` install's store directory names do.
 * raised 1734 → 1735, measured 1735 (2026-11-16, plan 101b audit round 1, security): the one on
 * `SERVING_ROLE_CEILING`, `realtime/src/change-tenant.ts`.
 * raised 1735 → 1739, measured 1739 (2026-11-16, plan 101b audit round 2): the four on
 * `SERVING_ROLE_CEILING`. Nothing web-only.
 * raised 1739 → 1740, measured 1740 (2026-11-17, plan 101b audit round 3, security):
 * `realtime/src/channel-tenant.ts`, a channel's tenant param checked before its policy (T1, P0).
 * raised 1740 → 1741, measured 1741 (2026-11-17, plan 101b audit round 4):
 * `cli/src/retained-assets-sweep-fence.ts`, the `assets.retain` sweep's delete fence that puts back
 * a file a concurrent publish on another pod reused.
 * raised 1741 → 1745, measured 1745 (2026-11-17, plan 101b audit rounds 5–6): the four on
 * `SERVING_ROLE_CEILING`. Nothing web-only.
 * raised 1745 → 1747, measured 1747 (2026-11-18, a queued write's binding): `core/src/client-scope-id.ts`
 * and `action/src/replay-scope.ts`, the scope id and the check that compares it.
 * raised 1747 → 1748, measured 1748 (2026-11-19, multi-agent DX): the one on
 * `SERVING_ROLE_CEILING`, `cli/src/port-pair-free.ts`.
 * raised 1748 → 1756, measured 1756 (2026-11-19, r9 sweep): the eight on `SERVING_ROLE_CEILING`.
 * Nothing web-only.
 * raised 1756 → 1758, measured 1758 (2026-11-19, r9 sweep 2): the two on `SERVING_ROLE_CEILING`.
 * Nothing web-only.
 * raised 1758 → 1762, measured 1762 (2026-11-19, r9 verification fixes): the four on
 * `SERVING_ROLE_CEILING`. Nothing web-only.
 * raised 1762 → 1764, measured 1764 (2026-11-19, r9 final integration, metafile walk against
 * origin/main's 1748): the two on `SERVING_ROLE_CEILING`, `entity/src/memory-tx-entry.ts` and
 * `cache/src/tier-bounds.ts`. Since origin/main: exactly the 16 that `SERVING_ROLE_CEILING` names.
 * Nothing web-only.
 * raised 1764 → 1768, measured 1768 (2026-11-19, multi-process containers): the four on
 * `SERVING_ROLE_CEILING`. Nothing web-only.
 * raised 1768 → 1769, measured 1769 (2026-11-19, integration): `cli/src/messages-processes.ts`, the
 * one on `SERVING_ROLE_CEILING`. Nothing web-only.
 * raised 1769 → 1770, measured 1770 (2026-11-23, tenant discovery): `mcp/src/tenant-discover.ts`,
 * which calls of a `tenant` MCP server may name no tenant — split from `tenant.ts`, web-only.
 * raised 1770 → 1771, measured 1771 (2026-11-23, the stricter door): `mcp/src/meta-split-options.ts`,
 * an app's own fields and `stricter` hook on the `'meta-split'` dispatchers — web-only.
 * raised 1771 → 1772, measured 1772 (2026-11-23, URL-mode elicitation): `mcp/src/url-elicitation.ts`
 * (`withUrlElicitation` and the `input_required` answer), web-only: the MCP endpoint is the web role's.
 * raised 1772 → 1773, measured 1773 (2026-11-23, per-call tenant on bearer mounts): the one on
 * `SERVING_ROLE_CEILING`, `http/src/bearer-mount-tenant.ts`. Nothing web-only.
 * raised 1773 → 1774, measured 1774 (2026-11-23, sign-in by mailed link): `auth/src/link-login.ts`, the
 * one on `SERVING_ROLE_CEILING`. Nothing web-only.
 * raised 1774 → 1775, measured 1775 (2026-11-24, passkey label): the one on `SERVING_ROLE_CEILING`, `auth/src/passkey-label.ts`).
 * raised 1775 → 1776, measured 1776 (2026-11-24, allOf and anyOf): the one on `MIGRATE_CEILING`, `entity/src/expr-connectives.ts`).
 * raised 1776 → 1777, measured 1777 (2026-11-24, a CHECK refusing an update): the one on `MIGRATE_CEILING`, `entity/src/check-refusal.ts`).
 * raised 1777 → 1778, measured 1778 (2026-11-24, form bodies coerced): the one on `MIGRATE_CEILING`, `http/src/form-fields.ts`).
 * lowered 1778 → 1777, measured 1777 (2026-11-24, mailed-link sign-in held back): the one off
 * `SERVING_ROLE_CEILING`, `auth/src/link-login.ts`.
 * raised 1777 → 1778, measured 1778 (2026-11-24, keyed meter draws): the one on `SERVING_ROLE_CEILING`, `action/src/meter-fifo.ts`.
 * raised 1778 → 1779, measured 1779 (2026-11-24, mailed-link sign-in exported): the one on `SERVING_ROLE_CEILING`, `auth/src/link-login.ts`.
 * raised 1779 → 1780, measured 1780 (2026-11-24, outbound refusal headers): the one on
 * `SERVING_ROLE_CEILING`, `core/src/outbound-refusal-headers.ts`.
 * raised 1780 → 1783, measured 1783 (2026-11-26, framework strings in ro, es and pt-BR): the three
 * on `SERVING_ROLE_CEILING`, `i18n/src/catalogs/{ro,es,pt-BR}.json`.
 * raised 1783 → 1797, measured 1797 (2026-11-27, plan 101 bugs and gaps): the fourteen on
 * `SERVING_ROLE_CEILING`; the web role adds none of its own.
 * raised 1797 → 1799, measured 1799 (2026-11-28, x design research): the one on `SERVING_ROLE_CEILING`,
 * `cli/src/messages-design.ts`, and `mcp/src/dev-agent-tools-research.ts`, the `ui.research` tool's
 * declaration the app's MCP endpoint loads beside the other agent tools.
 * raised 1799 → 1800, measured 1800 (2026-11-30, rooted islands): `cli/src/island-file.ts`, the one
 * rule the web role's island resolver and realtime hold read an island `src` by.
 * raised 1800 → 1801, measured 1801 (2026-11-30, #1461): the one on `SERVING_ROLE_CEILING`,
 * `auth/src/users-by-ids.ts`; the web role adds none of its own.
 * raised 1801 → 1808, measured 1808 (2026-11-30, row security framing, #1473): the seven db modules
 * named on `MIGRATE_CEILING`, reached through the same barrel.
 * raised 1808 → 1809, measured 1809 (2026-12-01, #1586): `mcp/src/recipe-target.ts`, the one rule a
 * recipe step is checked and shown by on the surface served, doors included.
 * raised 1809 → 1813, measured 1813 (2026-12-02, a native form post answered a text file): the
 * four modules named on `MIGRATE_CEILING`; the web role adds none of its own.
 * raised 1813 → 1815, measured 1815 (2026-12-02, #1620): the one on `SERVING_ROLE_CEILING`,
 * `auth/src/session-events.ts`, and `pwa/src/push-session.ts`, the listener `installWebPush`
 * registers so a push device ends with the sign-in that subscribed it.
 * raised 1815 → 1817, measured 1817 (2026-12-07, main merged into next): next's two, `schema/src/error-docs.ts` (the one `errorDocsUrl` builder) and
 * `jobs/src/settle-result.ts` (a completion's result kept with its `onSettled` debt).
 * raised 1817 → 1834, measured 1834 (2026-12-18, plan 101 sweep 1): the seventeen on
 * `SERVING_ROLE_CEILING`, reached through the same barrels.
 * raised 1834 → 1836, measured 1836 (2026-12-18): the two on `SERVING_ROLE_CEILING`.
 * raised 1836 → 1837, measured 1837 (2026-12-18): the one on `SERVING_ROLE_CEILING`.
 * raised 1837 → 1838, measured 1838 (2026-12-19, #1782 review): `jobs/src/limiter-bounds.ts` — see
 * `MIGRATE_CEILING`'s raise of the same day.
 * lowered 1838 → 1837, measured 1837 (2026-12-19, the Bun 1.5.0 floor):
 * `cli/src/island-plugin-path.ts` is gone — 1.5.0's `Bun.build` takes a plugin path holding `..`.
 * raised 1837 → 1838, measured 1838 (2026-12-20, plan 101 sweep 3), then 1838 → 1839 on main: the one on
 * `SERVING_ROLE_CEILING` (`cli/src/messages-retire.ts`).
 * raised 1839 → 1840, measured 1840 (2026-12-23): the one on `SERVING_ROLE_CEILING`.
 * raised 1839 → 1844, measured 1844 (2026-12-23, production sweep, this change alone): the four on
 * `SERVING_ROLE_CEILING`, and `mcp/src/failure-report.ts`, the cause an MCP failure leaves in the log
 * and the error monitor where the caller is told a fixed sentence.
 * raised 1845 → 1879, measured 1879 (2026-12-23, the bug-hunt round, metafile diff against main):
 * the thirty-six on `SERVING_ROLE_CEILING`, against a figure that stood two above its measurement.
 * raised 1879 → 1880, measured 1880 (2026-12-24): `entity/src/driver-reference-targets.ts`, on the entity
 * barrel: which stored row a custom store's same-tenant reference is judged by.
 * raised 1880 → 1893, measured 1893 (2026-12-24, the issue sweep): the thirteen on `SERVING_ROLE_CEILING`.
 * raised 1893 → 1929, measured 1929 (2026-12-24, sweep round 3): the thirty-four on
 * `SERVING_ROLE_CEILING`, `mcp/src/retry-call.ts` (the call a refusal prints is the one that runs) and
 * `pwa/src/precache-fill-source.ts` (a precache filled again after a deploy that was still rolling out).
 * raised 1929 → 1930, measured 1930 (2026-12-25, #1891): the one on `MIGRATE_CEILING`.
 * raised 1930 → 1931, measured 1931 (2026-12-25, #1919): the one on `MIGRATE_CEILING`.
 * raised 1931 → 1933, measured 1933 (2026-12-25, #1938): the two on `MIGRATE_CEILING`.
 * raised 1933 → 1934, measured 1934 (2026-12-25, #1937): the one on `MIGRATE_CEILING`.
 * raised 1934 → 1973, measured 1973 (2026-12-26, sweep round 4): the thirty-nine on `SERVING_ROLE_CEILING`.
 * Raised 1973 to 1974 (2026-12-26, #2043 combined merge): `realtime/src/channel-position.ts`, the same
 * shared invalidation position module named on `SERVING_ROLE_CEILING`. No web-only module added.
 * Keeps #2054's reserved modules for the open parts of #2004, plus this separate module.
 * raised 1974 → 1976, measured 1976 (2026-12-27, #2044): the two on `SERVING_ROLE_CEILING`.
 * Raised 1976 to 1978, measured 1978 (#2160): `mcp/src/argument-depth.ts` bounds nesting
 * for `validateArgs`, and `mcp/src/result-json.ts` separates preview serialization failures
 * from execution failures. Both are web-only.
 * Raised 1978 to 1979, measured 1979 (#2196): the action preflight module on `MIGRATE_CEILING`.
 * raised 1979 → 2019, measured 2019 (2026-12-31, the 33.5.0 sweep): the thirty-six on
 * `SERVING_ROLE_CEILING`, a remote MCP server of either revision (`mcp/src/remote-era.ts`,
 * `mcp/src/remote-headers.ts`, `mcp/src/remote-list.ts`) and `pwa/src/own-icons.ts`, the icons an app drew.
 * raised 2019 → 2020, measured 2020 (2027-01-01, 33.5.1): `cli/src/babel-alone.ts`, the three switches
 * that `solid-loader.ts` hands Babel, in one place for the four calls of this package. Web-only.
 * raised 2020 → 2025, measured 2025 (2027-01-01, the 33.6.0 follow-ups): the five on `SERVING_ROLE_CEILING`.
 * raised 2025 → 2027, measured 2027 (2027-01-02): `mcp/src/transport-http-door.ts`, who is let in to `/mcp`
 * before it costs anything, and `mcp/src/transport-http-meters.ts`, what a caller may send. Web-only.
 * raised 2027 → 2029, measured 2029 (2027-01-02): the two on `MIGRATE_CEILING`.
 */
export const WEB_ROLE_CEILING = 2029;
