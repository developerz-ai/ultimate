# 05 — Shipped guards: extend, don't fork

> Part of [`overview.md`](overview.md). Depends on: 04. Tier: 5. Sweep 2, agents J★, K.

## Why
`guards/shipped.json` takes a severity only (`packages/cli/src/guards-built-in.ts:16,31`). Any exception means copying the guard to `guards/app-*.ts` and setting the shipped one `off` — then it never receives fixes. As of 2026-12: **38 forks in 6 apps** (20 in one, 8, 7, 1, 1, 1); a 162-line fork to allow one import; `runtime-pin` held at `warning` in 5 apps. `x upgrade` keeps every differing copy (`guards-vendored.ts`, `X_GUARD_VENDORED`).

## Files to change
- `packages/cli/src/guards-built-in.ts:31` — config grows `allow`: `{ "severity": {...}, "allow": { "<guard>": [{ "glob": "…", "why": "…" }] } }`. `why` required (`X_GUARD_ALLOW_INVALID`, new). A glob matching no file in the tree is `X_GUARD_ALLOW_STALE` (new, error: a stale exception covers nothing). Findings inside an allowed glob are dropped, counted in `--json` (`allowed: n`).
- Each shipped guard template that needs finer exceptions than a path (e.g. one import specifier) takes `allow` entries with `match` — only where a fork proves the need: `motion-adapter` (one import), `repo-raw-sql` (a file), `raw-colour` (a file).
- `packages/cli/src/codemods/guard-fork-converge.ts` (new) — for an `app-<shipped>.ts` fork whose diff to the shipped guard is only path/specifier exclusions: delete the fork, write the `allow` rows, flip `off` → shipped severity. Anything else: report, keep. Frozen fixture beside it.
- Promote structural guards now duplicated by name across apps into shipped templates (K): `fixture-in-image`, `image-excluded-import`, `internal-href`, `dialog-light-dismiss`, `motion-reduced`, `state-colour`. Each: `packages/cli/src/templates/guard-<name>.ts` + test + `guards-shipped-names.ts` + `scaffold-guards.ts`. Ships at `warning` (new rule on `main`); `error` parks on `next` (`scripts/lib/next-breaks-list.ts`).
- Not promoted (business convention, axiom 8): `slop-wording`, `ui-tells`, `third-party-marks`.

## Tests
- `bun test ./packages/cli/src/guards-built-in.test.ts` — allow parse, missing `why`, stale glob.
- `bun test ./packages/cli/src/codemods/guard-fork-converge.test.ts` — exclusion-only fork converges; logic-changing fork kept.
- One test per promoted guard: catches the bad case, passes the good one.

## Done when
- `examples/dummy` uses one `allow` row; `bun run guards-doc` regenerated (`bun run scripts/guards-doc.ts --write`).
- `bun run verify` green.
