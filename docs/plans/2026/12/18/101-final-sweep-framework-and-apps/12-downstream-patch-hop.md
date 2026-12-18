# 12 — Downstream apps on 32.0.0 → latest

> Part of [`overview.md`](overview.md). Depends on: 11. Cross-repo: each app is edited **from its own repo**, one PR there; worktree if the checkout is not on `main`. Sweep 5, one agent per repo (≤ 10 concurrent, shared with 13–14).

## Which repos
`pc-ws list | cut -f1` → for each, `grep -l '"@ultimat3/core": *"32\.0\.0"' $HOME/workspace/<path>/{,*/,*/*/}package.json`. As of 2026-12-18: 9 repos (7 full apps, 1 web app beside a native engine, 1 repo with pins but no app yet). The infra consoles are slice 14.

## Per repo
1. `bunx x upgrade --to <slice-11 version> --json` (`--plan` first). Dev stack: the 06 compose fix handles volumes; prove it with one known record: before the upgrade, save a seeded row's primary key and its full row (`psql -Atc "select row_to_json(t) from <table> t where id = '<pk>'"`); after, query that key through the renamed stack (`docker compose -p <app>-dev exec postgres psql …`) and compare the JSON byte for byte — the old volume merely existing proves nothing.
2. `x doctor --json` → apply every superseded row (06 Q list). Expected per shape:

| Workaround seen | Replace with |
|---|---|
| `bin/check` build-before-verify, suite sharding, git-ignored test skip, `roadmap` skip reason | plain `x verify` (04) |
| `guards/app-<shipped>.ts` forks + `"off"` | `guard-fork-converge` codemod → `allow` rows (05) |
| copied OIDC sign-in slice | `oidcLogin(...)` + `toActor` (03) |
| fleet limiter on `LeaseStore`, per-connector token buckets | `withLimiter` (02) |
| hand-built HMAC/standard-webhooks verifiers | `hmacSignature` / `standardWebhooks` (02) |
| hand-rolled advisory lock | `lockKey` |
| retry/stop in error prose | `ErrorRetry` |
| `setDefaultTimeout(20_000)`, test-storage cleanup preload | framework preload (04) |
| `DATABASE_POOL_MAX` = concurrency on workers | unset (02 derives it) |
| agent gateway overrides | run overrides (08) |

3. Raise coverage/exercise floors back where the hop lowered them (some apps dropped to 73/67, `unprovenMax` up to 0.88) only if the app's own tests allow; never lower further.
4. The app with ~5,000 NATS drops/48 h: after deploy, read the loop-lag gauge (02); if lag > ping interval, find the blocking call (sync crypto/JSON on large payloads) and move it to a job or a worker.
5. Dependabot: `@ultimat3/*` group present (06 codemod); `solid-js` ignored for majors (the framework pins it).
6. `bin/check` / CI green → PR → merge.

## Done when
- Each repo's `main` pins the slice-11 version, CI green, `x doctor --json` reports 0 superseded rows, 0 shipped-guard forks.
