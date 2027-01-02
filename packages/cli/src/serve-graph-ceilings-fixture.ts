// The serve graph's module count for `ROLE=migrate`, each raise stated with its number and reason.
// `serve-graph.test.ts` holds a build to it; the serving roles' ledger is
// `serve-graph-serving-ceiling-fixture.ts` and the web role's `serve-graph-web-ceiling-fixture.ts`,
// each split off at the file ceiling.

/**
 * measured: 558 modules (`Bun.build` metafile, static edges from `serve-entry.ts`, 2026-10-01) —
 * 869 until the services and the role boot went behind `serveApp`'s `await import()`.
 * why: every ceiling here is the measurement plus 10%, so a real feature on the boot path fits and
 * a whole subsystem arriving does not. Raise one with the new measured number in the same diff.
 * raised 615 → 620, measured 620 (2026-10-06, plan 101 sweep 10b): the modules named on
 * `SERVING_ROLE_CEILING` for sweep 10b that `ROLE=migrate` reaches through the db and entity
 * barrels — the append-only trigger it must create and the drift check that refuses a missing one.
 * raised 620 → 622, measured 622 (2026-10-06, plan 101 sweep 10c): `mcp/src/confirmation-schema.ts`
 * (the leaf `@ultimat3/mcp/schema` the boot applies `x_mcp_confirmations` from) and
 * `http/src/request-facts.ts` (the one request-facts builder mcp and the bearer mount share).
 * raised 622 → 623, measured 623 (2026-10-06, plan 101 sweep 10d): `core/src/config-mail.ts` — the
 * `mail.retainMime` app-config key, validated where every config section is.
 * raised 623 → 624, measured 624 (2026-10-06, plan 101 sweep 11): `schema/src/unstorable-text.ts`
 * — the one NUL/lone-surrogate predicate `t.json()` and now every string builtin share (a lone
 * surrogate was a jsonb 500 and a silent U+FFFD on text), split out of `validators.ts` at 486 lines.
 * raised 624 → 625, measured 625 (2026-10-07, plan 101 sweep 12c): `core/src/config-jobs.ts` — the
 * per-queue `jobs.concurrency` table (#676), validated where every config section is.
 * raised 625 → 628, measured 628 (2026-10-07, sweep 13a): `schema/src/array-schema.ts` (array
 * item-count bounds, split out of `validators.ts` at 484 lines), `db/src/db-executor.ts` (the one
 * `PgExecutor` builder, #688) and `cache/src/value-codec.ts` (one value shape on every cache tier).
 * raised 628 → 629, measured 629 (2026-10-07, sweep 13b): `jobs/src/errors-tenant.ts` — the terminal
 * `X_JOB_TENANT_MISMATCH` a webhook delivery or a queued agent refuses a wrong org with.
 * raised 629 → 630, measured 630 (2026-10-07, sweep 14): `entity/src/transition-pins.ts` — the
 * columns a transition's policy read, pinned into its compare-and-set (#702).
 * raised 630 → 631, measured 631 (2026-10-07, 26.0.0 app feedback): `core/src/log-tee.ts` — `addLogSink`,
 * the supported log tee, reached through `logger.ts` by every module that logs (retired in 31.0.0:
 * the tee is `subscribe('log.record', …)` on core's instrumentation bus).
 * raised 631 → 632, measured 632 (2026-10-08, Web Push): `pwa/src/push-schema.ts` — the leaf
 * `@ultimat3/pwa/schema` the boot applies `x_push_subscriptions` from, as the mcp leaf above.
 * raised 632 → 634, measured 634 (2026-10-09, #738): `core/src/app-dir.ts` (the one walk to the app
 * root, so every `.x/` path resolves from it, never the cwd) and `core/src/cache-eviction.ts` (the
 * eviction the PGlite snapshot cache runs when it writes a new version), both through the core barrel.
 * raised 634 → 636, measured 636 (2026-10-09, #710): `core/src/wire-dates.ts` — the query route
 * names its answer's instants in `x-ultimate-dates` — and `core/src/default-locale.ts`, the default
 * locale split out of `context.ts` so an island's translator reads it without the async context;
 * both reached through the core barrel.
 * raised 636 → 637, measured 637 (2026-10-09, #710 row 9): `auth/src/login-identity.ts` — which
 * account a login names, an email or a handle `defineAuth({ handles })` resolves, through the auth barrel.
 * raised 637 → 639, measured 639 (2026-10-10, #752): `entity/src/pg-array-literal.ts` and
 * `entity/src/pg-array-decode.ts` — an `arrayOf()` cell read by its declaration, because `Bun.SQL`
 * hands `uuid[]` back as its text literal and every read of such a row was refused. The grammar
 * moved out of `realtime/src/pg-array.ts`, which stays for its oid table, so nothing left the graph.
 * raised 639 → 641, measured 641 (2026-10-10, an outage is one fact in the log): `core/src/outage-log.ts`
 * — failures 1, 2, 4, 8, … and one closing line, through the core barrel — and
 * `cache/src/partial-log.ts`, which thins `cache.invalidate.partial` per failing tier with it.
 * raised 641 → 642, measured 642 (2026-10-11, an isr page is one entry however its URL is spelled):
 * `http/src/route-path.ts` — a pathname's segments, their decoding and its one spelling, moved out
 * of `router.ts` so the matcher and the `isr` key share them; reached through the http barrel.
 * raised 642 → 643, measured 643 (2026-10-11, sitemap sections): `core/src/config-sitemap.ts` — the
 * shape of `seo.sitemap.sections` / `pageSize` and the one validator `defineConfig` and
 * `@ultimat3/seo` refuse them with; split from `config-site.ts`, reached through the core barrel.
 * raised 643 → 644, measured 644 (2026-10-14, #773): `core/src/error-stack.ts` — the one reader of a
 * thrown value's stack, recomposing the `name: message` header Bun 1.4 loses when a collection runs
 * before the first `.stack` read; through the core barrel, for `jobs/src/execute.ts`'s failure row.
 * raised 644 → 645, measured 645 (2026-10-17, a DB blip degrades the limiter):
 * `http/src/rate-limit-degrade.ts` — which failures mean "the database is unreachable" and the
 * per-process fallback the shared rate-limit store decides from meanwhile; reached through
 * `rate-limit-postgres.ts` on the http barrel.
 * raised 645 → 648, measured 648 (2026-10-17, #790): `jobs/src/jobs-retention.ts`,
 * `outbox-retention.ts` and the batch loop they share, `purge-batches.ts` — the `x.purge` targets
 * that delete finished `x_jobs` rows and published `x_outbox` rows, reached through the jobs barrel.
 * raised 648 → 649, measured 649 (2026-10-20, an unknown predicate operator is refused):
 * `entity/src/operator.ts` — the one runtime list `Operator` is derived from and its refusal, read
 * by both drivers' predicate switches and `andWhere`; reached through the entity barrel.
 * raised 649 → 651, measured 651 (2026-10-22, Bun idle timeout + `seo.robots.groups`):
 * `http/src/idle-timeout.ts` — the socket `idleTimeout` derived from `requestTimeoutMs`, reached
 * through `server.ts` on the http barrel — and `core/src/config-robots.ts`, the `seo.robots`
 * refusals `defineConfig` raises, reached through `config-site.ts` on the core barrel.
 * raised 651 → 652, measured 652 (2026-10-26, a filtered update judged as ONE batch):
 * `entity/src/memory-update.ts` — the merge of a patch into a row and the judgement of a
 * filtered update's whole result before any of it lands, split out of `memory-repo.ts` so that
 * file stays under the 500-line ceiling; reached through the entity barrel.
 * raised 652 → 654, measured 654 (2026-10-28, `jobWorker({ maxInFlight })`):
 * `jobs/src/worker-process-cap.ts` (the per-process count, read before each claim) and
 * `worker-claim-sweep.ts` (which queue a pass asks, rotated) — `worker.ts` is at the 500-line
 * ceiling; reached through the jobs barrel.
 * raised 654 → 660, measured 660 (2026-10-31, `indexes: [{ concurrently: true }]`): the migrator
 * applies a `-- transaction: false` step outside a transaction — `db/src/migration-step.ts` (one
 * script, tx or not, plus the INVALID-index recovery, split out of `migrate.ts`),
 * `concurrent-index.ts` (the marker and the statements that need it), `marker-line.ts` (the one
 * marker scan, shared with `destructive.ts`), and on the generator's side of the db barrel
 * `concurrent-plan.ts` and `generate-steps.ts`; `entity/src/index-identity.ts` (the index dedupe,
 * split out of `entity.ts` at the 500-line ceiling).
 * raised 660 → 666 (2026-10-31, `query({ download })`): `query/src/download{,-token,-http,-errors}.ts`
 * and `search-string.ts` through the query barrel, `http/src/byte-range.ts` through the http one.
 * raised 666 → 692, measured 692 (2026-11-02, plan 101 wave 1, 26 modules that are real function):
 * stored-object responses `http/src/{object-response,stored-object-headers}.ts`; the TOTP replay
 * ledger `auth/src/mfa-replay-postgres.ts`; durable job steps
 * `jobs/src/{errors-steps,steps-output,steps-store}.ts`; `entity/src/{touch,table-locks,
 * lock-unsupported,bulk-write-send,pg-lock,lock-key,entity-patch}.ts` and the memory repo's
 * parity splits `memory-{batch,lock,same-tenant,seek,transactor}.ts`; `cache/src/tier-leading.ts`;
 * expand-contract and migration safety `db/src/{retired,rolling,rolling-errors,same-tenant,
 * transaction-guard,migrate-lock-retry}.ts`; `core/src/json-storable.ts`.
 * raised 692 → 706, measured 706 (2026-11-03, plan 101 wave 2): the pooled-Postgres profile
 * `db/src/{pooler,pooler-fix,pool-gate,pool-listeners,pool-pins,pool-retire,pool-sweep,
 * pool-timer}.ts` (a transaction pooler's bounds, and a pinned or wedged connection retired);
 * the claim by queue demand `jobs/src/{worker-queue-demand,driver-pg-claim-sql,
 * driver-pg-demand-sql}.ts`; `http/src/{compress,compress-read}.ts` (a compressed answer, and a
 * compressed body read bounded); `entity/src/memory-observed.ts`.
 * raised 706 → 726, measured 726 (2026-11-03, plan 101 wave 3): one outbound HTTP call and its
 * breaker, `core/src/{outbound,outbound-attempt,outbound-dial,outbound-errors,outbound-hops,
 * outbound-read,outbound-types,outbound-subpath,deadline-signal,breaker}.ts`, reached through the
 * jobs, cache and auth barrels' vendor calls; the OTLP retry `core/src/otlp-post.ts` and
 * `error-fingerprint.ts`; `core/src/error-status-declared.ts` (`defineError`'s status rows);
 * `.sensitive()` and the schema rules `schema/src/{sensitive,schema-rules,record-schema}.ts`;
 * `entity/src/view-issue.ts` — 17 new files, and 3 existing modules they newly reach.
 * raised 726 → 738, measured 738 (2026-11-03, plan 101 wave 4a): 12 new files, all on the jobs
 * barrel `framework-schema.ts` and `runtime-queue.ts` already evaluate whole — `enqueueMany`
 * (`jobs/src/{job-enqueue-many,enqueue-record,driver-pg-enqueue-many}.ts`), the code registry
 * split out of `errors.ts` at its ceiling (`error-codes.ts`), `importRows()`
 * (`import,import-pass,import-format,import-source,import-errors`) and `webhookReceiver()`
 * (`webhook-receiver,webhook-receiver-route,webhook-receiver-errors`). No existing module newly
 * reached: `@ultimat3/http`, the one new package edge, was already in this graph whole.
 * raised 738 → 740, measured 740 (2026-11-03, plan 101 wave 4b): `core/src/config-assets.ts`
 * (`assets.retain`) and `core/src/config-client-errors.ts` (`clientErrors`) — two `app.config.ts`
 * sections, validated where every config section is, through the core barrel. Nothing else moved.
 * raised 740 → 741, measured 741 (2026-11-03, wave 4c): `entity/src/test-driver.ts`; `dbDiagnostics()`'s
 * five modules moved to `@ultimat3/db/diagnostics`, held out by `NEVER_AT_BOOT`.
 * raised 741 → 745, measured 745 (2026-11-05, wave 5a): `{core,action}/src/declared-errors.ts`,
 * `core/src/route-path-{template,merge}.ts`. → 747 (wave 5b): `auth/src/jwt-bearer-resolver.ts`,
 * `core/src/client-paths-pins.ts`. → 748 (wave 6a): `entity/src/memory-journal.ts`. No existing
 * module newly reached by any of the three.
 * raised 748 → 804, measured 804 (2026-11-06, plan 101 wave 7): 54 new files and 2 existing modules
 * newly reached — one is `http/src/set-cookie.ts`, the one `setCookie` the replica position cookie
 * now writes through. `authorizationServer()` (21, `auth/src/{authorization-server*,grant-*,
 * token-endpoints,oauth-bearer-resolver,verification-purposes}.ts`) through the auth barrel that
 * `framework-schema.ts` reads for `AUTH_TABLES` and the five `x_oauth_*` tables; row security and
 * fresher reads in db (17: `row-security*`, `row-secure-client`, `transaction-settings`,
 * `local-settings`, `read-transaction`, `statement-bound`, `replica-position`,
 * `drift-row-security`, `generate-row-security`, `generate-snapshot`, `introspect-rows`,
 * `partitioned-tables`), entity's `describe-tenancy` and `row-security-settings`; jobs' consumer,
 * saga and event-wake modules (14: `consumer*`, `errors-saga`, `steps-{unwind,wait}`,
 * `execute-{ctx,unwind}`, `driver-pg-event-wake-sql`, `step-resolve`, `backfill-{source,reader}`)
 * through the jobs barrel; `cli/src/runtime-replica-position.ts`.
 * raised 804 → 822, measured 822 (2026-11-06, wave 8): 18 new files (time series and views,
 * `db/src/keyset.ts`, the Redis client and deadlines, `error-reporter-chain`, `error-groups-schema`).
 * raised 822 → 852, measured 852 (2026-11-06, wave 9): 30 new files (failure capture, `config-time`,
 * entity lifecycle, subject data, `failure-row`, action streaming), each through its barrel.
 * raised 852 → 853, measured 853 (2026-11-07, plan 101 wave 10): `core/src/hmac.ts`, the one keyed
 * hash every HMAC site now calls (a Bun keyed-hasher bug). No existing module newly reached.
 * raised 853 → 878, measured 878 (2026-11-07, #990–#999), 25 new files through their barrels:
 * `auth/src/{passkey-*,webauthn-data,cbor,cose-key,base64url}.ts` (14), `action/src/{meter*,
 * errors-meter}.ts` (7), `http/src/{problem-meta-framework,server-websocket,websocket-mounts}.ts`,
 * `notify/src/push-device-pg.ts`. No existing module newly reached.
 * raised 878 → 879, measured 879 (2026-11-07, sweep 2): `db/src/drift-missing.ts`, split off drift-findings.
 * raised 879 → 880, measured 880 (2026-11-07, fix/exercise-tenancy): `entity/src/read-only.ts`,
 * `entity({ readOnly })`'s refusal, which every repository returns through. No module newly reached.
 * raised 880 → 883, measured 883 (2026-11-07, sweep 3): the mount's after-scan `exposedPrimitives()`
 * keeps the barrels' `core/src/{mcp-exposure,tool-description}.ts`, `action/src/tool-gate.ts`.
 * raised 883 → 884, measured 884 (2026-11-07, fix/exercise-fidelity): `jobs/src/step-scope.ts`,
 * `currentStep()` — the step body in flight, which the crash proof names. No module newly reached.
 * raised 884 → 885, measured 885 (2026-11-08, fix/followups): `entity/src/json-null.ts`, the one
 * rule the parsers, the pg binder/decoder and the memory matcher read for a JSON `null`. No module newly reached.
 * raised 885 → 894, measured 894 (2026-11-09, plan 101 v31 wave A): nine NEW modules, each a split
 * or a new rule reached through its package's barrel — `core/src/{gate-shapes,
 * error-reporter-sentry-hooks}.ts`, `schema/src/issue-cap.ts`, `db/src/statement-cancel.ts`,
 * `cache/src/redis-buckets.ts`, `http/src/{body-ceiling,rate-limit-config}.ts`,
 * `policy/src/{denial-parts,guard-primitive}.ts`. No existing module newly reached.
 * raised 894 → 902, measured 902 (2026-11-09, plan 101 v31 wave B): seven NEW modules —
 * `entity/src/{declared-index,tenant-index}.ts` (the derived `(tenant, pk)` index), the entity
 * driver kit's `entity/src/{driver-errors,driver-registry,driver-rows,row-key}.ts`, and
 * `jobs/src/events-cursor.ts` (an event never missed between INSERT and COMMIT) — and one existing
 * module newly reached: `core/src/page.ts`, which `action/src/errors*.ts` now import instead of
 * core's barrel (slice 11, K6) so the browser client carries no titles table.
 * raised 902 → 908, measured 908 (2026-11-09, plan 101 v31 wave C, slice 20): the instrumentation
 * bus — eight NEW modules, `core/src/{instrument,instrument-semconv,logger-record,metrics-semconv,
 * otlp-batch,otlp-log-exporter,outbound-instrument}.ts` and `jobs/src/job-instrument.ts` — less two
 * deleted, `core/src/log-tee.ts` (the tee is `log.record`) and `db/src/observe.ts` (the slot). No
 * existing module newly reached.
 * raised 908 → 909, measured 909 (2026-11-09, plan 101 v31 wave C gate fix): one NEW module,
 * `core/src/instrument-stacks.ts` — the ref-counted opt-in that makes `db.statement` carry the
 * stack it was sent from (the `statements` fixture names a loop's line by it), split out of
 * `instrument.ts`. No existing module newly reached.
 * raised 909 → 913, measured 913 (2026-11-09, plan 101 v31 slice 21 W2): `cli/src/runtime-ports.ts`
 * (the one install loop over `ADAPTER_PORTS`), `cli/src/runtime-port-bindings-queue.ts` (the queue
 * phase's rows, split so migrate never loads the AI/auth/mail/notify/scraping adapters), and the
 * `jobs/src/adapter.ts` / `action/src/adapter.ts` entries the queue installers now come from.
 * raised 913 → 915, measured 915 (2026-11-09, same slice): `cli/src/runtime-boot-ports.ts` and
 * `core/src/adapter.ts` — `ROLE=migrate` installs `runtime.ts`'s clock and secret source too.
 * raised 915 → 916, measured 916 (2026-11-09, same slice): `core/src/sleep-clock.ts`, the waiting
 * `systemClock` core split out of `clock.ts` so a browser bundle never carries `sleep`.
 * raised 916 → 919, measured 919 (2026-11-09, same wave): `cli/src/runtime-keys.ts` (an unknown
 * `runtime.ts` key refused at load), core's `adapter-slot.ts` (the shared release-restoring slot)
 * and auth's `port-clock.ts` (auth reads the ambient clock port).
 * raised 919 → 959, measured 959 (2026-11-09, plan 101 v31 wave F, metafile diff against HEAD
 * de915544e): 40 modules, every one a barrel export of a package migrate already loads, none from
 * the cli. auth 17 — SAML SSO and the `IdentityProvider` port (`identity-provider{,-cookie,-oidc,
 * -route-core,-routes,-status}.ts`, `saml-{assertion,c14n,certificate,dom,dsig,errors,metadata,
 * provider,request,response,xml}.ts`); jobs 10 — `accountExport`/`accountErase`, `withLock`,
 * `reindex`, `ledger()`, partition retention (`gdpr-{audit,coverage,errors}.ts`, `ledger{,-book,
 * -errors}.ts`, `lock{,-errors}.ts`, `reindex.ts`, `partitions.ts`); entity 8 — `partitionBy`,
 * `personalData()`, the `SearchIndex` port (`partition.ts`, `personal-data{,-kind}.ts`,
 * `search-index{,-installed,-memory,-postgres}.ts`, `search-repo.ts`); db 2 — partition DDL
 * (`entity-shape.ts`, `generate-partition.ts`); notify 2 — the `SmsTransport` port
 * (`sms-{errors,transport}.ts`); cache 1 — `redis-pubsub.ts`, cross-replica invalidation.
 * raised 959 → 964, measured 964 (2026-11-10, wave F review fixes, metafile diff against HEAD
 * de915544e): five NEW modules — `auth/src/saml-email-trust.ts` (which IdP an asserted email is
 * trusted from), `entity/src/search-index-{sync,version}.ts` (the index kept in step with its
 * rows, by version), `db/src/branch-errors.ts` and `db/src/generate-partition-run.ts` (split at
 * the file ceiling). No existing module newly reached: `jobs/src/reindex.ts` reads
 * `searchVersionColumn` from the entity barrel, never `@ultimat3/entity/adapter`, whose
 * `entityDriver` kit (8 modules) stays the serving roles'.
 * raised 964 → 976, measured 976 (2026-11-10, plan 101 v31 wave G, metafile diff against HEAD
 * c00cb32b0): four NEW modules — `entity/src/search-mirrored-repo.ts` (a repo's writes mirrored
 * into the search index), `search-written-rows.ts` (the rows a write touched, deletes included),
 * `write-commit.ts` (the after-commit hook they ride), `jobs/src/reindex-sweep.ts` (the sweep that
 * drops index ids no longer in the table). And 8 existing modules newly reached: the
 * `entityDriver` kit (`entity/src/{adapter,define-driver,driver-delete,driver-kit-types,
 * driver-repo-reads,driver-repo-writes,driver-scope,driver-write-scope}.ts`), because
 * `reindex-sweep.ts` imports `kindOf` and `rowKey` from `@ultimat3/entity/adapter`. Both are leaves
 * (`cursor.ts`, `row-key.ts`): reached another way, the 8 leave and this ceiling falls to 968.
 * lowered 976 → 969, measured 969 (2026-11-10, wave G): `reindex-sweep.ts` reads both leaves from
 * the entity barrel, so the 8 driver-kit modules left (−8), and `entity/src/memory-upsert.ts` (the
 * memory driver's upsert, split out of `memory-repo.ts` at 489 lines) arrived (+1).
 * raised 969 → 970, measured 970 (2026-11-10, wave G, D5): `jobs/src/retry-jitter.ts`, which
 * `job()` calls to refuse a `retry.jitter` that is not core's `JitterMode` — reached through the
 * jobs barrel. No existing module newly reached.
 * raised 970 → 971, measured 971 (2026-11-10, wave G, g-search): `entity/src/search-mirror-batch.ts`
 * — one transaction's search-index ops, merged per key and sent at commit. No existing module
 * newly reached.
 * raised 971 → 973, measured 973 (2026-11-10, fix/adopter-round-2): two auth modules every role
 * reaches through the auth barrel (`framework-schema.ts` reads `AUTH_TABLE_NAMES` and the auth
 * DDL off it) — `auth/src/sign-in-callback-path.ts` (an app's own `oauthLogin({ callbackPath })`,
 * refused at construction when unmountable) and `auth/src/oauth-handshake-cookie.ts` (the
 * handshake cookie for a hand-built leg, split out of `oauth-cookie.ts`). No existing module newly
 * reached. An `@ultimat3/auth/schema` leaf would take the whole auth barrel off this path.
 * raised 973 → 977, measured 977 (2026-11-10, 31.3.0 gate fix): four new modules through the
 * entity and auth barrels — `entity/src/history-read.ts` and `entity/src/history-order.ts` (the
 * `history(table, id)` read and its one before→after ordering), `entity/src/expr-verdict.ts` (an
 * invariant's NULL judged in three values, the same on the app side and in the CHECK) and
 * `auth/src/auth-ports.ts` (the limiters and TOTP guard read where used, never captured by
 * `defineAuth`). No existing module newly reached: the delta is exactly these four.
 * lowered 977 → 873, measured 873 (2026-11-10, #1051, metafile diff against HEAD 37b0d74cc):
 * why: `framework-schema.ts` reads the auth DDL from the leaf `@ultimat3/auth/schema`
 * (`auth/src/tables.ts`, which re-exports `authorization-server-schema.ts`) instead of the barrel,
 * so 104 auth modules left (106 reached before, these 2 stay) and nothing else moved. A new auth
 * runtime module no longer raises this pin.
 * raised 873 → 887, measured 887 (2026-11-11, sweep 1, metafile diff against b74acc672): cache's
 * `{approx-bytes,byte-length,memo-flights,memo-per-request,memo-store}.ts` (bounded memos); core's
 * `{breaker-retry-budget,config-cache,logger-redact,sentry-frames,bunfs}.ts` and the off-loop
 * raster `image/{raster-pool,raster-wire,raster-worker-bundle,transform-inline}.ts` — the image
 * ones ride the core barrel; an `@ultimat3/core/image` subpath would take them off this path.
 * raised 887 → 902, measured 902 (2026-11-11, sweep 2 db+http, metafile diff against 3635eb9b5):
 * db's `{drift-index-keys,index-extension,index-key-ddl,introspect-index,migration-lock-lint,
 * slow-statement-log,table-storage}.ts` and http's `{admit-stage,compress-cache,etag-form,lag-shed,
 * refusal-log,request-charset,request-timings,slow-request-log}.ts`. No existing module newly
 * reached. The http ones ride `action/src/invoke.ts`'s edge to the http barrel, which every role,
 * migrate included, evaluates; cutting that edge would take the whole pipeline off this path.
 * raised 902 → 903, measured 903 (2026-11-11, sweep 2 CodeQL fix): `db/src/pin-statement.ts`, the
 * linear pin statement reader `pool-pins.ts` now reads statement text through (CodeQL ReDoS fix).
 * No existing module newly reached.
 * raised 903 → 915, measured 915 (2026-11-11, sweep 5a set-based entity writes, metafile diff
 * against origin/main): `db/src/copy-in.ts` (COPY FROM STDIN, on the db barrel) and entity's
 * `{batch-bytes,copy-plan,page-bytes,pg-bulk-repo,pg-copy,pg-update-many-sql,pg-values-list,
 * query-write,update-many-send,update-many,write-where}.ts` — `updateAll`/`deleteAll`,
 * `updateMany`, `copyAll` and the page byte bound, reached through `pg-driver.ts` and
 * `memory-repo.ts` on the entity barrel (`jobs/src/gdpr-coverage.ts` imports it). No existing
 * module newly reached.
 * raised 915 → 934, measured 934 (2026-11-12, sweep 5b entity reads, metafile diff against HEAD
 * bc5e346ec): entity's `{all-truncated,counter-observed,declared-index-keys,entity-indexes,
 * history-purge,latest-by,latest-by-sql,measures,memory-latest-by,memory-measures,pg-latest-by,
 * pg-measures,pg-sql-measures,text-contains,version-lock,version-lock-errors}.ts` (`latestBy`,
 * `aggregate({…})`, `contains`, index key parts, the version lock, observed counters, the
 * history purge scope) on the entity barrel; jobs' `{subject-erase-history,subject-plan-history}.ts`
 * (a subject's history tables); policy's `scope.ts` (`scoped`). Every one a new file; no existing
 * module newly reached.
 * raised 934 → 936, measured 936 (2026-11-12, sweep 8 action+query, the test's own walk, new files
 * listed against origin/main 7ae8b31f7): `action/src/{native-answer,action-answer}.ts` — the 303
 * and one-read flash a browser form gets from an action declaring `native`, reached through
 * `action.ts` and `http.ts` on the action barrel. No existing module newly reached.
 * raised 936 → 937, measured 937 (2026-11-12, sweep 9a jobs idle cost, the test's own walk):
 * `jobs/src/counter-batch.ts` — the per-process counter batch every pg driver settles into,
 * reached through `driver-pg.ts` on the jobs barrel. A new file; no existing module newly reached.
 * raised 937 → 948, measured 948 (2026-11-12, sweep 9b jobs mechanisms, the test's own walk): 11
 * new jobs files on the jobs barrel — `cron-job.ts` (`cronJob()`), `job-lease.ts` (`run({ lease
 * })`), `enqueue-backlog.ts` (`maxPending`), `driver-settle.ts`, `driver-memory-settle.ts`,
 * `driver-pg-settle-debt.ts`, `settle-redrive.ts`, `scheduler-upkeep.ts` (`onSettled` at least
 * once), `driver-memory-enqueue.ts`, `driver-pg-enqueue-sql.ts` (debounce and expiry, split off at
 * the file ceiling) and `outbox-relay-publish.ts` (the relay's single-row publish). No existing
 * module newly reached.
 * raised 948 → 949, measured 949 (2026-11-12, sweep 11 serving, the test's own walk):
 * `http/src/compress-precode.ts` — the immutable-asset precoder `compress.ts` consults, on the http
 * barrel. A new file; no existing module newly reached.
 * raised 949 → 950, measured 950 (2026-11-13, sweep 15 admin search, metafile walk against the
 * same tree with `admin/src/search.ts` at HEAD: 949): `core/src/map-bounded.ts`. why: the admin
 * search reads resources four at a time through core's `mapBounded`, and once any module of the
 * build imports it the bundle keeps it, so the core barrel's edge to it is walked from every role.
 * An existing module, newly reached; no new file.
 * raised 950 → 952, measured 952 (2026-11-13, revoked-session security fix, the test's own walk):
 * `core/src/session-refusal.ts` and `http/src/authenticated-actor.ts`. why: the one "names no
 * session" rule (`isSessionRefusal`) on the core barrel, and the http `auth` stage reading a thrown
 * session refusal as anonymous instead of a 401 on every public route. Two new files; no existing
 * module newly reached.
 * raised 952 → 954, measured 954 (2026-11-14, plan 101b sweep 0, the test's own walk):
 * `jobs/src/execute-report.ts` (a retried attempt counted, not paged) and
 * `jobs/src/failure-streak.ts` (one line opens a polling loop's failure streak, one closes it),
 * both reached through `execute.ts`/`scheduler.ts` on the jobs barrel. Two new files; no existing
 * module newly reached.
 * raised 954 → 962, measured 962 (2026-11-14, plan 101b sweep 1, metafile walk against origin/main):
 * nine new modules — `core/src/{redact-values,boot-warning,problem-meta-declared,outbound-proxy}.ts` (value redaction,
 * role-scoped boot warnings, `defineError` problem meta, the outbound proxy), `db/src/{keyset-seek,
 * keyset-position}.ts` (nullable keyset keys) and `entity/src/{predicate-node,via-scope,memory-via}.ts`
 * (the predicate tree a policy scope's `or`/`via` compiles to), each through its package barrel;
 * `jobs/src/failure-streak.ts` left (moved into core's `outage-log.ts`).
 * raised 962 → 963, measured 963 (2026-11-14, same sweep): `jobs/src/tick-streak.ts`, the one
 * `jobs.<loop>.tick-failed` / `-recovered` streak the scheduler, worker and relay share, split out
 * so `scheduler.ts` and `worker.ts` stay under the file ceiling.
 * raised 963 → 973, measured 973 (2026-11-15, plan 101b sweep 2, metafile walk against origin/main):
 * ten new modules — `jobs/src/{limiter,limiter-gate,limiter-errors}.ts` (the named fleet budget),
 * `jobs/src/loop-heartbeat.ts` + `cli/src/runtime-liveness.ts` (a loop that stops turning answers
 * 503 on `/healthz`), `jobs/src/{scheduler-known,scheduler-dispatch}.ts` (the leader's watermark
 * memory, split from `scheduler.ts`), `jobs/src/inspect-unsupported.ts` (the operator-verb guard)
 * and `db/src/{table-autovacuum,table-storage-drift}.ts` (declared autovacuum, drift split out).
 * raised 973 → 974, measured 974 (2026-11-15, same sweep, review fix): `jobs/src/limiter-frame.ts`,
 * the worker's visibility timeout, heartbeat and schedule handed to the limiter gate around a run.
 * raised 974 → 976, measured 976 (2026-11-15, plan 101b sweep 4): `http/src/config-tls.ts` (a
 * listener's own certificate, both PEMs or neither, screened where the config resolves) and
 * `http/src/local-caller.ts` (the one rule every dev-only disclosure asks). `db`'s caller-keyed data
 * snapshot lives in `pglite-snapshot.ts`, already on this graph — never behind an `await import()`,
 * which wrapped 24 modules of the browser rpc chunk in lazy-init code (+740 B).
 * raised 976 → 979, measured 979 (2026-11-15, plan 101b sweep 6, metafile walk): `core/src/schema-metrics.ts` (`framework_schema_*`, the schema alerts' gauges) and
 * `db/src/pg-stats-{gauges,sql}.ts` (the Postgres server gauges the deploy-contract alerts read),
 * both reached through their package barrels.
 * raised 979 → 980, measured 980 (2026-11-16, plan 101b sweep 8b-2): `core/src/trailing-slashes.ts`,
 * the linear trim that replaced `/\/+$/` at 26 sites (CodeQL `js/polynomial-redos`), on the core barrel.
 * raised 980 → 982, measured 982 (2026-11-17, plan 101b audit round 2): `core/src/build-id.ts`, the one
 * build-id resolver the boot installs, and `core/src/route-literal.ts`, the one literal-segment
 * compiler render and the service worker share — both on core's barrel.
 * raised 982 → 983, measured 983 (2026-11-16, plan 101b audit round 2, metafile walk):
 * `jobs/src/errors-idempotency.ts`, `X_IDEMPOTENCY_REQUIRED` naming the file and line that declared
 * the job — split out of `jobs/src/errors.ts`, which the jobs barrel already evaluates.
 * raised 983 → 987, measured 987 (2026-11-17, plan 101b audit rounds 5–6, metafile walk):
 * `core/src/url-userinfo.ts` (one userinfo cut at the LAST `@`, outbound errors and `x config`),
 * `entity/src/predicate-operand.ts` (an operand read one way by both drivers) and the
 * `time/src/plain-date.ts` it reads a `Date` against a `date()` column with, and
 * `db/src/not-null-contract.ts` (a required column's NOT NULL contract step).
 * raised 987 → 989, measured 989 (2026-11-18, a queued write's binding): `core/src/client-scope-id.ts`
 * (the scope id auth renders and action judges, one key) and `action/src/replay-scope.ts` (the check).
 * raised 989 → 995, measured 995 (2026-11-19, r9 sweep, metafile walk): `cli/src/runtime-database-ssl.ts`
 * and the `cli/src/app-config-load.ts` it reads `database.ssl` through — the migrate step opens the
 * pool too, and the switch was read by nothing; `entity/src/uuid-text.ts`, `entity/src/pg-sql-in.ts` and `entity/src/instant-range.ts` (a malformed
 * uuid operand and a long `in` list answered alike on both drivers) and `jobs/src/retry-default.ts`
 * (`jobs.maxAttempts`/`jobs.backoff` as the worker's default retry).
 * raised 995 → 997, measured 997 (2026-11-19, r9 sweep 2, metafile walk): `db/src/column-drop.ts`
 * (a column's drop and its two consents, split from `generate.ts` at its ceiling) and
 * `http/src/fault-report.ts` (what a failed request owes its observers, a late fault included).
 * raised 997 → 1011, measured 1011 (2026-11-19, r9 verification fixes, metafile walk against HEAD):
 * `db/src/migrate-dev-fix.ts` (the embedded-dev `fix:` line and its environment probe, taken out of
 * `migration-errors.ts`: a probe is not a refusal — a real SRP split, worth its one module);
 * `cache/src/shared-scopes.ts` (the sender's shared-tier namespace on a bust broadcast);
 * `http/src/wire-dates-cap.ts` (the `x-ultimate-dates` header cap); `cli/src/runtime-jobs.ts`
 * (`startQueue` installs `jobs.maxAttempts`/`jobs.backoff`, so every enqueueing command stamps the
 * worker's retry); and `entity/src/adapter.ts` with the nine driver-kit modules only it reaches
 * (`define-driver`, `driver-{counters,delete,kit-types,repo-reads,repo-writes,scope,
 * versioned-write,write-scope}.ts`) — `action/src/tx-scope.ts` now reads `memoryTxOpen` off
 * `@ultimat3/entity/adapter`, which evaluates the whole subpath barrel.
 * lowered 1011 → 1003, measured 1003 (2026-11-19, r9 final integration, metafile walk against
 * origin/main's 989): `memoryTxOpen` moved to the one-export leaf `@ultimat3/entity/internal/
 * memory-tx` (`entity/src/memory-tx-entry.ts`), so the driver kit left this graph (−10, +1), and
 * `cache/src/tier-bounds.ts` (+1) is `tiers.ts` split at its 500-line ceiling (the three
 * `assertFinite*` screens). The 14 modules on this graph since origin/main, every one named:
 * `cache/src/{shared-scopes,tier-bounds}.ts`, `cli/src/{app-config-load,runtime-database-ssl,
 * runtime-jobs}.ts`, `db/src/{column-drop,migrate-dev-fix}.ts`, `entity/src/{instant-range,
 * memory-tx-entry,pg-sql-in,uuid-text}.ts`, `http/src/{fault-report,wire-dates-cap}.ts`,
 * `jobs/src/retry-default.ts`.
 * raised 1003 → 1005, measured 1005 (2026-11-19, multi-process containers, metafile walk):
 * `core/src/shared-port.ts` (`ULTIMATE_CHILD`, `sharedPortOption`, `childShare`: the one seam a
 * supervised child reads, reached through `logger.ts` on the core barrel, so every line carries
 * its `child`) and `cli/src/runtime-jobs-share.ts` (a queue's slots split across the children).
 * The supervisor itself is `await import()`ed by `runRole`: none of it is on this graph.
 * raised 1005 → 1006, measured 1006 (2026-11-23, per-call tenant on bearer mounts, metafile walk):
 * `http/src/bearer-mount-tenant.ts` (the tenant step, its listing and the `BearerMountTenant`
 * shape), reached through `bearer-mount.ts` on the http barrel — a split that keeps
 * `bearer-mount.ts` one job, worth its one module.
 * raised 1006 → 1007, measured 1007 (2026-11-24, allOf and anyOf): `entity/src/expr-connectives.ts` — the connectives and the operand rules `iff` now imports, on the entity barrel).
 * raised 1007 → 1008, measured 1008 (2026-11-24, a CHECK refusing an update): `entity/src/check-refusal.ts` — `asInvariantRefusal`, the 23514-to-invariant map the postgres write funnel runs, on the entity barrel graph).
 * raised 1008 → 1009, measured 1009 (2026-11-24, form bodies coerced): `http/src/form-fields.ts` — `coerceFormFields`, which `UltimateRequest#bodyCoerced` reads, on the http barrel).
 * raised 1009 → 1010, measured 1010 (2026-11-24, keyed meter draws, review round 4):
 * `action/src/meter-fifo.ts`, the first-in-first-out queue the memory meter store keeps its key
 * order in, so a busy counter forgets its oldest key in constant time.
 * raised 1010 → 1011, measured 1011 (2026-11-24, outbound refusal headers):
 * `core/src/outbound-refusal-headers.ts`, the check and the read of `refusal.headers`, on the core
 * barrel graph `outbound()` is reached through.
 * raised 1011 → 1014, measured 1014 (2026-11-26, framework strings in ro, es and pt-BR):
 * `i18n/src/catalogs/{ro,es,pt-BR}.json`, the framework's own translations `framework.ts` installs
 * at import on the i18n barrel, so every role renders `ui.*` and `errors.*` in an app's language.
 * raised 1014 → 1022, measured 1022 (2026-11-27, plan 101 bugs and gaps, metafile walk; each new
 * module on this graph named): `action/src/action-decide.ts` (`decide(rows)`, bound by `invoke`),
 * `action/src/validate-unknown-keys.ts` and the `schema/src/unknown-keys.ts` walker it calls (an
 * undeclared input key reported after the parse, #1281), `core/src/config-outbound.ts` and
 * `core/src/outbound-default-proxy.ts` (`outbound: { proxy, direct }`, the app-wide egress proxy
 * every `outbound()` call reads), and `jobs/src/job-status{,-memory,-pg}.ts` (`jobStatusFor` /
 * `cancelJobFor` and the drivers' `tenantJobs`, on the jobs barrel).
 * raised 1022 → 1029, measured 1029 (2026-11-30, row security framing, #1473): on the db barrel,
 * `db/src/row-security-reach.ts` (may a bare statement skip the tenant framing),
 * `db/src/row-security-calls.ts` (the pure built-ins such a statement may call),
 * `db/src/row-security-reach-catalog.ts` (the catalog it is judged against),
 * `db/src/row-security-reach-live.ts` (that reading kept current), `db/src/schema-changed.ts` (the
 * announcement `migrate()` sends with each migration), `db/src/statement-shown.ts` (the BEGIN
 * batch's bound twin telemetry reads) and `db/src/sql-tables.ts` (moved down from `testing`).
 * raised 1029 → 1033, measured 1033 (2026-12-02, a native form post answered a text file):
 * `action/src/native-download.ts` (the file, its headers and the name neutralised),
 * `action/src/errors-download.ts` (`X_ACTION_DOWNLOAD_INVALID`) and
 * `action/src/error-titles-server.ts` (its title, kept out of the island chunk) on the action barrel, and
 * `http/src/content-disposition.ts` (the one header naming a saved file, moved out of query's
 * `download-http.ts` so both share it) on the http barrel.
 * raised 1033 → 1035, measured 1035 (2026-12-07, main merged into next): next's two, `schema/src/error-docs.ts` (the one `errorDocsUrl` builder) and
 * `jobs/src/settle-result.ts` (a completion's result kept with its `onSettled` debt).
 * raised 1035 → 1042, measured 1042 (2026-12-18, plan 101 sweep 1): +8 real function every role's
 * barrel carries — on the jobs barrel `withLimiter` (`limiter-spend.ts`, `limiter-held.ts`), the
 * webhook schemes ×3 (`webhook-schemes.ts`, `webhook-scheme-hmac.ts`, `webhook-scheme-standard.ts`)
 * and `postgresWebhookLedger` ×2 (`driver-pg-webhook-ledger.ts`, `driver-pg-webhook-sql.ts`); on the
 * db barrel `pool-worker.ts` (a worker's pool from its job slots). +1 `cli/src/runtime-jobs-retry.ts`,
 * −2 `runtime-jobs.ts` and `runtime-jobs-share.ts`: the boot now loads only the retry it installs,
 * and the worker's pool sizing sits behind `startQueue`'s `await import()` (axiom 6).
 * raised 1042 → 1043, measured 1043 (2026-12-18, #1772): `entity/src/patch-increment.ts`, the atomic
 * counter step `increment(n)` every update patch is parsed against, on the entity barrel.
 * raised 1043 → 1044, measured 1044 (2026-12-19, #1782 review): `jobs/src/limiter-bounds.ts`, the
 * declaration ceilings split out so `limiter.ts` and `limiter-errors.ts` (whose fix doubles a refused
 * limit up to them) no longer import each other.
 * raised 1044 → 1046, measured 1046 (2026-12-23, production sweep, this change alone):
 * `cli/src/framework-schema-plan.ts`, the catalog read that decides which framework DDL a deploy
 * still needs — `ROLE=migrate` is the role that deadlocked live jobs without it — and
 * `cli/src/boot-failed.ts`, the one `fatal` line a failed boot leaves, migrate's first of all.
 * raised 1046 → 1067, measured 1067 (2026-12-23, the bug-hunt round, metafile diff against main):
 * twenty-one, each split out of a file at its length ceiling or a rule both drivers share. entity
 * ×8: the memory driver judging as Postgres does (`memory-{abort,delete,foreign-keys,parity}.ts`,
 * `partial-index.ts`), `operand-value.ts`, `storable-text.ts`, `preload-freshness.ts`. jobs ×12: a
 * cancel in one step (`cancel-{end,memory,pg}.ts`), an enqueue that always runs
 * (`driver-enqueue.ts`, `driver-pg-{next-run-sql,settle,stranded}.ts`, `worker-chores.ts`), the
 * steps a run still owes (`steps-{owed,write}.ts`, `settle-miss.ts`), `limiter-grant.ts`. And
 * `policy/src/non-answer.ts`, a rule that answered neither yes nor no.
 * raised 1067 → 1075, measured 1075 (2026-12-24, the issue sweep, new files named against main): eight.
 * action ×5: one submission per rendered form (`form-{gate,key,wait}.ts`, `landing-secret.ts`) and the
 * lease that ends a killed run's key (`idempotency-lease.ts`). `db/src/transaction-revision.ts`, which
 * stretch of a transaction a read belongs to. jobs ×2: a job no index registered
 * (`job-unregistered.ts`), and what a process with no queue is told (`no-queue.ts`).
 * raised 1075 → 1092, measured 1092 (2026-12-24, sweep round 3, new files named against main): seventeen.
 * money ×9 (`packages/money/src`, whole): entity's `aggregate.ts` asks it for a currency's own scale, so an
 * amount that states that scale is summed with one that does not. entity ×2: a CHECK over two columns
 * (`expr-columns.ts`) and a search index call that is given up (`search-mirror-send.ts`). http ×2: the
 * clock a shared limit is timed by (`rate-limit-clock.ts`), a tenant refusal the app wrote
 * (`tenant-refusal.ts`). `action/src/idempotency-request.ts`: a retry compared by what was sent.
 * `jobs/src/worker-takeover.ts`: the steps read again once a claim over another worker's is committed.
 * `db/src/row-security-written.ts`: which tenant policies a release wrote. `time/src/relative.ts`: units
 * counted on the calendar.
 * raised 1092 → 1093, measured 1093 (2026-12-25, #1891): `action/src/errors-client.ts`, the refusals a page
 * constructs, apart from the server's, so an island carries 3 titles and not 34.
 * raised 1093 → 1094, measured 1094 (2026-12-25, #1919): `db/src/prepared-reads.ts`, a read under row
 * security in one round trip instead of three, reached from `client.ts`, whose pool it takes its part of.
 * raised 1094 → 1096, measured 1096 (2026-12-25, #1938): `http/src/form-leave.ts` and
 * `http/src/leave-page.ts`, a form that lands on another origin led there by a page. Both are read by
 * the `response` stage, which answers every request without waiting for anything: an `await import()`
 * of the page would put a promise into each answer.
 * raised 1096 → 1097, measured 1097 (2026-12-25, #1937): `db/src/snapshot-change.ts`, a migration's
 * sidecar as what it changed, which the release phase reads back to the schema it checks against.
 * raised 1097 → 1121, measured 1121 (2026-12-26, sweep round 4, new files named against main): twenty-four.
 * jobs ×5: the steps an attempt still has running when its row goes back (`steps-in-flight.ts`,
 * `execute-leave.ts`, `watched-wait.ts`), the order a replay answers them in
 * (`steps-order.ts`) and what became of a step, said once (`steps-trace.ts`). entity ×4:
 * a `json()` operand as Postgres compares it (`json-operand.ts`), a long `in` list asked once
 * (`memory-in-list.ts`, `value-key.ts`), a seed whose key holds a null (`seed-null-key.ts`). db ×10: partitions
 * a role that owns nothing may ask for (`partition-function.ts`, `partition-written.ts`) and why it was
 * refused (`partition-refused.ts`: loaded lazily, it cost every island's chunk 750 B), a renamed column
 * kept (`column-rename.ts`, `rename-answer.ts`, `column-names.ts`), an index name that moves to another table
 * (`index-name-moved.ts`), what was granted on a rebuilt view (`view-grants.ts`), and a
 * schema closed before the migration that needs it so (`schema-closed.ts`), and SQL read by one
 * tokenizer (`sql-tokens.ts`). core ×2: whom a cached answer was for
 * (`actor-authority.ts`), and `flight-gate.ts`, how many live windows are read again at once: `core`'s barrel
 * brings it to every role.
 * policy ×2: the edit a read prints (`scope-fix.ts`), and which error of a rule is about its row
 * (`row-error.ts`). `cli/src/runtime-queue-release.ts`: split off its file.
 * Raised 1121 to 1122, measured 1122 (#2196): `action/src/idempotency-preflight.ts`,
 * reached through `invoke.ts`, selects which read-only `beforeEffects` refusals release a key.
 * raised 1122 → 1146, measured 1146 (2026-12-31, the 33.5.0 sweep, metafile diff against main): jobs ×10, a
 * batch of jobs waited for (`job-batch.ts`, `job-tally.ts`, `job-tally-pg.ts`, `errors-batch.ts`,
 * `steps-draft.ts`, `steps-poll.ts`, `job-behind.ts`), what a retry drops (`requeue-steps.ts`,
 * `driver-memory-requeue.ts`) and a failed attempt settled (`execute-failed.ts`). entity ×3: several measures
 * per group (`aggregate-by.ts`, `pg-aggregate-by.ts`, `memory-aggregate-by.ts`). db ×6: an index a foreign key uses (`index-under-key.ts`, `key-swap.ts`), a pool
 * after a failover (`pool-failover.ts`), whose fault a refused statement is (`statement-fix.ts`), an effect
 * whose savepoint rolled back (`transaction-effects.ts`), a quiet `LISTEN` told from a dead one
 * (`listen-proof.ts`). notify ×2: one tenant's key (`tenant-key.ts`), a purge in parts (`purge-batches.ts`).
 * policy ×2: `signed-in.ts`, a scope with no value (`scope-closed.ts`). And `money/src/amount-refusal.ts`.
 * raised 1146 → 1148, measured 1148 (2027-01-01, the 33.6.0 follow-ups): `core/src/pid-numbering.ts`, where a
 * pid means something, in one place for the three packages that each had it, and
 * `jobs/src/driver-pg-enqueue.ts`, split off its file.
 * raised 1148 → 1150, measured 1150 (2027-01-02, what 33.6.0 left): `db/src/listen-look.ts`, when a `LISTEN`
 * nobody called lost is asked for, and `entity/src/write-transaction.ts`, the transaction a write opens itself.
 */
export const MIGRATE_CEILING = 1150;

// One import site for the test, which reads both pins from here.
export { SERVING_ROLE_CEILING } from './serve-graph-serving-ceiling-fixture';
