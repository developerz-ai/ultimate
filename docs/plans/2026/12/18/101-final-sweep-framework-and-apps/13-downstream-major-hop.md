# 13 — Downstream apps on 31.x → latest

> Part of [`overview.md`](overview.md). Depends on: 11. Cross-repo, each from its own repo. Sweep 5 (★ Fable agents: these are the hard hops).

## Which repos (as of 2026-12-18; find by pin, as in 12)
| Shape | Pin | Hop-specific work |
|---|---|---|
| web + desktop (Vite/Tauri) app | 31.51.0 | drop `patchedDependencies` on `@ultimat3/jobs` (fixed 31.52.0); its forwarded `shimmer` mixin clashes (08 names it) — rename app-side; 21 `updateWhere`/`deleteWhere`, 117 `.all()`; desktop: drop the `node:path` shim (02 makes `core` browser-safe), use `@ultimat3/i18n/browser`; desktop's own Solid 2 move is outside `x upgrade` |
| agent marketplace app | 31.63.2 | 92 `updateWhere`/`deleteWhere` (27 outside tests), 134 `.all()`, 4 `jobInput` → check `resultInput`; an open issue about push devices on ended sessions is fixed by 32.0.0/32.0.1 `pwa`/`auth` — close it with the release link |
| game app (`apps/web`) | 31.49.0 | 31.53.0 motion guards + 32.0.0; forked `repo-raw-sql` → converge (05); pglite and Biome behind |
| browser-provider consumer, vendored hash-pinned | 31.49.0 | blocked on its upstream: the providing repo (already on 32.0.0) tags a new provider release first; then resync vendored copy + `UPSTREAM.json`, drop the dependabot ignore for `@ultimat3/*`. Only break touched: `registerErrorCodes` owner arg |

## Steps
1. `bunx x upgrade --plan --to <slice-11 version> --json` → commit the plan as the PR description checklist.
2. `bunx x upgrade --to <version>`; codemods (06) run; work the `manual` items in plan order.
3. Then everything in 12 step 2–6.

## Done when
- Same as 12; plus `X_UPGRADE_CODEMODS_PENDING` absent from `x doctor`.
- Any `manual` item that a codemod could have done → an issue on the framework repo with the snippet (feeds the next codemod round).
