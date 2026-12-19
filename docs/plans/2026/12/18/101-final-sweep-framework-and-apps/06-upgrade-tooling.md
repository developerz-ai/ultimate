# 06 — Upgrade tooling that rewrites app code

> Part of [`overview.md`](overview.md). Depends on: 05. Tier: 5. Sweep 3, agents O★, P, Q, R.

## Why
`x upgrade` handles pins, lock, resume, guards, kit (`packages/cli/src/cmd-upgrade.ts`), but source codemods cover ~6 of 661 breaking entries. The last major hop cost one app 1,653 files by hand; four apps still sit on 31.x with, between them, 125 `updateWhere`/`deleteWhere` calls and 334 `.all()` sites to rewrite or audit. Two hazards seen in real upgrades: the `compose-dev-name` codemod moves a running dev stack onto empty volumes; the installed `.claude/kit.json` fails the app's formatter (`X_LINT_FAILED`).

## Files to change
- `packages/cli/src/codemods/filtered-write-chain.ts` — today report-only; rewrite `updateWhere(where, patch)` / `deleteWhere(where)` into the filtered chain when `where` is an object literal; report the rest with file:line.
- `packages/cli/src/codemods/all-bounded.ts` (new) — `.all()` with no bound: insert the explicit bound the 32.0.0 entry prescribes when the call is a list read for a page; report otherwise.
- `packages/cli/src/codemods/solid-web-import.ts`, `on-mount.ts` (new, or extend the existing `solid-2-*` set) — the remaining Solid 2 moves the 32.0.0 set leaves manual.
- `packages/cli/src/upgrade-plan.ts` (new), `cmd-upgrade.ts` — `x upgrade --plan [--to <v>] --json`: every breaking entry between pin and target (from `wiki/Upgrading.md` sections, parsed the way `scripts/changelog-check.ts` parses them), each tied to the app's own matching files, marked `codemod` / `manual`. Multi-major hops walk majors in order (`X_UPGRADE_HOP_TOO_WIDE` stays for hops the plan cannot order).
- `packages/cli/src/codemods/compose-dev-name.ts` — before renaming: if `docker compose -p docker ps` shows the app's dev stack running or its volumes exist, run the dump/restore from `docs/changelog/32.0.1.md` itself, or refuse with `X_UPGRADE_DEV_VOLUMES_ORPHANED` (new) naming the exact commands. Never silently start on empty volumes.
- `packages/cli/src/kit/managed.ts` — emit kit files that already conform: format them with the app's own `biome.json` before writing, and test the output against a fixture formatter config with strict settings. Never add kit files to the app's formatter ignore.
- `packages/cli/src/codemods/dependabot-group.ts` (new) — add the `@ultimat3/*` group the scaffold has (`templates/github/dependabot.yml.ts`) to apps that lack it.
- `packages/cli/src/superseded.ts:37` (Q) — new rows: `patchedDependencies` on `@ultimat3/*` fixed in a later version; extra `bunfig.toml` JSX preload; `CHROME_PATH` symlink setup; build-before-verify wrapper; suite-sharding wrapper; hand-rolled `pg_advisory_xact_lock` → `lockKey` (`packages/entity/src/pg-lock.ts`); retry/stop encoded in error prose → `ErrorRetry` (`packages/core/src/error-retry.ts:14`); hand-rolled OIDC slice → `oidcLogin` (03); fleet limiter on `LeaseStore` → `withLimiter` (02). `x doctor` reports them.
- `examples/upgrade-from-31/` + `scripts/upgrade-fixture.ts` + `.github/workflows/upgrade-fixture.yml` (R) — a fixture app pinned at 31.63.2 exercising every 32.0.0 break; CI runs `x upgrade` to the workspace version and `x verify` on the result. Red = a codemod gap.

## Tests
- Each codemod: `bun test ./packages/cli/src/codemods/<name>.test.ts` with a frozen fixture (pattern: `compose-dev-name-frozen-fixture.ts`).
- `bun test ./packages/cli/src/upgrade-plan.test.ts` — 31.49 → latest lists every entry once, ordered.
- `bun test ./packages/cli/src/codemods/compose-dev-name.test.ts` — existing volumes → refuse, not rename.
- The upgrade-fixture workflow green.

## Done when
- `x upgrade --plan --json` on each 31.x downstream app lists < 30 `manual` items.
- `bun run verify` green; upgrade-fixture green.
