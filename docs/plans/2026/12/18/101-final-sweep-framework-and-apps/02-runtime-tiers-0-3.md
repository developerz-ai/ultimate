# 02 — Runtime fixes, tiers 0–3

> Part of [`overview.md`](overview.md). Depends on: 01. Tier: 0–3. Sweep 1, agents A–D, G (dummy adoption).

## Evidence (48 h of production logs, one cluster, 2026-12-16/18)
| Symptom | Count | Cause |
|---|---|---|
| `X_DB_POOL_EXHAUSTED` → `jobs.worker.announce-failed` in a worker role | 98 + 12 bursts | pool max = job concurrency (4 = 4); the worker's own announce/heartbeat/outbox/`pg_notify` queries need connections too |
| `X_TRANSPORT_UNAVAILABLE` per role, one app | ~5,000 (one per ~35 s, each from `failures:1`) | unconfirmed; server logged "Slow Consumer" for clients all named `ultimate` |
| `CLOUDFLARE_API_TOKEN` set for an unrelated tool refuses boot | 1 app renamed its var | `purge-env.ts:70` treats a lone token as a CDN claim |

## Files to change
- `packages/db/src/pool-profile.ts:77-78,137-145` — worker profile: unset `DATABASE_POOL_MAX` → `max = jobs.concurrency + WORKER_POOL_RESERVE` (reserve 3: announce, heartbeat, outbox claim). Set below that → boot warning `X_DB_POOL_BELOW_CONCURRENCY` (new, `db`, off-socket, log-only like `packages/entity/src/all-truncated.ts`), fix: `DATABASE_POOL_MAX=<concurrency+3>` or lower `JOBS_CONCURRENCY`.
- `packages/core/src/config-jobs.ts:15` — export the concurrency read so `db` stays below `jobs` (tier 1 reads tier-0 config; never import `jobs`).
- `packages/cli/src/doctor-processes.ts` — the `max_connections` arithmetic uses the derived default.
- `packages/db/src/errors.ts` — `X_DB_POOL_EXHAUSTED` fix text: say "worker: at least concurrency + 3", not only "below max_connections / replicas".
- `packages/realtime/src/nats-transport.ts:301` — `name: options.name ?? 'ultimate/<app>/<role>/<hostname>'` from the existing app identity/role env (follow how telemetry builds its service identity, `packages/core/src/telemetry*`).
- `packages/realtime/src/nats-lib-client.ts:212` + `nats-reports.ts:56-70` — a disconnect is `warn`; summarise repeats per window (`{ outages, window, longest }` once a minute) instead of one line each; `error` only when an outage outlives the reconnect budget.
- `packages/core/src/` — event-loop-lag gauge (`ultimate_event_loop_lag_seconds`, p99 over 10 s) on the metrics listener; one `warn` when lag > the NATS ping interval. Tier 0, no deps (`performance.now()` drift on a 500 ms timer).
- `packages/cache/src/purge-env.ts:62-75` — a CDN is selected by its **zone/service id** (`CLOUDFLARE_ZONE_ID`, `FASTLY_SERVICE_ID`); a lone token is not a claim → no purge + one warning `X_PURGE_PARTIAL` (new, `cache`, off-socket). Two CDNs both with ids stay refused. Loosening only — not a break.
- `packages/core/src/{version,app-dir,cache-eviction,secret-source,secrets-store}.ts` — no `node:path`/`node:fs` call at module evaluation; resolve lazily inside the function. `packages/i18n/src/app-catalogs.ts:7` same. Add `@ultimat3/i18n/browser` export: `t()` over an already-loaded catalog object.
- `packages/jobs/src/limiter.ts:57`, `limiter-gate.ts` — `spend(limiter, fn)` (named: `withLimiter`) usable from any code holding the driver's `LeaseStore`: same gate `job({ limiter })` uses, one implementation. `job({ limiter })` calls it.
- `packages/jobs/src/webhook-receiver.ts:3-10` — `verify` stays the app's; add scheme helpers returning a `verify`: `hmacSignature({ header, secret, encoding, tolerance })`, `standardWebhooks({ secret })` (the Standard Webhooks spec). Reuse `X_WEBHOOK_SIGNATURE_INVALID`/`_STALE`. Add `pgWebhookLedger()` beside the memory ledger (`jobs/src/index.ts:427-428`), table declared via `entity`-free SQL in `driver-pg-*` style.

## Steps
1. A: pool reserve + code + doctor arithmetic + fix text. Coordinator registers codes: `bun run new-error-code X_DB_POOL_BELOW_CONCURRENCY --package db --off-socket --server-only ...`, `X_PURGE_PARTIAL --package cache --off-socket ...`.
2. B: NATS name, reconnect summary, loop-lag gauge.
3. C: purge selection; lazy module-scope reads (grep `^const .* = (resolve|join|readFileSync)\(` at top level in `core`, `i18n`); `i18n/browser` export + `package.json` exports entry.
4. D: `withLimiter`; webhook schemes; `pgWebhookLedger`.
5. G: `examples/dummy` uses `withLimiter` once and `standardWebhooks` on its receiver (axiom: the reference app shows every primitive once).

## Tests
- `bun test ./packages/db/src/pool-profile.test.ts` — derived max; warning fires at `max < concurrency + 3`; env override wins.
- `bun test ./packages/realtime/src/nats-reports.test.ts` — 100 disconnects in a window → 1 summary line; name format.
- `bun test ./packages/cache/src/purge-env.test.ts` — lone token → none + warning; zone ids pick driver; two zones refused.
- `bun test ./packages/core/src/browser-safe.test.ts` (new) — import each touched module under `Bun.build({ target: 'browser' })`; fails today.
- `bun test ./packages/jobs/src/limiter-gate.test.ts`, `webhook-schemes.test.ts` (vectors from the standard-webhooks spec), `webhook-ledger.live.test.ts`.

## Done when
- A worker on defaults with concurrency 8 opens ≤ 11 connections and never logs `X_DB_POOL_EXHAUSTED` under `bun test ./packages/jobs/src/worker-pool.live.test.ts` (new: 8 jobs each holding a connection until released, while announce, heartbeat and outbox claim are forced to run concurrently through a barrier — each of the three holds its checkout until all three have acquired one, and all three acquire within 2 s while the 8 job connections are held).
- `ui`/`i18n` importable in a browser-only bundle with no shim.
- `bun run verify` green.
